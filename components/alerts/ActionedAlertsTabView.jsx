import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import Spinner from "../Spinner";
import { useTasks } from "../../contexts/TaskContext";
import {
  stripRowInfo,
  sanitizeSpreadsheetTerms,
  parseRetroactiveOutgoingsDetail,
  formatAlertNoteDate,
} from "../../utils/helpers";

const PAGE_STEP = 50;

export default function ActionedAlertsTabView({
  styles,
  topTabsBar,
  allClients = [],
  managedClient = null,
  isAdmin = false,
}) {
  const { openAlertNotesModal, getAlertNotesForItem } = useTasks();

  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [searchQuery, setSearchQuery] = useState("");
  const [outcomeFilter, setOutcomeFilter] = useState("all"); // all | actioned | acknowledged
  const [clientFilter, setClientFilter] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [days, setDays] = useState(30);
  const [visibleLimit, setVisibleLimit] = useState(PAGE_STEP);

  const cleanText = useCallback(
    (txt) => {
      const s = String(txt ?? "");
      return isAdmin ? s : sanitizeSpreadsheetTerms(stripRowInfo(s));
    },
    [isAdmin]
  );

  const reqSeqRef = useRef(0);

  const loadActioned = useCallback(
    async (selectedDays = days) => {
      const seq = ++reqSeqRef.current;
      try {
        setLoading(true);
        setError("");
        const payload = {
          action: "get_actioned_alerts",
          days: selectedDays,
          ...(managedClient?.clientName ? { clientName: managedClient.clientName } : {}),
        };
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (seq !== reqSeqRef.current) return;
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || "Failed to load actioned alerts.");
        }
        setItems(Array.isArray(data.actionedAlerts) ? data.actionedAlerts : []);
        setVisibleLimit(PAGE_STEP);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        setError(cleanText(err?.message || "Failed to load actioned alerts."));
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [days, managedClient?.clientName, cleanText]
  );

  useEffect(() => {
    void loadActioned(days);
  }, [loadActioned, days]);

  const effectiveClientFilter = managedClient?.clientName ? managedClient.clientName : clientFilter;

  const clientOptions = useMemo(() => {
    const names = new Set();
    items.forEach((it) => {
      if (it?.clientName) names.add(it.clientName);
    });
    if (managedClient?.clientName) names.add(managedClient.clientName);
    else if (names.size === 0 && Array.isArray(allClients)) {
      allClients.forEach((c) => {
        if (c?.clientName) names.add(c.clientName);
      });
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [items, allClients, managedClient?.clientName]);

  const categoryOptions = useMemo(() => {
    const cats = new Set();
    items.forEach((it) => {
      if (it?.categoryGroup) cats.add(it.categoryGroup);
    });
    return Array.from(cats).sort((a, b) => a.localeCompare(b));
  }, [items]);

  const getMergedNotes = useCallback(
    (item) => {
      const ctxNotes = getAlertNotesForItem ? getAlertNotesForItem(item) : [];
      const rowNotes = Array.isArray(item?.notes) ? item.notes : [];
      if (ctxNotes.length >= rowNotes.length && ctxNotes.length > 0) return ctxNotes;
      return rowNotes;
    },
    [getAlertNotesForItem]
  );

  const filteredItems = useMemo(() => {
    const parsedSearch = compileSearchQuery(searchQuery);
    return items.filter((item) => {
      if (outcomeFilter !== "all" && item.actionKind !== outcomeFilter) return false;
      if (effectiveClientFilter !== "all") {
        if (String(item.clientName || "").toLowerCase() !== String(effectiveClientFilter).toLowerCase()) {
          return false;
        }
      }
      if (categoryFilter !== "all" && item.categoryGroup !== categoryFilter) return false;

      if (!parsedSearch.isEmpty) {
        const notes = getMergedNotes(item);
        const fields = [
          item.clientName,
          cleanText(item.readableType),
          cleanText(item.categoryGroup),
          cleanText(item.headline),
          cleanText(item.detail),
          cleanText(item.actionTaken),
          item.actionedBy,
          ...notes.flatMap((n) => [n.authorName || n.author, cleanText(n.text)]),
        ];
        if (!matchesCompiledSearchQuery(fields, parsedSearch)) return false;
      }
      return true;
    });
  }, [items, outcomeFilter, effectiveClientFilter, categoryFilter, searchQuery, getMergedNotes, cleanText]);

  const countsByOutcome = useMemo(() => {
    let actioned = 0;
    let acknowledged = 0;
    items.forEach((it) => {
      if (it.actionKind === "actioned") actioned += 1;
      else acknowledged += 1;
    });
    return { all: items.length, actioned, acknowledged };
  }, [items]);

  const visibleItems = useMemo(
    () => filteredItems.slice(0, visibleLimit),
    [filteredItems, visibleLimit]
  );

  const groupedSections = useMemo(() => {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000;
    const startOfWeek = startOfToday - 6 * 24 * 60 * 60 * 1000;
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

    const buckets = [
      { key: "today", label: "Today", rows: [] },
      { key: "yesterday", label: "Yesterday", rows: [] },
      { key: "week", label: "Earlier this week", rows: [] },
      { key: "month", label: "Earlier this month", rows: [] },
      { key: "older", label: "Older", rows: [] },
    ];

    visibleItems.forEach((item) => {
      const ts = item.actionedAt ? Date.parse(item.actionedAt) : NaN;
      if (!Number.isFinite(ts)) {
        buckets[4].rows.push(item);
      } else if (ts >= startOfToday) {
        buckets[0].rows.push(item);
      } else if (ts >= startOfYesterday) {
        buckets[1].rows.push(item);
      } else if (ts >= startOfWeek) {
        buckets[2].rows.push(item);
      } else if (ts >= startOfMonth) {
        buckets[3].rows.push(item);
      } else {
        buckets[4].rows.push(item);
      }
    });

    return buckets.filter((b) => b.rows.length > 0);
  }, [visibleItems]);

  const formatTimestamp = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  return (
    <div className="pma-page-container" style={styles.container}>
      <div style={styles.header}>
        <h1 style={styles.title}>
          Actioned alerts{managedClient ? ` — ${managedClient.clientName}` : ""}
        </h1>
        <p style={styles.subtitle}>
          Audit history of fixes applied and alerts acknowledged across your clients.
        </p>
      </div>

      {topTabsBar}

      <div style={styles.card}>
        {error && <div style={styles.errorBanner}>{error}</div>}

        {/* Filter bar */}
        <div
          style={{
            display: "flex",
            gap: "10px",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            marginBottom: "16px",
            padding: "10px 12px",
            background: "#f8fafc",
            border: "1px solid #e2e8f0",
            borderRadius: "8px",
          }}
        >
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", flex: "1 1 auto" }}>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search client, alert, action taken, or person..."
              style={{
                flex: "1 1 220px",
                minWidth: 0,
                maxWidth: "100%",
                boxSizing: "border-box",
                fontSize: "var(--pma-text-input, 13px)",
                padding: "6px 10px",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                background: "#ffffff",
              }}
            />

            <div style={{ display: "flex", gap: "5px", flexWrap: "wrap" }}>
              {[
                { key: "all", label: `All (${countsByOutcome.all})` },
                { key: "actioned", label: `Actioned (${countsByOutcome.actioned})` },
                { key: "acknowledged", label: `Acknowledged (${countsByOutcome.acknowledged})` },
              ].map((opt) => {
                const active = outcomeFilter === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => setOutcomeFilter(opt.key)}
                    style={{
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: active ? "700" : "500",
                      padding: "5px 10px",
                      borderRadius: "6px",
                      border: `1px solid ${active ? "#1976d2" : "#cbd5e1"}`,
                      background: active ? "#eff6ff" : "#ffffff",
                      color: active ? "#1d4ed8" : "#475569",
                      cursor: "pointer",
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {!managedClient && clientOptions.length > 1 && (
              <select
                value={clientFilter}
                onChange={(e) => setClientFilter(e.target.value)}
                style={{
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  padding: "6px 10px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  background: "#ffffff",
                  color: "#334155",
                  maxWidth: "min(200px, 100%)",
                  minWidth: 0,
                  boxSizing: "border-box",
                }}
              >
                <option value="all">All clients</option>
                {clientOptions.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            )}

            {categoryOptions.length > 1 && (
              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                style={{
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  padding: "6px 10px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  background: "#ffffff",
                  color: "#334155",
                  maxWidth: "min(160px, 100%)",
                  minWidth: 0,
                  boxSizing: "border-box",
                }}
              >
                <option value="all">All categories</option>
                {categoryOptions.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            )}

            <select
              value={days}
              onChange={(e) => setDays(Number(e.target.value) || 30)}
              style={{
                fontSize: "var(--pma-text-sm, 12.5px)",
                padding: "6px 10px",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                background: "#ffffff",
                color: "#334155",
              }}
            >
              <option value={30}>Last 30 days</option>
              <option value={90}>Last 90 days</option>
              <option value={365}>All time</option>
            </select>
          </div>

          <button
            type="button"
            className="triage-btn"
            disabled={loading}
            onClick={() => void loadActioned(days)}
            style={{
              ...styles.buttonSecondary,
              fontSize: "var(--pma-text-sm, 12.5px)",
              padding: "6px 12px",
              opacity: loading ? 0.6 : 1,
            }}
          >
            {loading ? "Refreshing..." : "Refresh"}
          </button>
        </div>

        {loading && items.length === 0 ? (
          <div style={{ textAlign: "center", padding: "40px 16px", color: "#64748b" }}>
            <Spinner size={24} color="#1976d2" />
            <div style={{ marginTop: "10px", fontSize: "var(--pma-text-base, 13px)" }}>Loading actioned alerts...</div>
          </div>
        ) : filteredItems.length === 0 ? (
          <div
            style={{
              textAlign: "center",
              padding: "40px 20px",
              color: "#64748b",
              background: "#f8fafc",
              border: "1px dashed #cbd5e1",
              borderRadius: "8px",
            }}
          >
            <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: "600", color: "#334155", marginBottom: "6px" }}>
              {items.length === 0 ? "No actioned alerts in this period" : "No actioned alerts match these filters"}
            </div>
            <div style={{ fontSize: "var(--pma-text-base, 13px)" }}>
              {items.length === 0
                ? "Try expanding the date range above or action alerts from the Alerts tab."
                : "Try adjusting your search or filter selections."}
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
            {groupedSections.map((section) => (
              <div key={section.key}>
                <div
                  style={{
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: "700",
                    textTransform: "uppercase",
                    letterSpacing: "0.6px",
                    color: "#64748b",
                    marginBottom: "8px",
                    paddingBottom: "4px",
                    borderBottom: "1px solid #e2e8f0",
                  }}
                >
                  {section.label} ({section.rows.length})
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  {section.rows.map((item) => {
                    const isFix = item.actionKind === "actioned";
                    const notes = getMergedNotes(item);
                    const latestNote = notes.length > 0 ? notes[notes.length - 1] : null;
                    const rawHeadline = String(item.headline || item.readableType || "Alert");
                    const headline = cleanText(
                      item.alertType === "retroactive_outgoings_update"
                        ? rawHeadline.replace(/\(\s*Δ\s*([+-]?£-?[\d,]+(?:\.\d+)?)\s*\)/g, "($1)")
                        : rawHeadline
                    );
                    const rawDetail = item.alertType === "retroactive_outgoings_update"
                      ? parseRetroactiveOutgoingsDetail(item.detail || "", item.headline || "").basicText || (item.detail || "")
                      : (item.detail || "");
                    const detail = cleanText(rawDetail);
                    const actionTaken = cleanText(item.actionTaken || "");

                    return (
                      <div
                        key={item.id || item.fingerprintHash || `${item.clientName}-${item.actionedAt}`}
                        style={{
                          border: "1px solid #e2e8f0",
                          borderLeft: `4px solid ${isFix ? "#10b981" : "#6366f1"}`,
                          borderRadius: "8px",
                          padding: "12px 14px",
                          background: "#ffffff",
                          display: "flex",
                          flexDirection: "column",
                          gap: "7px",
                          width: "100%",
                          maxWidth: "100%",
                          minWidth: 0,
                          boxSizing: "border-box",
                          overflowWrap: "anywhere",
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px", flexWrap: "wrap" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                            <span
                              style={{
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: "700",
                                background: isFix ? "#ecfdf5" : "#eef2ff",
                                color: isFix ? "#065f46" : "#3730a3",
                                border: `1px solid ${isFix ? "#a7f3d0" : "#c7d2fe"}`,
                                borderRadius: "10px",
                                padding: "1px 8px",
                              }}
                            >
                              ✓ {isFix ? "Actioned" : "Acknowledged"}
                            </span>
                            {item.clientName && (
                              <span
                                style={{
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: "700",
                                  background: "#f1f5f9",
                                  color: "#1e293b",
                                  border: "1px solid #cbd5e1",
                                  borderRadius: "10px",
                                  padding: "1px 8px",
                                }}
                              >
                                {item.clientName}
                              </span>
                            )}
                            {item.readableType && (
                              <span
                                style={{
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: "600",
                                  background: "#f8fafc",
                                  color: "#475569",
                                  border: "1px solid #cbd5e1",
                                  borderRadius: "10px",
                                  padding: "1px 8px",
                                }}
                              >
                                {cleanText(item.readableType)}
                              </span>
                            )}
                          </div>

                          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                            {item.actionedAt && (
                              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                                {formatTimestamp(item.actionedAt)}
                              </span>
                            )}
                            <button
                              type="button"
                              className="triage-btn"
                              onClick={() => openAlertNotesModal?.(item, item.categoryGroup === "Proactive", item.categoryGroup === "Info")}
                              style={{
                                ...styles.buttonSecondary,
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                padding: "3px 9px",
                                color: notes.length > 0 ? "#4338ca" : "#475569",
                                background: notes.length > 0 ? "#eef2ff" : "#ffffff",
                                borderColor: notes.length > 0 ? "#c7d2fe" : "#cbd5e1",
                              }}
                            >
                              {notes.length > 0 ? `Notes (${notes.length})` : "Notes"}
                            </button>
                          </div>
                        </div>

                        <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: "600", color: "#0f172a", wordBreak: "break-word" }}>
                          {headline}
                        </div>

                        {detail && detail !== headline && (
                          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", lineHeight: "1.45", wordBreak: "break-word", whiteSpace: item.alertType === "retroactive_outgoings_update" ? "pre-line" : undefined }}>
                            {detail}
                          </div>
                        )}

                        <div
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            flexWrap: "wrap",
                            gap: "8px",
                            paddingTop: "4px",
                            borderTop: "1px solid #f1f5f9",
                            fontSize: "var(--pma-text-sm, 12px)",
                          }}
                        >
                          <div style={{ color: isFix ? "#065f46" : "#3730a3", fontWeight: "600" }}>
                            {actionTaken ? `Action taken: ${actionTaken}` : isFix ? "Fix applied" : "Acknowledged"}
                          </div>
                          {item.actionedBy && (
                            <div style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                              By {item.actionedBy}
                            </div>
                          )}
                        </div>

                        {latestNote && (
                          <div
                            style={{
                              background: "#f5f3ff",
                              border: "1px solid #e0e7ff",
                              borderRadius: "6px",
                              padding: "6px 10px",
                              fontSize: "var(--pma-text-sm, 12px)",
                              color: "#312e81",
                            }}
                          >
                            <span style={{ fontWeight: "600" }}>{latestNote.system ? "System" : (latestNote.authorName || latestNote.author || latestNote.authorEmail || "Team")}</span>
                            {latestNote.timestamp || latestNote.createdAt ? (
                              <span style={{ color: "#6366f1", fontSize: "var(--pma-text-xs, 11px)" }}> · {formatAlertNoteDate(latestNote.timestamp || latestNote.createdAt)}</span>
                            ) : null}
                            <span>: {cleanText(latestNote.text)}</span>
                            {notes.length > 1 ? (
                              <span style={{ color: "#4338ca", marginLeft: "6px", fontSize: "var(--pma-text-xs, 11px)" }}>
                                (+{notes.length - 1} earlier)
                              </span>
                            ) : null}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}

            {filteredItems.length > visibleLimit && (
              <div style={{ textAlign: "center", paddingTop: "6px" }}>
                <button
                  type="button"
                  className="triage-btn"
                  onClick={() => setVisibleLimit((prev) => prev + PAGE_STEP)}
                  style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-base, 13px)", padding: "8px 18px" }}
                >
                  Show more ({filteredItems.length - visibleLimit} remaining)
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
