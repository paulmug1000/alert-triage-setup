import React, { useCallback, useEffect, useMemo, useState } from "react";
import Spinner from "../Spinner";
import InvoiceDetailsModal from "../InvoiceDetailsModal";
import JobDetailModal from "../JobDetailModal";
import { useAppGlobals } from "../../hooks/useAppGlobals";

function formatMoney(amount, currencyCode = "GBP") {
  const n = Number(amount);
  const sym = currencyCode === "USD" ? "$" : currencyCode === "EUR" ? "€" : "£";
  const safe = Number.isFinite(n) ? n : 0;
  return `${sym}${safe.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const AGING_FILTERS = [
  { key: "all", label: "All overdue" },
  { key: "1_30", label: "1–30 days" },
  { key: "31_60", label: "31–60 days" },
  { key: "61_90", label: "61–90 days" },
  { key: "90_plus", label: "90+ days" },
];

export default function OverdueInvoicesTabView({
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
  const [bucketFilter, setBucketFilter] = useState("all");
  const [clientFilter, setClientFilter] = useState(managedClient?.clientName || "");
  const [searchQuery, setSearchQuery] = useState("");
  const [viewingInvoice, setViewingInvoice] = useState(null);
  const [viewingJobTarget, setViewingJobTarget] = useState(null);

  useEffect(() => {
    if (managedClient?.clientName) {
      setClientFilter(managedClient.clientName);
    }
  }, [managedClient?.clientName]);

  const loadOverdueInvoices = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "get_overdue_invoices",
          ...(managedClient?.clientName ? { clientName: managedClient.clientName } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to load overdue invoices.");
      }
      setItems(Array.isArray(data.items) ? data.items : []);
      setSummary(data.summary || null);
      if (!managedClient?.clientName && typeof data?.summary?.totalCount === "number") {
        onCountsLoaded?.(data.summary.totalCount);
      }
    } catch (err) {
      setError(err?.message || "Failed to load overdue invoices.");
    } finally {
      setLoading(false);
    }
  }, [managedClient?.clientName, onCountsLoaded]);

  useEffect(() => {
    loadOverdueInvoices();
  }, [loadOverdueInvoices]);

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
      if (bucketFilter !== "all" && it.agingBucket !== bucketFilter) return false;
      if (clientFilter && String(it.clientName || "").toLowerCase() !== clientFilter.toLowerCase()) return false;
      if (q) {
        const hay = `${it.clientName} ${it.invoiceNo} ${it.endClientName} ${it.jobName} ${it.projectCode} ${it.contactName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, bucketFilter, clientFilter, searchQuery]);

  const filteredTotalDue = useMemo(
    () => Math.round(filteredItems.reduce((sum, it) => sum + (Number(it.amountDue) || 0), 0) * 100) / 100,
    [filteredItems]
  );

  const buckets = summary?.buckets || {};
  const isReadOnly = Boolean(user?.isReadOnly);

  return (
    <div className="pma-page-container" style={styles.container}>
      <div className="client-selection-card" style={styles.card}>
        {topTabsBar}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px", marginBottom: "16px" }}>
          <div>
            <h1 style={styles.title}>Overdue invoices</h1>
            <p style={styles.subtitle}>
              Unpaid invoices past their accounting due date compared with Pulse expected pay dates.
            </p>
          </div>
          <button
            type="button"
            className="triage-btn"
            onClick={loadOverdueInvoices}
            disabled={loading}
            style={{ ...styles.buttonSecondary, fontSize: "13px" }}
          >
            {loading ? "Refreshing..." : "Refresh"}
          </button>
        </div>

        {/* Aging summary & clickable bucket pills */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginBottom: "14px", alignItems: "center" }}>
          {AGING_FILTERS.map((f) => {
            const count = f.key === "all" ? (summary?.totalCount ?? items.length) : (buckets[f.key]?.count || 0);
            const amt = f.key === "all" ? (summary?.totalAmountDue ?? 0) : (buckets[f.key]?.amount || 0);
            const isActive = bucketFilter === f.key;
            return (
              <button
                key={f.key}
                type="button"
                onClick={() => setBucketFilter(f.key)}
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
                {amt > 0 && <span style={{ color: "#64748b", fontSize: "11px" }}>· {formatMoney(amt)}</span>}
              </button>
            );
          })}
        </div>

        {/* Search & Client Filter */}
        <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", alignItems: "center", marginBottom: "16px" }}>
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search invoice, client, end client, job..."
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
          <div style={{ fontSize: "12.5px", color: "#475569", fontWeight: "600" }}>
            Showing {filteredItems.length} invoice{filteredItems.length === 1 ? "" : "s"} · Total due: {formatMoney(filteredTotalDue)}
          </div>
        </div>

        {error && <div style={styles.errorBanner}>{error}</div>}

        {loading && items.length === 0 ? (
          <div style={{ padding: "36px", textAlign: "center", color: "#64748b", display: "flex", alignItems: "center", justifyContent: "center", gap: "10px" }}>
            <Spinner size={18} />
            <span>Loading overdue invoices...</span>
          </div>
        ) : filteredItems.length === 0 ? (
          <div style={{ padding: "36px", textAlign: "center", color: "#64748b", background: "#f8fafc", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
            No overdue invoices match the current filters.
          </div>
        ) : (
          <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12.5px", textAlign: "left" }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                  {!managedClient && <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>Client</th>}
                  <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>Invoice no.</th>
                  <th style={{ padding: "10px 12px" }}>End client</th>
                  <th style={{ padding: "10px 12px" }}>Linked job</th>
                  <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>Accounting due</th>
                  <th style={{ padding: "10px 12px", whiteSpace: "nowrap" }}>Pulse expected pay</th>
                  <th style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>Days overdue</th>
                  <th style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>Amount due</th>
                  <th style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((it, idx) => {
                  const severe = it.daysOverdue > 60;
                  const cInfo = allClientsMap?.[it.clientName] || null;
                  const resolvedClientId = it.clientId || cInfo?.clientId || "";
                  return (
                    <tr key={it.id || idx} style={{ borderBottom: "1px solid #f1f5f9", background: idx % 2 === 0 ? "#ffffff" : "#fafafa" }}>
                      {!managedClient && (
                        <td style={{ padding: "10px 12px", fontWeight: "600", color: "#0f172a", whiteSpace: "nowrap" }}>{it.clientName}</td>
                      )}
                      <td style={{ padding: "10px 12px", fontWeight: "700", color: "#1e293b", whiteSpace: "nowrap" }}>
                        {it.invoiceNo || "—"}
                      </td>
                      <td style={{ padding: "10px 12px", color: "#334155" }}>{it.endClientName || it.contactName || "—"}</td>
                      <td style={{ padding: "10px 12px", color: "#334155" }}>
                        {it.jobName ? (
                          <span>
                            {it.jobName}
                            {it.projectCode ? <span style={{ color: "#64748b" }}> [{it.projectCode}]</span> : null}
                          </span>
                        ) : (
                          <span style={{ color: "#94a3b8" }}>Unmatched</span>
                        )}
                      </td>
                      <td style={{ padding: "10px 12px", whiteSpace: "nowrap", color: "#334155" }}>{it.dueDate || "—"}</td>
                      <td style={{ padding: "10px 12px", whiteSpace: "nowrap", color: "#64748b" }}>{it.pulseExpectedPayDate || "—"}</td>
                      <td style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>
                        <span
                          style={{
                            display: "inline-block",
                            padding: "2px 8px",
                            borderRadius: "10px",
                            fontSize: "11px",
                            fontWeight: "700",
                            background: severe ? "#fef2f2" : "#fffbeb",
                            color: severe ? "#b91c1c" : "#b45309",
                            border: `1px solid ${severe ? "#fecaca" : "#fde68a"}`,
                          }}
                        >
                          {it.daysOverdue}d
                        </span>
                      </td>
                      <td style={{ padding: "10px 12px", textAlign: "right", fontWeight: "700", color: "#0f172a", whiteSpace: "nowrap" }}>
                        {formatMoney(it.amountDue, it.currencyCode)}
                      </td>
                      <td style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }}>
                        <div style={{ display: "inline-flex", gap: "6px", flexWrap: "wrap", justifyContent: "flex-end" }}>
                          {it.invoiceNo && (
                            <button
                              type="button"
                              className="triage-btn"
                              onClick={() => setViewingInvoice({
                                invoiceNo: it.invoiceNo,
                                ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
                                clientName: it.clientName,
                                fallbackSummary: {
                                  invoiceNo: it.invoiceNo,
                                  contactName: it.contactName || it.endClientName,
                                  amount: it.total,
                                  amountDue: it.amountDue,
                                  issueDate: it.issueDate,
                                  dueDate: it.dueDate,
                                  status: it.status,
                                },
                              })}
                              style={{ ...styles.buttonSecondary, fontSize: "11px", padding: "3px 8px" }}
                            >
                              View invoice
                            </button>
                          )}
                          {(it.jobName || it.projectCode || (isAdmin && it.sheetRow)) && (
                            <button
                              type="button"
                              className="triage-btn"
                              onClick={() => setViewingJobTarget({
                                clientId: resolvedClientId,
                                clientName: it.clientName,
                                tabName: "Confirmed",
                                ...(isAdmin && it.sheetRow ? { rowNum: it.sheetRow } : {}),
                                projectCode: it.projectCode || "",
                                endClientName: it.endClientName || it.contactName || "",
                                jobName: it.jobName || "",
                                client: { clientId: resolvedClientId, clientName: it.clientName },
                              })}
                              style={{ ...styles.buttonSecondary, fontSize: "11px", padding: "3px 8px", color: "#0284c7", borderColor: "#bae6fd" }}
                            >
                              View job
                            </button>
                          )}
                          {!isReadOnly && typeof openCreateTaskModal === "function" && (
                            <button
                              type="button"
                              className="triage-btn"
                              onClick={() => openCreateTaskModal({
                                clientName: it.clientName,
                                alertType: "overdue_invoice",
                                alertKey: `overdue_invoice|${it.clientName}|${it.invoiceNo || it.id}`,
                                heading: `Follow up overdue invoice ${it.invoiceNo}`,
                                detail: `${it.endClientName || it.contactName} — Invoice ${it.invoiceNo} (${formatMoney(it.amountDue, it.currencyCode)} due ${it.dueDate}, ${it.daysOverdue} days overdue)`,
                                summary: {
                                  summary: `Overdue invoice ${it.invoiceNo}: ${formatMoney(it.amountDue, it.currencyCode)} (${it.daysOverdue} days overdue)`,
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

      {viewingInvoice && (
        <InvoiceDetailsModal
          isOpen={Boolean(viewingInvoice)}
          target={viewingInvoice}
          surface="pma"
          isAdmin={isAdmin}
          onClose={() => setViewingInvoice(null)}
        />
      )}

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
              loadOverdueInvoices();
            }
          }}
        />
      )}
    </div>
  );
}
