import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Spinner from "./Spinner";
import { downloadCsv } from "../utils/helpers";
import { useModalEscape } from "../hooks/useModalEscape";
import { useAuth } from "../hooks/useAuth";

const MASTER_COMP_TABS = ["InvComp", "DirComp", "CRMComp", "PLComp", "TimeComp", "Outgoings"];
const BRIDGE_TABS = ["Confirmed", "Pipeline", "Outgoings", "OutgNotes", "NBtoFind", "Salaries", "Budget", "Cash", "KeyInfo"];

function formatCellPreview(val) {
  if (val === null || val === undefined || val === "") return "";
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "object") {
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return String(val);
}

function downloadCsvFile(filename, headers, rows) {
  const out = [];
  if (Array.isArray(headers) && headers.length > 0) {
    out.push(headers.map(formatCellPreview));
  }
  for (const r of rows || []) {
    out.push((Array.isArray(r) ? r : []).map(formatCellPreview));
  }
  downloadCsv(filename, out);
}

function formatRowDetailValue(val) {
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "object") {
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return String(val);
    }
  }
  return String(val);
}

export default function AdminRelationalInspectorModal({
  isOpen,
  onClose,
  clientName = "APPTEST",
  initialTab = "relational",
}) {
  const auth = useAuth?.();
  const isSysAdmin = Boolean(auth?.user && !auth.user.isReadOnly && (auth.user.isAdmin || auth.user.role === "Admin"));
  const [activeSection, setActiveSection] = useState(initialTab || "relational");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const reqIdRef = useRef(0);

  useModalEscape(Boolean(isOpen), onClose);

  // Tab 1: Relational domain tables
  const [domainTable, setDomainTable] = useState("pulse_jobs");
  const [domainSearch, setDomainSearch] = useState("");
  const [domainScope, setDomainScope] = useState("client");
  const [domainOffset, setDomainOffset] = useState(0);
  const [selectedRowIdx, setSelectedRowIdx] = useState(null);
  const [copiedRowJson, setCopiedRowJson] = useState(false);
  const [domainData, setDomainData] = useState({
    columns: [],
    rows: [],
    totalCount: 0,
    catalog: [],
    tableScope: "client_id",
    scope: "client",
  });

  // Tab 2: Master comparisons
  const [compTab, setCompTab] = useState("InvComp");
  const [compData, setCompData] = useState({ rows: [], totalRows: 0, totalCols: 0, evaluationMode: "" });

  // Tab 3: Sheet bridge & projector
  const [bridgeTab, setBridgeTab] = useState("Confirmed");
  const [bridgeOffset, setBridgeOffset] = useState(0);
  const [bridgeData, setBridgeData] = useState(null);

  // Tab 4: Execution & automation logs
  const [logSource, setLogSource] = useState("execution");
  const [logSearch, setLogSearch] = useState("");
  const [logOffset, setLogOffset] = useState(0);
  const [logData, setLogData] = useState({ rows: [], totalCount: 0 });
  const [expandedLogId, setExpandedLogId] = useState(null);

  useEffect(() => {
    if (isOpen && initialTab) {
      setActiveSection(initialTab);
    }
  }, [isOpen, initialTab]);

  const fetchRelationalDomain = useCallback(
    async (tbl = domainTable, searchVal = domainSearch, off = domainOffset, scopeVal = domainScope) => {
      const reqId = ++reqIdRef.current;
      setLoading(true);
      setError("");
      setSelectedRowIdx(null);
      try {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "inspect_relational_domain",
            clientName,
            domainTable: tbl,
            search: searchVal,
            scope: scopeVal,
            limit: 50,
            offset: off,
          }),
        });
        const data = await res.json();
        if (reqId !== reqIdRef.current) return;
        if (!res.ok || !data.success) throw new Error(data.error || "Could not load relational table.");
        setDomainData({
          columns: data.columns || [],
          rows: data.rows || [],
          totalCount: data.totalCount || 0,
          catalog: data.catalog || [],
          tableScope: data.tableScope || "client_id",
          scope: data.scope || scopeVal,
        });
      } catch (err) {
        if (reqId === reqIdRef.current) setError(err.message);
      } finally {
        if (reqId === reqIdRef.current) setLoading(false);
      }
    },
    [clientName, domainTable, domainSearch, domainOffset, domainScope]
  );

  const fetchMasterComparison = useCallback(
    async (tName = compTab, refresh = false) => {
      const reqId = ++reqIdRef.current;
      setLoading(true);
      setError("");
      try {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "inspect_master_comparison_direct",
            clientName,
            tabName: tName,
            maxRows: 200,
            maxCols: 45,
            refresh,
          }),
        });
        const data = await res.json();
        if (reqId !== reqIdRef.current) return;
        if (!res.ok || !data.success) throw new Error(data.error || "Could not load comparison view.");
        setCompData({
          rows: data.rows || [],
          totalRows: data.totalRows || 0,
          totalCols: data.totalCols || 0,
          evaluationMode: data.evaluationMode || "",
        });
      } catch (err) {
        if (reqId === reqIdRef.current) setError(err.message);
      } finally {
        if (reqId === reqIdRef.current) setLoading(false);
      }
    },
    [clientName, compTab]
  );

  const fetchBridgeDiagnostics = useCallback(
    async (tName = bridgeTab, off = bridgeOffset) => {
      const reqId = ++reqIdRef.current;
      setLoading(true);
      setError("");
      try {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "inspect_sheet_bridge_diagnostics",
            clientName,
            tabName: tName,
            maxRows: 120,
            maxCols: 45,
            limit: 50,
            offset: off,
          }),
        });
        const data = await res.json();
        if (reqId !== reqIdRef.current) return;
        if (!res.ok || !data.success) throw new Error(data.error || "Could not load Sheet Bridge diagnostics.");
        setBridgeData(data);
      } catch (err) {
        if (reqId === reqIdRef.current) setError(err.message);
      } finally {
        if (reqId === reqIdRef.current) setLoading(false);
      }
    },
    [clientName, bridgeTab, bridgeOffset]
  );

  const fetchLogs = useCallback(
    async (src = logSource, searchVal = logSearch, off = logOffset) => {
      const reqId = ++reqIdRef.current;
      setLoading(true);
      setError("");
      try {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "inspect_execution_logs_direct",
            clientName,
            logSource: src,
            search: searchVal,
            limit: 50,
            offset: off,
          }),
        });
        const data = await res.json();
        if (reqId !== reqIdRef.current) return;
        if (!res.ok || !data.success) throw new Error(data.error || "Could not load execution logs.");
        setLogData({
          rows: data.rows || [],
          totalCount: data.totalCount || 0,
        });
      } catch (err) {
        if (reqId === reqIdRef.current) setError(err.message);
      } finally {
        if (reqId === reqIdRef.current) setLoading(false);
      }
    },
    [clientName, logSource, logSearch, logOffset]
  );

  useEffect(() => {
    if (!isOpen) return;
    if (activeSection === "relational") fetchRelationalDomain(domainTable, domainSearch, domainOffset, domainScope);
    else if (activeSection === "comparisons") fetchMasterComparison(compTab, false);
    else if (activeSection === "bridge") fetchBridgeDiagnostics(bridgeTab, bridgeOffset);
    else if (activeSection === "logs") fetchLogs(logSource, logSearch, logOffset);
  }, [
    isOpen,
    activeSection,
    domainTable,
    domainSearch,
    domainScope,
    domainOffset,
    compTab,
    bridgeTab,
    bridgeOffset,
    logSource,
    logSearch,
    logOffset,
    fetchRelationalDomain,
    fetchMasterComparison,
    fetchBridgeDiagnostics,
    fetchLogs,
  ]);

  const groupedCatalog = useMemo(() => {
    const items = domainData.catalog.length > 0
      ? domainData.catalog
      : [{ table: "pulse_jobs", label: "Jobs & retainers", group: "Jobs & retainers", scope: "client_id" }];
    const map = new Map();
    for (const item of items) {
      const g = item.group || "Other";
      if (!map.has(g)) map.set(g, []);
      map.get(g).push(item);
    }
    return [...map.entries()];
  }, [domainData.catalog]);

  const activeCatalogItem = useMemo(() => {
    return domainData.catalog.find((c) => c.table === domainTable) || null;
  }, [domainData.catalog, domainTable]);

  const activeTableScope = activeCatalogItem?.scope || domainData.tableScope || "client_id";
  const selectedRowObj =
    selectedRowIdx !== null && Array.isArray(domainData.rows) && domainData.rows[selectedRowIdx]
      ? domainData.rows[selectedRowIdx]
      : null;

  if (!isOpen || !isSysAdmin) return null;

  const sectionTabs = [
    { id: "relational", label: "Relational tables" },
    { id: "comparisons", label: "Master comparisons" },
    { id: "bridge", label: "Sheet bridge & projector" },
    { id: "logs", label: "Execution logs" },
  ];

  const handleExportCsv = () => {
    if (activeSection === "relational") {
      const hdrs = domainData.columns || [];
      const rows = (domainData.rows || []).map((r) => hdrs.map((c) => r[c]));
      downloadCsvFile(`${clientName}-${domainTable}.csv`, hdrs, rows);
    } else if (activeSection === "comparisons") {
      downloadCsvFile(`${clientName}-${compTab}.csv`, [], compData.rows || []);
    } else if (activeSection === "bridge") {
      downloadCsvFile(`${clientName}-bridge-${bridgeTab}.csv`, [], bridgeData?.preview?.rows || []);
    } else if (activeSection === "logs") {
      const hdrs = ["timestamp_display", "function_name", "category", "status", "summary", "details"];
      const rows = (logData.rows || []).map((r) => hdrs.map((c) => r[c]));
      downloadCsvFile(`${clientName}-${logSource}-logs.csv`, hdrs, rows);
    }
  };

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 9999,
        background: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "calc(18px + env(safe-area-inset-top, 0px)) calc(18px + env(safe-area-inset-right, 0px)) calc(18px + env(safe-area-inset-bottom, 0px)) calc(18px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
      }}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          width: "min(1320px, 96vw)",
          height: "min(860px, 92vh, 100%)",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 20px 50px rgba(15, 23, 42, 0.25)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "12px 18px",
            borderBottom: "1px solid #e2e8f0",
            background: "#f8fafc",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
              Supabase database &amp; bridge inspector — {clientName}
            </h3>
            <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
              Browse all Supabase tables, live comparison views, Sheet Bridge layout diagnostics, and execution logs.
            </p>
          </div>
          <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
            <button
              type="button"
              onClick={handleExportCsv}
              style={{
                padding: "6px 12px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#0f172a",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Export CSV
            </button>
            <button
              type="button"
              onClick={onClose}
              style={{
                padding: "6px 12px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#0f172a",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Close
            </button>
          </div>
        </div>

        <div
          role="tablist"
          style={{
            display: "flex",
            gap: "6px",
            padding: "10px 18px",
            borderBottom: "1px solid #e2e8f0",
            background: "#ffffff",
            flexWrap: "wrap",
          }}
        >
          {sectionTabs.map((t) => {
            const active = activeSection === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveSection(t.id)}
                style={{
                  padding: "6px 12px",
                  borderRadius: "6px",
                  border: active ? "1px solid #2563eb" : "1px solid #cbd5e1",
                  background: active ? "#eff6ff" : "#ffffff",
                  color: active ? "#1e40af" : "#334155",
                  fontSize: "12.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {t.label}
              </button>
            );
          })}
        </div>

        <div style={{ padding: "12px 18px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }}>
          {activeSection === "relational" && (
            <>
              <select
                aria-label="Select Supabase table"
                value={domainTable}
                onChange={(e) => {
                  setDomainTable(e.target.value);
                  setDomainOffset(0);
                  setSelectedRowIdx(null);
                }}
                style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", background: "#ffffff", maxWidth: "320px" }}
              >
                {groupedCatalog.map(([groupName, items]) => (
                  <optgroup key={groupName} label={groupName}>
                    {items.map((item) => (
                      <option key={item.table} value={item.table}>
                        {item.label} ({item.table})
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
              <span
                style={{
                  padding: "3px 8px",
                  borderRadius: "999px",
                  fontSize: "11px",
                  fontWeight: 600,
                  background: "#eff6ff",
                  color: "#1e40af",
                  border: "1px solid #bfdbfe",
                }}
              >
                {`${domainData.catalog.length || 57} tables`}
              </span>
              {activeTableScope === "global" ? (
                <span
                  style={{
                    padding: "3px 8px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: "#f1f5f9",
                    color: "#475569",
                    border: "1px solid #cbd5e1",
                  }}
                >
                  Global table
                </span>
              ) : (
                <select
                  aria-label="Table row scope"
                  value={domainScope}
                  onChange={(e) => {
                    setDomainScope(e.target.value);
                    setDomainOffset(0);
                    setSelectedRowIdx(null);
                  }}
                  style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", background: "#ffffff" }}
                >
                  <option value="client">{`Selected client (${clientName})`}</option>
                  <option value="all">All rows</option>
                </select>
              )}
              <input
                type="text"
                value={domainSearch}
                placeholder="Filter rows..."
                onChange={(e) => {
                  setDomainSearch(e.target.value);
                  setDomainOffset(0);
                  setSelectedRowIdx(null);
                }}
                style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", width: "220px" }}
              />
              <button
                type="button"
                onClick={() => fetchRelationalDomain(domainTable, domainSearch, domainOffset, domainScope)}
                style={{ padding: "6px 12px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", fontSize: "12px", fontWeight: 600, cursor: "pointer" }}
              >
                Refresh
              </button>
              <span style={{ fontSize: "12px", color: "#64748b", marginLeft: "auto" }}>
                Total records: {domainData.totalCount}
              </span>
            </>
          )}

          {activeSection === "comparisons" && (
            <>
              <select
                value={compTab}
                onChange={(e) => setCompTab(e.target.value)}
                style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", background: "#ffffff" }}
              >
                {MASTER_COMP_TABS.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => fetchMasterComparison(compTab, true)}
                style={{ padding: "6px 12px", borderRadius: "6px", border: "1px solid #93c5fd", background: "#eff6ff", color: "#1e40af", fontSize: "12px", fontWeight: 600, cursor: "pointer" }}
              >
                Recalculate view
              </button>
              <span style={{ fontSize: "12px", color: "#64748b", marginLeft: "auto" }}>
                Mode: {compData.evaluationMode || "relational"} · Rows: {compData.totalRows} · Columns: {compData.totalCols}
              </span>
            </>
          )}

          {activeSection === "bridge" && (
            <>
              <select
                value={bridgeTab}
                onChange={(e) => {
                  setBridgeTab(e.target.value);
                  setBridgeOffset(0);
                }}
                style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", background: "#ffffff" }}
              >
                {BRIDGE_TABS.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => fetchBridgeDiagnostics(bridgeTab, bridgeOffset)}
                style={{ padding: "6px 12px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", fontSize: "12px", fontWeight: 600, cursor: "pointer" }}
              >
                Run dry-run projection
              </button>
              {bridgeData && (
                <span style={{ fontSize: "12px", color: "#475569", marginLeft: "auto" }}>
                  Bridge mode: <strong>{bridgeData.sheetBridgeMode || "off"}</strong> · Notes: {bridgeData.preview?.noteCount ?? 0}
                </span>
              )}
            </>
          )}

          {activeSection === "logs" && (
            <>
              <select
                value={logSource}
                onChange={(e) => {
                  setLogSource(e.target.value);
                  setLogOffset(0);
                }}
                style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", background: "#ffffff" }}
              >
                <option value="execution">Execution logs (pulse_execution_logs)</option>
                <option value="automation">Automation logs (pulse_automation_logs)</option>
              </select>
              <input
                type="text"
                value={logSearch}
                placeholder="Search logs..."
                onChange={(e) => {
                  setLogSearch(e.target.value);
                  setLogOffset(0);
                }}
                style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", width: "220px" }}
              />
              <button
                type="button"
                onClick={() => fetchLogs(logSource, logSearch, logOffset)}
                style={{ padding: "6px 12px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", fontSize: "12px", fontWeight: 600, cursor: "pointer" }}
              >
                Refresh
              </button>
              <span style={{ fontSize: "12px", color: "#64748b", marginLeft: "auto" }}>
                Total entries: {logData.totalCount}
              </span>
            </>
          )}
        </div>

        <div style={{ flex: 1, overflow: "auto", padding: "14px 18px" }}>
          {loading && (
            <div style={{ display: "flex", alignItems: "center", gap: "8px", padding: "16px", color: "#475569", fontSize: "13px" }}>
              <Spinner size={15} color="#2563eb" style={{ marginRight: 0 }} />
              <span>Loading direct relational data...</span>
            </div>
          )}

          {!loading && error && (
            <div style={{ padding: "12px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: "12.5px" }}>
              {error}
            </div>
          )}

          {!loading && !error && activeSection === "relational" && (
            <>
              <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
                  <thead>
                    <tr style={{ background: "#f1f5f9", textAlign: "left" }}>
                      {domainData.columns.map((c) => (
                        <th key={c} style={{ padding: "7px 9px", borderBottom: "1px solid #cbd5e1", whiteSpace: "nowrap", color: "#334155" }}>
                          {c}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {domainData.rows.length === 0 ? (
                      <tr>
                        <td colSpan={Math.max(1, domainData.columns.length)} style={{ padding: "16px", textAlign: "center", color: "#64748b" }}>
                          {activeTableScope === "global" || domainScope === "all"
                            ? `No matching records found in ${domainTable}.`
                            : `No matching records found for ${clientName}.`}
                        </td>
                      </tr>
                    ) : (
                      domainData.rows.map((row, idx) => {
                        const isSelected = selectedRowIdx === idx;
                        return (
                          <tr
                            key={row.id || row.key || row.client_id || idx}
                            onClick={() => {
                              setSelectedRowIdx((prev) => (prev === idx ? null : idx));
                              setCopiedRowJson(false);
                            }}
                            style={{
                              borderBottom: "1px solid #f1f5f9",
                              background: isSelected ? "#eff6ff" : "#ffffff",
                              cursor: "pointer",
                            }}
                          >
                            {domainData.columns.map((c) => (
                              <td key={c} style={{ padding: "6px 9px", maxWidth: "260px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "#0f172a" }}>
                                {formatCellPreview(row[c])}
                              </td>
                            ))}
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
              {selectedRowObj && (
                <div
                  style={{
                    marginTop: "12px",
                    border: "1px solid #93c5fd",
                    borderRadius: "8px",
                    background: "#f8fafc",
                    padding: "12px 14px",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", marginBottom: "10px", flexWrap: "wrap" }}>
                    <strong style={{ fontSize: "12.5px", color: "#0f172a" }}>
                      Selected row details ({domainTable})
                    </strong>
                    <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                      <button
                        type="button"
                        onClick={() => {
                          if (typeof navigator !== "undefined" && navigator.clipboard) {
                            navigator.clipboard.writeText(JSON.stringify(selectedRowObj, null, 2));
                            setCopiedRowJson(true);
                            setTimeout(() => setCopiedRowJson(false), 2000);
                          }
                        }}
                        style={{ padding: "4px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", fontSize: "11.5px", fontWeight: 600, cursor: "pointer" }}
                      >
                        {copiedRowJson ? "Copied JSON" : "Copy JSON"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedRowIdx(null)}
                        style={{ padding: "4px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", fontSize: "11.5px", fontWeight: 600, cursor: "pointer" }}
                      >
                        Close
                      </button>
                    </div>
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "minmax(180px, 240px) 1fr", gap: "6px 12px", fontSize: "11.5px", maxHeight: "260px", overflowY: "auto" }}>
                    {domainData.columns.map((c) => {
                      const formatted = formatRowDetailValue(selectedRowObj[c]);
                      const isMultiline = formatted.includes("\n") || formatted.length > 100;
                      return (
                        <React.Fragment key={c}>
                          <div style={{ fontFamily: "monospace", fontWeight: 600, color: "#475569", paddingTop: "2px" }}>
                            {c}
                          </div>
                          <div style={{ color: "#0f172a", wordBreak: "break-word" }}>
                            {isMultiline ? (
                              <pre style={{ margin: 0, padding: "6px 8px", background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "5px", fontSize: "11px", whiteSpace: "pre-wrap", maxHeight: "140px", overflowY: "auto" }}>
                                {formatted}
                              </pre>
                            ) : (
                              <span style={{ fontFamily: typeof selectedRowObj[c] === "string" ? "inherit" : "monospace" }}>
                                {formatted}
                              </span>
                            )}
                          </div>
                        </React.Fragment>
                      );
                    })}
                  </div>
                </div>
              )}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "10px", fontSize: "12px", color: "#475569" }}>
                <span>
                  Showing {domainData.rows.length === 0 ? 0 : domainOffset + 1} to {domainOffset + domainData.rows.length} of {domainData.totalCount}
                </span>
                <div style={{ display: "flex", gap: "8px" }}>
                  <button
                    type="button"
                    disabled={domainOffset <= 0}
                    onClick={() => setDomainOffset((o) => Math.max(0, o - 50))}
                    style={{ padding: "5px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: domainOffset <= 0 ? "not-allowed" : "pointer" }}
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={domainOffset + 50 >= domainData.totalCount}
                    onClick={() => setDomainOffset((o) => o + 50)}
                    style={{ padding: "5px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: domainOffset + 50 >= domainData.totalCount ? "not-allowed" : "pointer" }}
                  >
                    Next
                  </button>
                </div>
              </div>
            </>
          )}

          {!loading && !error && activeSection === "comparisons" && (
            <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
                <tbody>
                  {compData.rows.length === 0 ? (
                    <tr>
                      <td style={{ padding: "16px", textAlign: "center", color: "#64748b" }}>
                        No rows returned for {compTab}.
                      </td>
                    </tr>
                  ) : (
                    compData.rows.map((row, rIdx) => (
                      <tr key={rIdx} style={{ background: rIdx === 0 ? "#f1f5f9" : "#ffffff", borderBottom: "1px solid #f1f5f9", fontWeight: rIdx === 0 ? 600 : 400 }}>
                        <td style={{ padding: "5px 8px", color: "#64748b", background: "#f8fafc", borderRight: "1px solid #e2e8f0", width: "44px" }}>
                          {rIdx + 1}
                        </td>
                        {(row || []).map((cell, cIdx) => (
                          <td key={cIdx} style={{ padding: "5px 8px", whiteSpace: "nowrap", maxWidth: "240px", overflow: "hidden", textOverflow: "ellipsis", borderRight: "1px solid #f8fafc" }}>
                            {formatCellPreview(cell)}
                          </td>
                        ))}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}

          {!loading && !error && activeSection === "bridge" && bridgeData && (
            <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
              <div style={{ padding: "10px 12px", borderRadius: "6px", border: "1px solid #e2e8f0", background: "#f8fafc", fontSize: "12px", color: "#334155", display: "flex", gap: "16px", flexWrap: "wrap" }}>
                <span>Projection source: <strong>{bridgeData.preview?.codecSource}</strong></span>
                <span>Projected size: <strong>{bridgeData.preview?.totalRows || 0} rows × {bridgeData.preview?.totalCols || 0} cols</strong></span>
                <span>Layout pins: <strong>{bridgeData.layoutMap?.totalCount || 0}</strong></span>
                <span>Pending repack: <strong>{bridgeData.layoutMap?.repackPendingCount || 0}</strong></span>
                <span>Baseline updated: <strong>{bridgeData.baseline?.updated_at || "None"}</strong></span>
              </div>

              <div>
                <h4 style={{ margin: "0 0 6px", fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
                  Projected bridge grid preview ({bridgeTab})
                </h4>
                <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "6px", maxHeight: "300px" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px" }}>
                    <tbody>
                      {(bridgeData.preview?.rows || []).map((row, rIdx) => (
                        <tr key={rIdx} style={{ background: rIdx === 0 ? "#f1f5f9" : "#ffffff", borderBottom: "1px solid #f1f5f9", fontWeight: rIdx === 0 ? 600 : 400 }}>
                          <td style={{ padding: "4px 7px", color: "#64748b", background: "#f8fafc", borderRight: "1px solid #e2e8f0" }}>
                            {rIdx + 1}
                          </td>
                          {(row || []).map((cell, cIdx) => (
                            <td key={cIdx} style={{ padding: "4px 7px", whiteSpace: "nowrap", maxWidth: "220px", overflow: "hidden", textOverflow: "ellipsis" }}>
                              {formatCellPreview(cell)}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div>
                <h4 style={{ margin: "0 0 6px", fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
                  Layout coordinate pins (pulse_sheet_bridge_layout_map)
                </h4>
                <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
                    <thead>
                      <tr style={{ background: "#f1f5f9", textAlign: "left" }}>
                        <th style={{ padding: "6px 8px" }}>Entity type</th>
                        <th style={{ padding: "6px 8px" }}>Entity ID</th>
                        <th style={{ padding: "6px 8px" }}>Row</th>
                        <th style={{ padding: "6px 8px" }}>Child rows</th>
                        <th style={{ padding: "6px 8px" }}>Offset</th>
                        <th style={{ padding: "6px 8px" }}>Slot</th>
                        <th style={{ padding: "6px 8px" }}>Needs repack</th>
                        <th style={{ padding: "6px 8px" }}>Last human edit</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(bridgeData.layoutMap?.rows || []).length === 0 ? (
                        <tr>
                          <td colSpan={8} style={{ padding: "14px", textAlign: "center", color: "#64748b" }}>
                            No bridge layout pins stored for {bridgeTab}.
                          </td>
                        </tr>
                      ) : (
                        bridgeData.layoutMap.rows.map((pin) => (
                          <tr key={pin.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                            <td style={{ padding: "5px 8px" }}>{pin.entity_type}</td>
                            <td style={{ padding: "5px 8px", fontFamily: "monospace", fontSize: "11px" }}>{pin.entity_id}</td>
                            <td style={{ padding: "5px 8px" }}>{pin.sheet_row_num}</td>
                            <td style={{ padding: "5px 8px" }}>{pin.child_row_count}</td>
                            <td style={{ padding: "5px 8px" }}>{pin.row_offset}</td>
                            <td style={{ padding: "5px 8px" }}>{pin.slot_index ?? ""}</td>
                            <td style={{ padding: "5px 8px" }}>{pin.needs_repack ? "Yes" : "No"}</td>
                            <td style={{ padding: "5px 8px" }}>{pin.last_human_edit_at || ""}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {!loading && !error && activeSection === "logs" && (
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {logData.rows.length === 0 ? (
                <div style={{ padding: "16px", textAlign: "center", color: "#64748b", fontSize: "12.5px" }}>
                  No matching log records found.
                </div>
              ) : (
                logData.rows.map((row) => {
                  const isExp = expandedLogId === row.id;
                  const bodyText = row.transcript || row.details || "";
                  return (
                    <div key={row.id} style={{ border: "1px solid #e2e8f0", borderRadius: "6px", padding: "9px 12px", background: "#ffffff" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                        <div style={{ fontSize: "12.5px", color: "#0f172a" }}>
                          <strong>{row.function_name || row.category || "Log"}</strong>{" "}
                          <span style={{ color: "#64748b" }}>· {row.timestamp_display || row.executed_at || row.logged_at}</span>{" "}
                          {row.status && <span style={{ color: "#1e40af", fontWeight: 600 }}>· {row.status}</span>}
                        </div>
                        {bodyText && (
                          <button
                            type="button"
                            onClick={() => setExpandedLogId(isExp ? null : row.id)}
                            style={{ padding: "3px 8px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#f8fafc", fontSize: "11px", cursor: "pointer" }}
                          >
                            {isExp ? "Hide details" : "Show details"}
                          </button>
                        )}
                      </div>
                      {row.summary && (
                        <div style={{ marginTop: "4px", fontSize: "12px", color: "#334155" }}>{row.summary}</div>
                      )}
                      {isExp && bodyText && (
                        <pre style={{ marginTop: "8px", padding: "8px", borderRadius: "4px", background: "#f8fafc", border: "1px solid #e2e8f0", fontSize: "11px", whiteSpace: "pre-wrap", maxHeight: "240px", overflow: "auto" }}>
                          {bodyText}
                        </pre>
                      )}
                    </div>
                  );
                })
              )}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "10px", fontSize: "12px", color: "#475569" }}>
                <span>
                  Showing {logData.rows.length === 0 ? 0 : logOffset + 1} to {logOffset + logData.rows.length} of {logData.totalCount}
                </span>
                <div style={{ display: "flex", gap: "8px" }}>
                  <button
                    type="button"
                    disabled={logOffset <= 0}
                    onClick={() => setLogOffset((o) => Math.max(0, o - 50))}
                    style={{ padding: "5px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: logOffset <= 0 ? "not-allowed" : "pointer" }}
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={logOffset + 50 >= logData.totalCount}
                    onClick={() => setLogOffset((o) => o + 50)}
                    style={{ padding: "5px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: logOffset + 50 >= logData.totalCount ? "not-allowed" : "pointer" }}
                  >
                    Next
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
