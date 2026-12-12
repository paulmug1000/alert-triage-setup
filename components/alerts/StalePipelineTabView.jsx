import React, { useCallback, useEffect, useMemo, useState } from "react";
import Spinner from "../Spinner";
import JobDetailModal from "../JobDetailModal";
import { useAppGlobals } from "../../hooks/useAppGlobals";

function formatMoney(amount) {
  const n = Number(amount);
  const safe = Number.isFinite(n) ? n : 0;
  return `£${safe.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const REASON_FILTERS = [
  { key: "all", label: "All stale" },
  { key: "past_start_date", label: "Past start date" },
  { key: "untouched_30d", label: "Untouched 30+ days" },
];

export default function StalePipelineTabView({
  styles,
  topTabsBar = null,
  allClients = [],
  managedClient = null,
  isAdmin = false,
  user = null,
  openCreateTaskModal,
  onCountsLoaded,
}) {
  const { allClientsMap, invalidateCachedClientData } = useAppGlobals();
  const [items, setItems] = useState([]);
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reasonFilter, setReasonFilter] = useState("all");
  const [clientFilter, setClientFilter] = useState(managedClient?.clientName || "");
  const [searchQuery, setSearchQuery] = useState("");
  const [viewingJobTarget, setViewingJobTarget] = useState(null);

  useEffect(() => {
    if (managedClient?.clientName) {
      setClientFilter(managedClient.clientName);
    }
  }, [managedClient?.clientName]);

  const loadStalePipeline = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "get_stale_pipeline_jobs",
          ...(managedClient?.clientName ? { clientName: managedClient.clientName } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to load stale pipeline jobs.");
      }
      setItems(Array.isArray(data.items) ? data.items : []);
      setSummary(data.summary || null);
      if (!managedClient?.clientName && typeof data?.summary?.totalCount === "number") {
        onCountsLoaded?.(data.summary.totalCount);
      }
    } catch (err) {
      setError(err?.message || "Failed to load stale pipeline jobs.");
    } finally {
      setLoading(false);
    }
  }, [managedClient?.clientName, onCountsLoaded]);

  useEffect(() => {
    loadStalePipeline();
  }, [loadStalePipeline]);

  const clientOptions = useMemo(() => {
    const names = new Set();
    for (const c of allClients || []) {
      if (c?.clientName) names.add(c.clientName);
    }
    for (const it of items) {
      if (it?.clientName) names.add(it.clientName);
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [allClients, items]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items.filter((it) => {
      if (reasonFilter === "past_start_date" && it.staleReason !== "past_start_date" && it.staleReason !== "both") return false;
      if (reasonFilter === "untouched_30d" && it.staleReason !== "untouched_30d" && it.staleReason !== "both") return false;
      if (clientFilter && String(it.clientName || "").toLowerCase() !== clientFilter.toLowerCase()) return false;
      if (q) {
        const hay = `${it.clientName} ${it.endClientName} ${it.jobName} ${it.projectCode} ${it.leadOwner}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, reasonFilter, clientFilter, searchQuery]);

  const isReadOnly = Boolean(user?.isReadOnly);

  const renderReasonBadge = (it) => {
    const parts = [];
    if (it.staleReason === "past_start_date" || it.staleReason === "both") {
      parts.push(
        <span
          key="past"
          style={{
            display: "inline-block",
            padding: "2px 8px",
            borderRadius: "10px",
            fontSize: "11px",
            fontWeight: "600",
            background: "#fef2f2",
            color: "#b91c1c",
            border: "1px solid #fecaca",
          }}
        >
          Start date passed ({it.daysPastStart}d)
        </span>
      );
    }
    if (it.staleReason === "untouched_30d" || it.staleReason === "both") {
      parts.push(
        <span
          key="untouched"
          style={{
            display: "inline-block",
            padding: "2px 8px",
            borderRadius: "10px",
            fontSize: "11px",
            fontWeight: "600",
            background: "#fffbeb",
            color: "#b45309",
            border: "1px solid #fde68a",
          }}
        >
          Untouched {it.daysUntouched}d
        </span>
      );
    }
    return <div style={{ display: "flex", gap: "4px", flexWrap: "wrap" }}>{parts}</div>;
  };

  return (
    <div className="pma-page-container" style={styles.container}>
      <div className="client-selection-card" style={styles.card}>
        {topTabsBar}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px", marginBottom: "16px" }}>
          <div>
            <h1 style={styles.title}>Stale pipeline</h1>
            <p style={styles.subtitle}>
              Active pipeline jobs whose start date has passed or that have not been updated for more than 30 days.
            </p>
          </div>
          <button
            type="button"
            className="triage-btn"
            onClick={loadStalePipeline}
            disabled={loading}
            style={{ ...styles.buttonSecondary, fontSize: "13px" }}
          >
            {loading ? "Refreshing..." : "Refresh"}
          </button>
        </div>

        {/* Summary & filter pills */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: "10px", marginBottom: "14px", alignItems: "center" }}>
          {REASON_FILTERS.map((f) => {
            const count =
              f.key === "all"
                ? (summary?.totalCount ?? items.length)
                : f.key === "past_start_date"
                  ? (summary?.pastStartDateCount ?? 0)
                  : (summary?.untouched30dCount ?? 0);
            const isActive = reasonFilter === f.key;
            return (
              <button
                key={f.key}
                type="button"
                onClick={() => setReasonFilter(f.key)}
                style={{
                  padding: "6px 12px",
                  borderRadius: "8px",
                  border: `1px solid ${isActive ? "#1976d2" : "#cbd5e1"}`,
                  background: isActive ? "#eff6ff" : "#ffffff",
                  color: isActive ? "#1d4ed8" : "#334155",
                  fontSize: "12px",
                  fontWeight: isActive ? "700" : "500",
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                <span>{f.label}</span>
                <span style={{ fontWeight: "700" }}>({count})</span>
              </button>
            );
          })}
          {summary && (
            <div style={{ marginLeft: "auto", fontSize: "12.5px", color: "#475569", display: "flex", gap: "14px", flexWrap: "wrap" }}>
              <span>Unweighted: <strong>{formatMoney(summary.totalRevenue)}</strong></span>
              <span>Weighted: <strong>{formatMoney(summary.totalWeightedRevenue)}</strong></span>
            </div>
          )}
        </div>

        {/* Search & Client Filter */}
        <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", alignItems: "center", marginBottom: "16px" }}>
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search client, end client, job, owner..."
            style={{
              flex: "1 1 240px",
              padding: "8px 12px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              fontSize: "13px",
              outline: "none",
            }}
          />
          {!managedClient && clientOptions.length > 1 && (
            <select
              value={clientFilter}
              onChange={(e) => setClientFilter(e.target.value)}
              style={{
                padding: "8px 12px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                fontSize: "13px",
                color: "#1e293b",
              }}
            >
              <option value="">All clients ({clientOptions.length})</option>
              {clientOptions.map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </select>
          )}
        </div>

        {error && <div style={styles.errorBanner}>{error}</div>}

        {loading && items.length === 0 ? (
          <div style={{ padding: "36px", textAlign: "center", color: "#64748b", display: "flex", alignItems: "center", justifyContent: "center", gap: "10px" }}>
            <Spinner size={18} />
            <span>Loading stale pipeline jobs...</span>
          </div>
        ) : filteredItems.length === 0 ? (
          <div style={{ padding: "36px", textAlign: "center", color: "#64748b", background: "#f8fafc", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
            No stale pipeline jobs match the current filters.
          </div>
        ) : (
          <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12.5px", textAlign: "left" }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                  {!managedClient && <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>Client</th>}
                  <th style={{ padding: "10px 12px" }}>End client</th>
                  <th style={{ padding: "10px 12px" }}>Job</th>
                  <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>Start date</th>
                  <th style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>Likelihood</th>
                  <th style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>Revenue</th>
                  <th style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>Weighted value</th>
                  <th style={{ padding: "10px 12px" }}>Status</th>
                  <th style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((it, idx) => {
                  const cInfo = allClientsMap?.[it.clientName] || null;
                  const resolvedClientId = it.clientId || cInfo?.clientId || "";
                  return (
                    <tr key={it.id || idx} style={{ borderBottom: "1px solid #f1f5f9", background: idx % 2 === 0 ? "#ffffff" : "#fafafa" }}>
                      {!managedClient && (
                        <td style={{ padding: "10px 12px", fontWeight: "600", color: "#0f172a", whiteSpace: "nowrap" }}>{it.clientName}</td>
                      )}
                      <td style={{ padding: "10px 12px", color: "#334155" }}>{it.endClientName || "—"}</td>
                      <td style={{ padding: "10px 12px", color: "#1e293b", fontWeight: "600" }}>
                        {it.jobName || "—"}
                        {it.projectCode ? <span style={{ color: "#64748b", fontWeight: "400" }}> [{it.projectCode}]</span> : null}
                      </td>
                      <td style={{ padding: "10px 12px", whiteSpace: "nowrap", color: "#334155" }}>{it.startDate || "—"}</td>
                      <td style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap", color: "#334155" }}>{it.likelihoodPct}%</td>
                      <td style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap", color: "#334155" }}>{formatMoney(it.revenue)}</td>
                      <td style={{ padding: "10px 12px", textAlign: "right", fontWeight: "700", color: "#0f172a", whiteSpace: "nowrap" }}>
                        {formatMoney(it.weightedRevenue)}
                      </td>
                      <td style={{ padding: "10px 12px" }}>{renderReasonBadge(it)}</td>
                      <td style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>
                        <div style={{ display: "inline-flex", gap: "6px", flexWrap: "wrap", justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            className="triage-btn"
                            onClick={() => setViewingJobTarget({
                              clientId: resolvedClientId,
                              clientName: it.clientName,
                              tabName: "Pipeline",
                              ...(isAdmin && it.sheetRow ? { rowNum: it.sheetRow } : {}),
                              projectCode: it.projectCode || "",
                              endClientName: it.endClientName || "",
                              jobName: it.jobName || "",
                              client: { clientId: resolvedClientId, clientName: it.clientName },
                            })}
                            style={{ ...styles.buttonSecondary, fontSize: "11px", padding: "3px 8px", color: "#0284c7", borderColor: "#bae6fd" }}
                          >
                            Edit job
                          </button>
                          {!isReadOnly && typeof openCreateTaskModal === "function" && (
                            <button
                              type="button"
                              className="triage-btn"
                              onClick={() => openCreateTaskModal({
                                clientName: it.clientName,
                                alertType: "stale_pipeline_job",
                                alertKey: `stale_pipeline|${it.clientName}|${it.id}`,
                                heading: `Review stale pipeline job: ${it.jobName}`,
                                detail: `${it.endClientName} — ${it.jobName} (${it.likelihoodPct}%, ${formatMoney(it.revenue)}, start ${it.startDate || "unset"})`,
                                summary: {
                                  summary: `Stale pipeline job ${it.jobName} (${it.daysStale}d stale)`,
                                },
                              }, false)}
                              style={{ ...styles.buttonSecondary, fontSize: "11px", padding: "3px 8px", color: "#7c3aed", borderColor: "#c4b5fd" }}
                            >
                              Create task
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {viewingJobTarget && (
        <JobDetailModal
          isOpen={Boolean(viewingJobTarget)}
          target={viewingJobTarget}
          isAdmin={isAdmin}
          onClose={(saved) => {
            const tgt = viewingJobTarget;
            setViewingJobTarget(null);
            if (saved === true && tgt) {
              const cacheKey = tgt.clientId || tgt.clientName || "";
              if (cacheKey) invalidateCachedClientData?.(cacheKey);
              loadStalePipeline();
            }
          }}
        />
      )}
    </div>
  );
}
