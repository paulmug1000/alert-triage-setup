import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import { useModalEscape } from "../hooks/useModalEscape";
import { toast, dismissToast } from "../utils/toastManager";
import {
  getCachedClientsRegistry,
  setCachedClientsRegistry,
  fetchAdminDirectory,
  invalidateUsersDirectoryBrowserCache,
} from "../utils/pmaControlPlaneCache";

const STATUS_OPTIONS = [
  { value: "live", label: "Live" },
  { value: "setup", label: "Setup" },
  { value: "paused", label: "Paused" },
  { value: "suspended", label: "Suspended" },
  { value: "archived", label: "Archived" },
];

const STATUS_DEFINITIONS = [
  {
    value: "live",
    label: "Live",
    bg: "#dcfce7",
    color: "#166534",
    border: "#bbf7d0",
    summary: "Fully active client across all systems.",
    details: "Visible in client switchers, included in scheduled background syncs, triage and alert emails, EoM workflows, and mass GAS script rollouts.",
    capabilities: ["Yes", "Yes", "Yes", "Yes", "Yes"],
  },
  {
    value: "setup",
    label: "Setup",
    bg: "#e0f2fe",
    color: "#0369a1",
    border: "#bae6fd",
    summary: "Client onboarding in progress.",
    details: "Visible in switchers (holding gate shown in Portal if setup mode is enabled), excluded from automated background syncs until moved to Live, while included in triage/EoM setup checks and mass GAS script rollouts.",
    capabilities: ["Yes", "No", "Yes", "Yes", "Yes"],
  },
  {
    value: "paused",
    label: "Paused",
    bg: "#fef3c7",
    color: "#92400e",
    border: "#fde68a",
    summary: "Temporary pause on automated background syncs only.",
    details: "Stops scheduled background accounting, CRM, and time syncs. Client remains visible in client switchers and included in triage checks, tab-error notifications, EoM tools, and mass GAS script rollouts.",
    capabilities: ["Yes", "No", "Yes", "Yes", "Yes"],
  },
  {
    value: "suspended",
    label: "Suspended",
    bg: "#f3e8ff",
    color: "#6b21a8",
    border: "#e9d5ff",
    summary: "Dormant client whose spreadsheets are still kept up to date.",
    details: "Hidden from Pulse and PMA client switchers and excluded from background syncs, triage, tab-error/daily emails, and EoM tools, while still receiving mass GAS script rollouts so spreadsheets remain ready if moved back to Live.",
    capabilities: ["No", "No", "No", "No", "Yes"],
  },
  {
    value: "archived",
    label: "Archived",
    bg: "#f1f5f9",
    color: "#475569",
    border: "#cbd5e1",
    summary: "Inactive historical client preserved for records.",
    details: "Hidden from Pulse and PMA client switchers and excluded from background syncs, triage, alert/tab-error emails, EoM tools, and mass GAS script rollouts. All Supabase and Google Drive data remains intact.",
    capabilities: ["No", "No", "No", "No", "No"],
  },
];

const STATUS_TOOLTIP_TEXT =
  "Live: active everywhere | Setup: onboarding (no auto-sync) | Paused: stops auto-sync only | Suspended: hidden/excluded except GAS script rollouts | Archived: hidden/excluded everywhere (click for full details)";

const MODE_LABELS = {
  supabase: { label: "Supabase", bg: "#dcfce7", color: "#166534", border: "#bbf7d0" },
  sheet: { label: "Sheet", bg: "#f1f5f9", color: "#334155", border: "#cbd5e1" },
  shadow: { label: "Shadow", bg: "#fef3c7", color: "#92400e", border: "#fde68a" },
};

const TEMPLATE_FIELDS = [
  { key: "clientTemplateId", label: "Client template sheet ID" },
  { key: "masterTemplateId", label: "Master template sheet ID" },
  { key: "reconTemplateId", label: "Recon template sheet ID" },
  { key: "clientTemplateScriptId", label: "Client template script ID" },
  { key: "masterTemplateScriptId", label: "Master template script ID" },
  { key: "reconTemplateScriptId", label: "Recon template script ID" },
];

const EMPTY_TEMPLATES = {
  clientTemplateId: "",
  masterTemplateId: "",
  reconTemplateId: "",
  clientTemplateScriptId: "",
  masterTemplateScriptId: "",
  reconTemplateScriptId: "",
};

const COLUMNS = [
  { key: "client_name", label: "Client name", type: "text", width: 170, stickyLeft: 0, placeholder: "Required client name" },
  { key: "status", label: "Status", type: "select", options: STATUS_OPTIONS, width: 108 },
  { key: "client_sheet_url", label: "Client sheet URL", type: "url", width: 150, placeholder: "https://docs.google.com/..." },
  { key: "drive_folder_id", label: "Drive folder ID", type: "folder", width: 135, placeholder: "Folder ID or URL" },
  { key: "reports_folder_id", label: "Reports folder ID", type: "folder", width: 135, placeholder: "Folder ID or URL" },
  { key: "client_script_id", label: "Client script ID", type: "mono", width: 135, placeholder: "Apps Script ID" },
];

function getRowKey(row) {
  return row.id || row.normalized_key || row.client_name;
}

function normalizeEditableRow(raw = {}) {
  return {
    id: raw.id || null,
    normalized_key: raw.normalized_key || "",
    client_name: raw.client_name || "",
    status: raw.status || "live",
    client_sheet_id: raw.client_sheet_id || "",
    master_sheet_id: raw.master_sheet_id || "",
    recon_sheet_id: raw.recon_sheet_id || "",
    version_in_use: raw.version_in_use || "",
    client_sheet_url: raw.client_sheet_url || "",
    drive_folder_id: raw.drive_folder_id || "",
    reports_folder_id: raw.reports_folder_id || "",
    client_script_id: raw.client_script_id || "",
  };
}

function rowsEqual(a, b) {
  if (!a || !b) return false;
  for (const col of COLUMNS) {
    if (col.type === "readonly_mode") continue;
    if (String(a[col.key] ?? "") !== String(b[col.key] ?? "")) {
      return false;
    }
  }
  return true;
}

function buildExternalUrl(val, colType) {
  const clean = String(val || "").trim();
  if (!clean) return "";
  if (/^https?:\/\//i.test(clean)) return clean;
  if (colType === "folder") return `https://drive.google.com/drive/folders/${clean}`;
  return "";
}

const inputBaseStyle = {
  width: "100%",
  padding: "5px 7px",
  borderRadius: "5px",
  border: "1px solid #cbd5e1",
  fontSize: "12px",
  color: "#0f172a",
  background: "#ffffff",
  boxSizing: "border-box",
};

const btnSecondaryStyle = {
  padding: "6px 11px",
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#334155",
  fontSize: "12px",
  fontWeight: "600",
  cursor: "pointer",
  display: "inline-flex",
  alignItems: "center",
  gap: "6px",
};

function buildNormalizedRegistryState(clients = []) {
  const normalized = (Array.isArray(clients) ? clients : []).map((c) => normalizeEditableRow(c));
  const orig = {};
  normalized.forEach((r) => {
    orig[getRowKey(r)] = { ...r };
  });
  return { normalized, orig };
}

export default function ClientRegistryCard({
  automationCommanderSheetId = undefined,
  currentUserEmail = "",
  onClientsChanged = undefined,
}) {
  const initialCacheRef = useRef(undefined);
  if (initialCacheRef.current === undefined) {
    initialCacheRef.current = getCachedClientsRegistry(currentUserEmail);
  }
  const initialRegistry = initialCacheRef.current?.data || null;
  const initialBuilt = initialRegistry
    ? buildNormalizedRegistryState(initialRegistry.clients)
    : { normalized: [], orig: {} };

  const [rows, setRows] = useState(initialBuilt.normalized);
  const [originalMap, setOriginalMap] = useState(initialBuilt.orig);
  const originalMapRef = useRef(initialBuilt.orig);
  const [templates, setTemplates] = useState(() =>
    initialRegistry?.templates ? { ...EMPTY_TEMPLATES, ...initialRegistry.templates } : EMPTY_TEMPLATES
  );
  const [showTemplates, setShowTemplates] = useState(false);
  const [savingTemplates, setSavingTemplates] = useState(false);

  const [loading, setLoading] = useState(() => !initialRegistry);
  const [refreshing, setRefreshing] = useState(false);
  const [savingBatch, setSavingBatch] = useState(false);
  const [showStatusModal, setShowStatusModal] = useState(false);
  const [renamingRow, setRenamingRow] = useState(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renaming, setRenaming] = useState(false);

  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [showNonLive, setShowNonLive] = useState(false);
  const [error, setError] = useState("");
  const setNotice = useCallback((msg) => {
    if (!msg) {
      dismissToast("client-registry");
      return;
    }
    toast.success(msg, { id: "client-registry" });
  }, []);

  useModalEscape(Boolean(showStatusModal), () => setShowStatusModal(false));
  useModalEscape(
    Boolean(renamingRow),
    () => setRenamingRow(null),
    {
      isSaving: Boolean(renaming),
      hasUnsavedChanges: renameDraft.trim() !== String(renamingRow?.client_name || "").trim(),
    }
  );

  const renderStatusHelpButton = () => (
    <button
      type="button"
      onClick={() => setShowStatusModal(true)}
      title={STATUS_TOOLTIP_TEXT}
      aria-label="View status definitions"
      style={{
        width: "16px",
        height: "16px",
        padding: 0,
        borderRadius: "999px",
        border: "1px solid #94a3b8",
        background: "#ffffff",
        color: "#475569",
        fontSize: "10.5px",
        fontWeight: "700",
        lineHeight: "14px",
        cursor: "pointer",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      ?
    </button>
  );

  const applyRegistryData = useCallback((clients = [], nextTemplates = null, { preserveDirty = false } = {}) => {
    const { normalized, orig } = buildNormalizedRegistryState(clients);
    const prevOrig = originalMapRef.current || {};
    if (preserveDirty) {
      setRows((prevRows) => {
        const prevByKey = new Map(prevRows.map((r) => [getRowKey(r), r]));
        return normalized.map((serverRow) => {
          const key = getRowKey(serverRow);
          const prevRow = prevByKey.get(key);
          const prevServer = prevOrig[key];
          if (prevRow && prevServer && !rowsEqual(prevRow, prevServer)) {
            return prevRow;
          }
          return serverRow;
        });
      });
    } else {
      setRows(normalized);
    }
    originalMapRef.current = orig;
    setOriginalMap(orig);
    if (nextTemplates) {
      setTemplates({ ...EMPTY_TEMPLATES, ...nextTemplates });
    }
  }, []);

  const registryReqSeqRef = useRef(0);

  const loadRegistry = useCallback(async ({ bypassCache = false, silent = false, useCombinedDirectory = false } = {}) => {
    const reqSeq = ++registryReqSeqRef.current;
    if (silent) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError("");
    try {
      let data;
      if (useCombinedDirectory && !bypassCache) {
        data = await fetchAdminDirectory({
          userEmail: currentUserEmail,
          bypassCache: false,
        });
      } else {
        const res = await fetch("/api/pma/control-plane", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "list_clients_registry",
            automationCommanderSheetId,
            bypassCache: Boolean(bypassCache),
          }),
        });
        data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.error || "Failed to load clients registry.");
        }
        setCachedClientsRegistry(currentUserEmail, {
          clients: data.clients || [],
          templates: data.templates || null,
        });
      }
      if (reqSeq !== registryReqSeqRef.current) return;
      applyRegistryData(data.clients || [], data.templates || null, { preserveDirty: silent });
    } catch (err) {
      if (reqSeq !== registryReqSeqRef.current) return;
      setError(err.message);
    } finally {
      if (reqSeq === registryReqSeqRef.current) {
        if (silent) {
          setRefreshing(false);
        } else {
          setLoading(false);
        }
      }
    }
  }, [automationCommanderSheetId, currentUserEmail, applyRegistryData]);

  useEffect(() => {
    const cached = getCachedClientsRegistry(currentUserEmail);
    if (!cached) {
      loadRegistry({ bypassCache: false, silent: false, useCombinedDirectory: true });
      return;
    }
    if (rows.length === 0 && cached.data.clients.length > 0) {
      applyRegistryData(cached.data.clients, cached.data.templates, { preserveDirty: false });
      setLoading(false);
    }
    if (!cached.isFresh) {
      loadRegistry({ bypassCache: false, silent: true, useCombinedDirectory: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [automationCommanderSheetId, currentUserEmail]);

  const handleConfirmRename = async () => {
    if (!renamingRow || renaming) return;
    const trimmed = renameDraft.trim();
    if (!trimmed || trimmed === String(renamingRow.client_name || "").trim()) return;
    setRenaming(true);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/pma/control-plane", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "rename_client",
          clientId: renamingRow.id,
          oldClientName: renamingRow.client_name,
          newClientName: trimmed,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to rename client.");
      }
      const prevName = renamingRow.client_name;
      setRenamingRow(null);
      invalidateUsersDirectoryBrowserCache({ notify: true });
      await loadRegistry({ bypassCache: true, silent: true });
      setNotice(`Renamed client "${prevName}" to "${trimmed}".`);
      onClientsChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setRenaming(false);
    }
  };

  const dirtyRows = useMemo(() => {
    return rows.filter(r => !rowsEqual(r, originalMap[getRowKey(r)]));
  }, [rows, originalMap]);

  const dirtyKeySet = useMemo(() => new Set(dirtyRows.map(getRowKey)), [dirtyRows]);

  const liveCount = useMemo(
    () => rows.filter(r => r.status === "live").length,
    [rows]
  );

  const filteredRows = useMemo(() => {
    const parsedSearch = compileSearchQuery(searchQuery);
    return rows.filter(r => {
      if (statusFilter !== "all" && r.status !== statusFilter) {
        return false;
      }
      if (parsedSearch.isEmpty) return true;
      return matchesCompiledSearchQuery([r.client_name, r.client_script_id], parsedSearch);
    });
  }, [rows, searchQuery, statusFilter]);

  // Group by saved status so editing a row's status dropdown inline does not yank it away before saving
  const { liveRows, nonLiveRows, nonLiveStatusCounts, dirtyNonLiveCount } = useMemo(() => {
    const live = [];
    const nonLive = [];
    const counts = { setup: 0, paused: 0, suspended: 0, archived: 0 };
    let dirtyNonLive = 0;

    for (const row of filteredRows) {
      const key = getRowKey(row);
      const savedStatus = String(originalMap[key]?.status || row.status || "live").trim().toLowerCase();
      if (savedStatus === "live") {
        live.push(row);
      } else {
        nonLive.push(row);
        if (Object.prototype.hasOwnProperty.call(counts, savedStatus)) {
          counts[savedStatus] += 1;
        }
        if (dirtyKeySet.has(key)) {
          dirtyNonLive += 1;
        }
      }
    }

    return {
      liveRows: live,
      nonLiveRows: nonLive,
      nonLiveStatusCounts: counts,
      dirtyNonLiveCount: dirtyNonLive,
    };
  }, [filteredRows, originalMap, dirtyKeySet]);

  const isNonLiveStatusFilter = statusFilter !== "all" && statusFilter !== "live";
  const hasSearchQuery = searchQuery.trim().length > 0;
  const isNonLiveExpanded =
    isNonLiveStatusFilter ||
    showNonLive ||
    (hasSearchQuery && liveRows.length === 0 && nonLiveRows.length > 0);

  const handleFieldChange = (rowKey, field, value) => {
    setRows(prev =>
      prev.map(r => (getRowKey(r) === rowKey ? { ...r, [field]: value } : r))
    );
  };

  const handleSaveAll = async () => {
    if (dirtyRows.length === 0) return;
    const missingName = dirtyRows.find(r => !String(r.client_name || "").trim());
    if (missingName) {
      setError("Every modified row must have a client name before saving.");
      return;
    }
    setSavingBatch(true);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/pma/control-plane", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_client_registry_batch",
          automationCommanderSheetId,
          rows: dirtyRows,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to save batch changes.");
      }
      invalidateUsersDirectoryBrowserCache({ notify: true });
      await loadRegistry({ bypassCache: true, silent: true });
      setNotice(`Saved ${dirtyRows.length} client record${dirtyRows.length === 1 ? "" : "s"}.`);
      onClientsChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setSavingBatch(false);
    }
  };

  const handleSaveTemplates = async (e) => {
    e.preventDefault();
    setSavingTemplates(true);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/pma/control-plane", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_provisioning_templates",
          automationCommanderSheetId,
          templates,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to save provisioning templates.");
      }
      if (data.templates) {
        const mergedTemplates = { ...EMPTY_TEMPLATES, ...data.templates };
        setTemplates(mergedTemplates);
        setCachedClientsRegistry(currentUserEmail, {
          clients: Object.values(originalMapRef.current || {}),
          templates: mergedTemplates,
        });
      }
      setNotice("Provisioning template IDs saved.");
    } catch (err) {
      setError(err.message);
    } finally {
      setSavingTemplates(false);
    }
  };

  const renderCellInput = (row, col) => {
    const rowKey = getRowKey(row);
    const val = row[col.key] ?? "";

    if (col.type === "readonly_mode") {
      const styleMeta = MODE_LABELS[String(val).toLowerCase()] || {
        label: val || "Sheet",
        bg: "#f1f5f9",
        color: "#334155",
        border: "#cbd5e1",
      };
      return (
        <span
          title="Managed via the DB screen"
          style={{
            display: "inline-block",
            fontSize: "11px",
            fontWeight: "600",
            padding: "3px 8px",
            borderRadius: "999px",
            background: styleMeta.bg,
            color: styleMeta.color,
            border: `1px solid ${styleMeta.border}`,
            cursor: "default",
          }}
        >
          {styleMeta.label}
        </span>
      );
    }

    if (col.type === "select") {
      return (
        <select
          value={val}
          onChange={(e) => handleFieldChange(rowKey, col.key, e.target.value)}
          style={{ ...inputBaseStyle, padding: "5px 6px" }}
        >
          {col.options.map(opt => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      );
    }

    const externalUrl = (col.type === "url" || col.type === "folder") ? buildExternalUrl(val, col.type) : "";

    const isExistingClientName =
      col.key === "client_name" && Boolean(row?.id && !String(row.id).startsWith("__new_"));

    return (
      <div style={{ display: "flex", alignItems: "center", gap: "4px", maxWidth: col.width }}>
        <input
          type="text"
          value={val}
          readOnly={isExistingClientName}
          title={
            isExistingClientName
              ? "Use the Rename button to safely rename this client across all records and credentials"
              : (val || undefined)
          }
          placeholder={col.placeholder || ""}
          onChange={(e) => {
            if (isExistingClientName) return;
            handleFieldChange(rowKey, col.key, e.target.value);
          }}
          style={{
            ...inputBaseStyle,
            minWidth: 0,
            flex: 1,
            backgroundColor: isExistingClientName ? "#f8fafc" : inputBaseStyle.backgroundColor || "#ffffff",
            color: isExistingClientName ? "#475569" : undefined,
            cursor: isExistingClientName ? "not-allowed" : undefined,
            fontFamily: col.type === "mono" ? "ui-monospace, SFMono-Regular, Menlo, monospace" : "inherit",
            fontWeight: col.key === "client_name" ? "600" : "400",
          }}
        />
        {isExistingClientName && (
          <button
            type="button"
            onClick={() => {
              setError("");
              setNotice("");
              setRenamingRow(row);
              setRenameDraft(String(row.client_name || "").trim());
            }}
            title="Rename client across all tables, credentials, and views"
            style={{
              height: "28px",
              padding: "0 8px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#334155",
              fontSize: "11px",
              fontWeight: 600,
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            Rename
          </button>
        )}
        {externalUrl && (
          <a
            href={externalUrl}
            target="_blank"
            rel="noopener noreferrer"
            style={{
              fontSize: "10.5px",
              fontWeight: "600",
              color: "#0047AB",
              textDecoration: "none",
              padding: "3px 4px",
              borderRadius: "4px",
              background: "#eff6ff",
              border: "1px solid #bfdbfe",
              flexShrink: 0,
            }}
            title={`Open ${col.label.toLowerCase()}`}
          >
            Open
          </a>
        )}
      </div>
    );
  };

  const renderClientsTable = (
    tableRows,
    emptyMessage,
    { maxHeight = "540px", attachedToHeader = false } = {}
  ) => (
    <div
      style={{
        border: "1px solid #e2e8f0",
        borderTop: attachedToHeader ? "none" : "1px solid #e2e8f0",
        borderRadius: attachedToHeader ? "0 0 8px 8px" : "8px",
        overflowX: "auto",
        overflowY: "auto",
        maxHeight,
        position: "relative",
      }}
    >
      <table style={{ width: "max-content", minWidth: "100%", borderCollapse: "separate", borderSpacing: 0, fontSize: "12px" }}>
        <thead>
          <tr>
            {COLUMNS.map(col => (
              <th
                key={col.key}
                style={{
                  position: "sticky",
                  top: 0,
                  left: col.stickyLeft !== undefined ? col.stickyLeft : undefined,
                  zIndex: col.stickyLeft !== undefined ? 4 : 2,
                  background: "#f8fafc",
                  color: "#334155",
                  fontWeight: "700",
                  fontSize: "11.5px",
                  textAlign: "left",
                  padding: "8px 8px",
                  borderBottom: "1px solid #cbd5e1",
                  borderRight: col.key === "client_name" ? "2px solid #cbd5e1" : "1px solid #e2e8f0",
                  minWidth: col.width,
                  width: col.width,
                  whiteSpace: "nowrap",
                }}
              >
                {col.key === "status" ? (
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                    <span>{col.label}</span>
                    {renderStatusHelpButton()}
                  </div>
                ) : (
                  col.label
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {tableRows.length === 0 ? (
            <tr>
              <td colSpan={COLUMNS.length} style={{ padding: "20px", textAlign: "center", color: "#64748b" }}>
                {emptyMessage}
              </td>
            </tr>
          ) : (
            tableRows.map(row => {
              const rowKey = getRowKey(row);
              const isDirty = dirtyKeySet.has(rowKey);
              const rowBg = isDirty ? "#fffbeb" : "#ffffff";

              return (
                <tr key={rowKey} style={{ background: rowBg }}>
                  {COLUMNS.map(col => (
                    <td
                      key={col.key}
                      style={{
                        position: col.stickyLeft !== undefined ? "sticky" : undefined,
                        left: col.stickyLeft !== undefined ? col.stickyLeft : undefined,
                        zIndex: col.stickyLeft !== undefined ? 1 : undefined,
                        background: rowBg,
                        padding: "6px 6px",
                        borderBottom: "1px solid #e2e8f0",
                        borderRight: col.key === "client_name" ? "2px solid #cbd5e1" : "1px solid #f1f5f9",
                        minWidth: col.width,
                        width: col.width,
                        verticalAlign: "middle",
                        textAlign: col.type === "readonly_mode" ? "center" : "left",
                      }}
                    >
                      {renderCellInput(row, col)}
                    </td>
                  ))}
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );

  return (
    <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "16px 20px", marginBottom: "20px" }}>
      {/* Header Row */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap", marginBottom: "12px" }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "4px" }}>
            <h3 style={{ margin: 0, fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>Clients</h3>
            <span style={{ fontSize: "11px", fontWeight: "600", padding: "2px 8px", borderRadius: "999px", background: "#f1f5f9", color: "#334155", border: "1px solid #e2e8f0" }}>
              {rows.length} total
            </span>
            <span style={{ fontSize: "11px", fontWeight: "600", padding: "2px 8px", borderRadius: "999px", background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" }}>
              {liveCount} live
            </span>
          </div>
          <p style={{ margin: 0, fontSize: "12px", color: "#64748b" }}>
            Manage client status, spreadsheet links, and Apps Script IDs stored in Supabase. Engine modes are managed via the DB screen, and new clients are onboarded via Setup.
          </p>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={() => setShowTemplates(v => !v)}
            style={{
              ...btnSecondaryStyle,
              background: showTemplates ? "#eff6ff" : "#ffffff",
              borderColor: showTemplates ? "#93c5fd" : "#cbd5e1",
              color: showTemplates ? "#1d4ed8" : "#334155",
            }}
          >
            Provisioning templates
          </button>
          {dirtyRows.length > 0 && (
            <button
              type="button"
              onClick={handleSaveAll}
              disabled={savingBatch}
              style={{
                ...btnSecondaryStyle,
                background: "#16a34a",
                borderColor: "#16a34a",
                color: "#ffffff",
                cursor: savingBatch ? "wait" : "pointer",
              }}
            >
              {savingBatch ? <Spinner size={12} color="#ffffff" /> : null}
              Save all changes ({dirtyRows.length})
            </button>
          )}
          <button
            type="button"
            onClick={() => loadRegistry({ bypassCache: true, silent: rows.length > 0 })}
            disabled={loading || refreshing}
            style={{ ...btnSecondaryStyle, cursor: (loading || refreshing) ? "wait" : "pointer" }}
          >
            {(loading || refreshing) ? <Spinner size={12} color="#334155" /> : null}
            Refresh
          </button>
        </div>
      </div>

      {/* Provisioning Templates Panel */}
      {showTemplates && (
        <form
          onSubmit={handleSaveTemplates}
          style={{
            background: "#f8fafc",
            border: "1px solid #e2e8f0",
            borderRadius: "8px",
            padding: "12px 14px",
            marginBottom: "14px",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px", flexWrap: "wrap", gap: "8px" }}>
            <div>
              <div style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>Provisioning template IDs</div>
              <div style={{ fontSize: "11.5px", color: "#64748b" }}>
                Template spreadsheet and Apps Script IDs used when onboarding new clients.
              </div>
            </div>
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="submit"
                disabled={savingTemplates}
                style={{
                  ...btnSecondaryStyle,
                  background: "#0047AB",
                  borderColor: "#0047AB",
                  color: "#ffffff",
                  cursor: savingTemplates ? "wait" : "pointer",
                }}
              >
                {savingTemplates ? <Spinner size={12} color="#ffffff" /> : null}
                Save templates
              </button>
            </div>
          </div>
          <div
            style={{
              marginBottom: "10px",
              padding: "8px 10px",
              borderRadius: "6px",
              fontSize: "11.5px",
              background: "#ecfdf5",
              border: "1px solid #a7f3d0",
              color: "#065f46",
            }}
          >
            New clients are provisioned directly in PostgreSQL using canonical skeletons. The Client template sheet ID below is only needed when creating an optional paired Client Google Sheet.
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "10px" }}>
            {TEMPLATE_FIELDS.map(tf => (
              <div key={tf.key}>
                <label style={{ display: "block", fontSize: "11.5px", fontWeight: "600", color: "#334155", marginBottom: "4px" }}>
                  {tf.label}
                </label>
                <input
                  type="text"
                  value={templates[tf.key] || ""}
                  onChange={(e) => setTemplates(prev => ({ ...prev, [tf.key]: e.target.value }))}
                  style={{ ...inputBaseStyle, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }}
                />
              </div>
            ))}
          </div>
        </form>
      )}

      {/* Search & Filter Bar */}
      <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", marginBottom: "12px" }}>
        <DeferredSearchInput
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Filter by client name or script ID..."
          showClearButton
          style={{ ...inputBaseStyle, maxWidth: "320px", padding: "6px 10px", fontSize: "12.5px" }}
        />
        <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            style={{ ...inputBaseStyle, width: "auto", padding: "6px 10px", fontSize: "12.5px" }}
          >
            <option value="all">All statuses</option>
            {STATUS_OPTIONS.map(s => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
          {renderStatusHelpButton()}
        </div>
        {error && (
          <span style={{ fontSize: "12px", fontWeight: "600", color: "#dc2626" }}>{error}</span>
        )}
      </div>

      {/* Inline Editable Table */}
      {loading && rows.length === 0 ? (
        <div style={{ padding: "20px", textAlign: "center", fontSize: "12.5px", color: "#64748b", display: "flex", alignItems: "center", justifyContent: "center", gap: "8px" }}>
          <Spinner size={14} color="#0047AB" /> Loading clients...
        </div>
      ) : (
        <>
          {!isNonLiveStatusFilter &&
            renderClientsTable(
              liveRows,
              hasSearchQuery ? "No matching live clients found." : "No live clients found."
            )}

          {(nonLiveRows.length > 0 || isNonLiveStatusFilter) && (
            <div style={{ marginTop: isNonLiveStatusFilter ? 0 : "14px" }}>
              <button
                type="button"
                aria-expanded={isNonLiveExpanded}
                disabled={isNonLiveStatusFilter}
                onClick={() => setShowNonLive(v => !v)}
                style={{
                  width: "100%",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  padding: "9px 12px",
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                  borderRadius: isNonLiveExpanded ? "8px 8px 0 0" : "8px",
                  color: "#334155",
                  fontSize: "12.5px",
                  fontWeight: "600",
                  cursor: isNonLiveStatusFilter ? "default" : "pointer",
                  textAlign: "left",
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "11px", color: "#64748b", width: "12px", display: "inline-block" }}>
                    {isNonLiveExpanded ? "▾" : "▸"}
                  </span>
                  <span style={{ color: "#0f172a", fontWeight: "700" }}>Non-live clients</span>
                  <span
                    style={{
                      fontSize: "11px",
                      fontWeight: "600",
                      padding: "1px 8px",
                      borderRadius: "999px",
                      background: "#e2e8f0",
                      color: "#334155",
                    }}
                  >
                    {nonLiveRows.length}
                  </span>
                  {STATUS_DEFINITIONS.filter(def => def.value !== "live" && (nonLiveStatusCounts[def.value] || 0) > 0).map(def => (
                    <span
                      key={def.value}
                      style={{
                        fontSize: "10.5px",
                        fontWeight: "600",
                        padding: "1px 7px",
                        borderRadius: "999px",
                        background: def.bg,
                        color: def.color,
                        border: `1px solid ${def.border}`,
                      }}
                    >
                      {nonLiveStatusCounts[def.value]} {def.value}
                    </span>
                  ))}
                  {dirtyNonLiveCount > 0 && (
                    <span
                      style={{
                        fontSize: "10.5px",
                        fontWeight: "700",
                        padding: "1px 7px",
                        borderRadius: "999px",
                        background: "#fef3c7",
                        color: "#92400e",
                        border: "1px solid #fde68a",
                      }}
                    >
                      {dirtyNonLiveCount} unsaved
                    </span>
                  )}
                </span>
                {!isNonLiveStatusFilter && (
                  <span style={{ fontSize: "11.5px", fontWeight: "600", color: "#475569" }}>
                    {isNonLiveExpanded ? "Hide" : "Show"}
                  </span>
                )}
              </button>
              {isNonLiveExpanded &&
                renderClientsTable(
                  nonLiveRows,
                  isNonLiveStatusFilter ? "No matching clients found." : "No matching non-live clients found.",
                  { maxHeight: "420px", attachedToHeader: true }
                )}
            </div>
          )}
        </>
      )}

      {showStatusModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="status-definitions-title"
          onClick={() => setShowStatusModal(false)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.45)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
            zIndex: 1050,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              border: "1px solid #e2e8f0",
              boxShadow: "0 12px 30px rgba(15, 23, 42, 0.18)",
              width: "100%",
              maxWidth: "740px",
              maxHeight: "min(88vh, 100%)",
              overflowY: "auto",
              padding: "18px 20px",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", marginBottom: "10px" }}>
              <div>
                <h4 id="status-definitions-title" style={{ margin: 0, fontSize: "15.5px", fontWeight: "700", color: "#0f172a" }}>
                  Status definitions
                </h4>
                <p style={{ margin: "3px 0 0", fontSize: "12px", color: "#64748b" }}>
                  How each client status affects switchers, automated jobs, reporting tools, and GAS rollouts.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowStatusModal(false)}
                style={btnSecondaryStyle}
              >
                Close
              </button>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: "10px", marginBottom: "14px" }}>
              {STATUS_DEFINITIONS.map(def => (
                <div
                  key={def.value}
                  style={{
                    border: "1px solid #e2e8f0",
                    borderRadius: "8px",
                    padding: "10px 12px",
                    background: "#f8fafc",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "4px", flexWrap: "wrap" }}>
                    <span
                      style={{
                        display: "inline-block",
                        fontSize: "11px",
                        fontWeight: "700",
                        padding: "2px 9px",
                        borderRadius: "999px",
                        background: def.bg,
                        color: def.color,
                        border: `1px solid ${def.border}`,
                      }}
                    >
                      {def.label}
                    </span>
                    <span style={{ fontSize: "12.5px", fontWeight: "600", color: "#0f172a" }}>
                      {def.summary}
                    </span>
                  </div>
                  <div style={{ fontSize: "12px", color: "#475569", lineHeight: "1.45" }}>
                    {def.details}
                  </div>
                </div>
              ))}
            </div>

            <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
                <thead>
                  <tr style={{ background: "#f1f5f9", color: "#334155" }}>
                    <th style={{ textAlign: "left", padding: "7px 8px", borderBottom: "1px solid #cbd5e1" }}>Status</th>
                    <th style={{ textAlign: "center", padding: "7px 8px", borderBottom: "1px solid #cbd5e1" }}>Client switchers</th>
                    <th style={{ textAlign: "center", padding: "7px 8px", borderBottom: "1px solid #cbd5e1" }}>Background syncs</th>
                    <th style={{ textAlign: "center", padding: "7px 8px", borderBottom: "1px solid #cbd5e1" }}>Triage and alerts</th>
                    <th style={{ textAlign: "center", padding: "7px 8px", borderBottom: "1px solid #cbd5e1" }}>End-of-month tools</th>
                    <th style={{ textAlign: "center", padding: "7px 8px", borderBottom: "1px solid #cbd5e1" }}>Mass GAS rollouts</th>
                  </tr>
                </thead>
                <tbody>
                  {STATUS_DEFINITIONS.map((def, idx) => (
                    <tr key={def.value} style={{ background: idx % 2 === 0 ? "#ffffff" : "#f8fafc" }}>
                      <td style={{ padding: "6px 8px", fontWeight: "600", color: "#0f172a", borderBottom: "1px solid #e2e8f0" }}>
                        {def.label}
                      </td>
                      {def.capabilities.map((cell, cIdx) => (
                        <td
                          key={cIdx}
                          style={{
                            padding: "6px 8px",
                            textAlign: "center",
                            fontWeight: "600",
                            color: cell === "Yes" ? "#166534" : "#64748b",
                            borderBottom: "1px solid #e2e8f0",
                          }}
                        >
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {renamingRow && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            backgroundColor: "rgba(15, 23, 42, 0.45)",
            zIndex: 9999,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
          }}
          onClick={() => !renaming && setRenamingRow(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: "100%",
              maxWidth: "460px",
              background: "#ffffff",
              borderRadius: "12px",
              border: "1px solid #e2e8f0",
              boxShadow: "0 20px 25px -5px rgba(15, 23, 42, 0.15)",
              padding: "20px",
            }}
          >
            <h3 style={{ margin: "0 0 8px 0", fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
              Rename client
            </h3>
            <p style={{ margin: "0 0 16px 0", fontSize: "13px", color: "#475569", lineHeight: 1.5 }}>
              Updates all tenant database records, KeyInfo headers, OAuth vault encryption keys, user assignments, and caches for{" "}
              <strong style={{ color: "#0f172a" }}>{renamingRow.client_name}</strong>.
            </p>
            <div style={{ marginBottom: "16px" }}>
              <label
                htmlFor="rename-client-input"
                style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#334155", marginBottom: "6px" }}
              >
                New client name
              </label>
              <input
                id="rename-client-input"
                type="text"
                value={renameDraft}
                disabled={renaming}
                onChange={(e) => setRenameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !renaming) {
                    e.preventDefault();
                    handleConfirmRename();
                  }
                }}
                style={{
                  width: "100%",
                  height: "36px",
                  padding: "0 10px",
                  borderRadius: "8px",
                  border: "1px solid #cbd5e1",
                  fontSize: "13px",
                  color: "#0f172a",
                  boxSizing: "border-box",
                }}
                autoFocus
              />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                type="button"
                disabled={renaming}
                onClick={() => setRenamingRow(null)}
                style={{
                  height: "34px",
                  padding: "0 14px",
                  borderRadius: "8px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: renaming ? "not-allowed" : "pointer",
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  renaming ||
                  !renameDraft.trim() ||
                  renameDraft.trim() === String(renamingRow.client_name || "").trim()
                }
                onClick={handleConfirmRename}
                style={{
                  height: "34px",
                  padding: "0 14px",
                  borderRadius: "8px",
                  border: "none",
                  background:
                    renaming ||
                    !renameDraft.trim() ||
                    renameDraft.trim() === String(renamingRow.client_name || "").trim()
                      ? "#94a3b8"
                      : "#2563eb",
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor:
                    renaming ||
                    !renameDraft.trim() ||
                    renameDraft.trim() === String(renamingRow.client_name || "").trim()
                      ? "not-allowed"
                      : "pointer",
                }}
              >
                {renaming ? "Renaming..." : "Rename client"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
