import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers";
import Spinner from "./Spinner";
import HelpTooltip from "./HelpTooltip";
import FleetSettingsReviewModal from "./globalSettings/FleetSettingsReviewModal";
import FleetMatrixUnsavedModal from "./globalSettings/FleetMatrixUnsavedModal";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import { toast, dismissToast } from "../utils/toastManager";
import {
  FLEET_SETTINGS_BY_ID,
  FLEET_SETTINGS_CATALOG,
  FLEET_SETTING_SECTIONS,
  formatFleetSettingDisplayLabel,
  normalizeFleetSettingValue,
  resolveFleetDefaultDisplayValue,
} from "../utils/fleetClientSettingsCatalog";
import {
  applyIncomeModeCoercionsToDraft,
  computeFleetMatrixValidationConflicts,
  getIncomeModeStageWarning,
} from "../utils/fleetMatrixStagingHelpers";

const CLIENT_FILTER_PILLS = [
  { id: "all", label: "All clients" },
  { id: "live", label: "Live" },
  { id: "setup", label: "In setup" },
  { id: "standard", label: "Standard" },
  { id: "selfServe", label: "Self-serve" },
  { id: "sandbox", label: "Sandbox" },
];

const BULK_SCOPE_OPTIONS = [
  { value: "visible", label: "All visible clients" },
  { value: "standard", label: "Standard visible" },
  { value: "selfServe", label: "Self-serve visible" },
];

const SETTING_COL_WIDTH = 270;
const BULK_COL_WIDTH = 235;
const CLIENT_COL_WIDTH = 178;

const compactInputStyle = {
  width: "100%",
  padding: "4px 7px",
  borderRadius: "5px",
  border: "1px solid #CBD5E1",
  fontSize: "12px",
  background: "#FFFFFF",
  color: "#0F172A",
  boxSizing: "border-box",
};

const chipBtnStyle = (active) => ({
  padding: "5px 11px",
  borderRadius: "6px",
  border: active ? "1px solid #0066CC" : "1px solid #CBD5E1",
  background: active ? "#EFF6FF" : "#FFFFFF",
  color: active ? "#0047AB" : "#475569",
  fontSize: "var(--pma-text-xs, 12px)",
  fontWeight: active ? "700" : "500",
  cursor: "pointer",
  whiteSpace: "nowrap",
});

export default function FleetClientSettingsMatrixView({
  user,
  isAdmin = false,
  onRegisterNavGuard,
  onOpenClientSetting,
  onClientsChanged,
}) {
  const effectiveIsAdmin = Boolean(isAdmin || user?.isAdmin || user?.role === "Admin");
  const isReadOnly = Boolean(user?.isReadOnly);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [clients, setClients] = useState([]);
  const [newClientDefaults, setNewClientDefaults] = useState(null);
  const [defaultKpiColourRules, setDefaultKpiColourRules] = useState(null);

  const [settingSearch, setSettingSearch] = useState("");
  const [clientSearch, setClientSearch] = useState("");
  const [activeSectionFilter, setActiveSectionFilter] = useState("all");
  const [clientFilter, setClientFilter] = useState("all");
  const [showDiffsOnly, setShowDiffsOnly] = useState(false);
  const [highlightDefaults, setHighlightDefaults] = useState(true);
  const [showStagedOnly, setShowStagedOnly] = useState(false);
  const [collapsedSections, setCollapsedSections] = useState({});

  const [bulkScope, setBulkScope] = useState("visible");
  const [bulkDrafts, setBulkDrafts] = useState({});
  const [stagedByClient, setStagedByClient] = useState({});
  const [cellTextDrafts, setCellTextDrafts] = useState({});

  const [showReviewModal, setShowReviewModal] = useState(false);
  const [reviewError, setReviewError] = useState("");
  const [showUnsavedModal, setShowUnsavedModal] = useState(false);
  const [pendingNavAction, setPendingNavAction] = useState(null);

  const hasSandboxClients = useMemo(
    () => clients.some((c) => c.isSandboxTest),
    [clients]
  );

  const loadAbortRef = useRef(null);
  const loadMatrix = useCallback(async () => {
    if (!effectiveIsAdmin) return;
    loadAbortRef.current?.abort();
    const ac = new AbortController();
    loadAbortRef.current = ac;
    setLoading(true);
    setErrorMsg("");
    try {
      const res = await fetch("/api/pma/fleet-client-settings", { signal: ac.signal });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || "Failed to load client settings matrix.");
      setClients(Array.isArray(data.clients) ? data.clients : []);
      setNewClientDefaults(data.newClientDefaults || null);
      setDefaultKpiColourRules(data.defaultKpiColourRules || null);
    } catch (err) {
      if (err?.name !== "AbortError") setErrorMsg(err?.message || "Failed to load client settings matrix.");
    } finally {
      if (loadAbortRef.current === ac) setLoading(false);
    }
  }, [effectiveIsAdmin]);

  useEffect(() => {
    loadMatrix();
    return () => loadAbortRef.current?.abort();
  }, [loadMatrix]);

  const effectiveStagedByClient = useMemo(() => {
    const merged = {};
    for (const [cid, changes] of Object.entries(stagedByClient)) {
      if (changes && typeof changes === "object") merged[cid] = { ...changes };
    }
    const clientById = new Map(clients.map((c) => [c.clientId, c]));
    for (const [k, raw] of Object.entries(cellTextDrafts)) {
      const sep = k.indexOf(":");
      if (sep <= 0) continue;
      const cid = k.slice(0, sep);
      const sid = k.slice(sep + 1);
      const c = clientById.get(cid);
      const f = FLEET_SETTINGS_BY_ID[sid];
      if (!c || !f) continue;
      const normVal = normalizeFleetSettingValue(f, raw, c.values?.[f.id]);
      const baseVal = c.values?.[f.id] ?? "";
      if (!merged[cid]) merged[cid] = {};
      if (String(normVal) === String(baseVal)) delete merged[cid][sid];
      else merged[cid][sid] = normVal;
      if (Object.keys(merged[cid]).length === 0) delete merged[cid];
    }
    return merged;
  }, [clients, stagedByClient, cellTextDrafts]);

  const stagedGroups = useMemo(() => {
    const clientById = new Map(clients.map((c) => [c.clientId, c]));
    const groups = [];
    for (const [clientId, changes] of Object.entries(effectiveStagedByClient)) {
      const client = clientById.get(clientId);
      if (!client || !changes || typeof changes !== "object") continue;
      const diffs = [];
      for (const [settingId, newValue] of Object.entries(changes)) {
        const oldValue = client.values?.[settingId] ?? "";
        if (String(oldValue) !== String(newValue)) {
          diffs.push({ settingId, oldValue, newValue });
        }
      }
      if (diffs.length > 0) {
        groups.push({ clientId, clientName: client.clientName, diffs });
      }
    }
    return groups.sort((a, b) => a.clientName.localeCompare(b.clientName));
  }, [clients, effectiveStagedByClient]);

  const totalStagedChanges = useMemo(() => stagedGroups.reduce((s, g) => s + g.diffs.length, 0), [stagedGroups]);
  const hasRecalcChanges = useMemo(() => stagedGroups.some((g) => g.diffs.some((d) => Number(FLEET_SETTINGS_BY_ID[d.settingId]?.tier) === 2)), [stagedGroups]);
  const isDirty = totalStagedChanges > 0;

  useEffect(() => {
    if (!isDirty && showStagedOnly) {
      setShowStagedOnly(false);
    }
  }, [isDirty, showStagedOnly]);

  useEffect(() => {
    if (isDirty) {
      const guard = (proceedFn) => {
        setPendingNavAction(() => proceedFn);
        setShowUnsavedModal(true);
      };
      onRegisterNavGuard?.(guard);
      return () => onRegisterNavGuard?.(null);
    }
    onRegisterNavGuard?.(null);
  }, [isDirty, onRegisterNavGuard]);

  useEffect(() => {
    const handleBeforeUnload = (e) => {
      if (isDirty) {
        e.preventDefault();
        e.returnValue = "You have unsaved changes in the client settings matrix.";
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [isDirty]);

  useModalEscape(
    Boolean(showUnsavedModal),
    () => {
      setShowUnsavedModal(false);
      setPendingNavAction(null);
    },
    { priority: MODAL_ESCAPE_PRIORITY.CONFIRM, isSaving: Boolean(saving) }
  );

  const visibleClients = useMemo(() => {
    const parsedClientSearch = compileSearchQuery(clientSearch);
    return clients.filter((c) => {
      if (clientFilter === "sandbox") {
        if (!c.isSandboxTest) return false;
      } else {
        if (c.isSandboxTest) return false;
        if (clientFilter === "live" && c.isSetupMode) return false;
        if (clientFilter === "setup" && !c.isSetupMode) return false;
        if (clientFilter === "standard" && c.isSelfServe) return false;
        if (clientFilter === "selfServe" && !c.isSelfServe) return false;
      }
      if (!parsedClientSearch.isEmpty && !matchesCompiledSearchQuery(c.clientName || "", parsedClientSearch)) return false;
      return true;
    });
  }, [clients, clientFilter, clientSearch]);

  const getEffectiveValue = useCallback(
    (client, settingId) => {
      const staged = stagedByClient[client.clientId];
      if (staged && Object.prototype.hasOwnProperty.call(staged, settingId)) {
        return staged[settingId];
      }
      return client.values?.[settingId] ?? "";
    },
    [stagedByClient]
  );

  const stagedSettingIds = useMemo(() => {
    const set = new Set();
    for (const g of stagedGroups) {
      for (const d of g.diffs) set.add(d.settingId);
    }
    return set;
  }, [stagedGroups]);

  const visibleSettings = useMemo(() => {
    const parsedSettingSearch = compileSearchQuery(settingSearch);
    return FLEET_SETTINGS_CATALOG.filter((field) => {
      if (field.retired) return false;
      if (activeSectionFilter !== "all" && field.section !== activeSectionFilter) return false;
      if (showStagedOnly && isDirty && !stagedSettingIds.has(field.id)) return false;
      if (!parsedSettingSearch.isEmpty) {
        if (!matchesCompiledSearchQuery([field.label, field.group, field.section, field.keywords, field.cellRef], parsedSettingSearch)) return false;
      }
      if (showDiffsOnly && visibleClients.length > 1) {
        const distinct = new Set(visibleClients.map((c) => String(getEffectiveValue(c, field.id) ?? "")));
        if (distinct.size <= 1) return false;
      }
      return true;
    });
  }, [
    activeSectionFilter,
    settingSearch,
    showDiffsOnly,
    showStagedOnly,
    isDirty,
    stagedSettingIds,
    visibleClients,
    getEffectiveValue,
  ]);

  const groupedRows = useMemo(() => {
    const groups = [];
    for (const sec of FLEET_SETTING_SECTIONS) {
      const fields = visibleSettings.filter((f) => f.section === sec.id);
      if (fields.length > 0) {
        groups.push({ section: sec, fields });
      }
    }
    return groups;
  }, [visibleSettings]);

  const stageClientValue = useCallback(
    (client, field, rawValue) => {
      if (isReadOnly || !field || field.kind === "readonly_link") return;
      const nextVal = normalizeFleetSettingValue(field, rawValue, client.values?.[field.id]);
      const baseVal = client.values?.[field.id] ?? "";

      const stageWarn = getIncomeModeStageWarning(field.id, nextVal, getEffectiveValue(client, "customisation.revenueFocus"), client.clientName);
      if (stageWarn) { toast.warning(stageWarn, { id: "fleet-matrix-guard", duration: 5000 }); return; }

      const effJobPctRaw = getEffectiveValue(client, "jobs.jobCostingPct");
      const effJobPct = parseFloat(String(effJobPctRaw ?? "0").replace(/[%\s,]/g, "")) || 0;
      if (field.id === "customisation.useDirectContractorCosts" && String(nextVal) === "No" && effJobPct > 0) {
        toast.warning(`${client.clientName}: Direct contractor costs cannot be set to No while job costing % is above 0%.`, { id: "fleet-matrix-guard", duration: 5000 });
        return;
      }

      setStagedByClient((prev) => {
        const prevClient = prev[client.clientId] ? { ...prev[client.clientId] } : {};
        if (String(nextVal) === String(baseVal)) delete prevClient[field.id];
        else prevClient[field.id] = nextVal;
        if (field.id === "customisation.revenueFocus" && nextVal === "Income") applyIncomeModeCoercionsToDraft(prevClient, client.values);
        if (field.id === "jobs.jobCostingPct") {
          const nextPct = parseFloat(String(nextVal ?? "0").replace(/[%\s,]/g, "")) || 0;
          if (nextPct > 0) {
            if (String(client.values?.["customisation.useDirectContractorCosts"] ?? "") !== "Yes") {
              prevClient["customisation.useDirectContractorCosts"] = "Yes";
            } else {
              delete prevClient["customisation.useDirectContractorCosts"];
            }
          }
        }
        const next = { ...prev };
        if (Object.keys(prevClient).length === 0) {
          delete next[client.clientId];
        } else {
          next[client.clientId] = prevClient;
        }
        return next;
      });
    },
    [isReadOnly, getEffectiveValue]
  );

  const revertSingleCell = useCallback((clientId, settingId) => {
    setStagedByClient((prev) => {
      if (!prev[clientId]) return prev;
      const nextClient = { ...prev[clientId] };
      delete nextClient[settingId];
      const next = { ...prev };
      if (Object.keys(nextClient).length === 0) delete next[clientId];
      else next[clientId] = nextClient;
      return next;
    });
    setCellTextDrafts((prev) => {
      const k = `${clientId}:${settingId}`;
      if (!(k in prev)) return prev;
      const next = { ...prev };
      delete next[k];
      return next;
    });
  }, []);

  const handleStageBulk = useCallback(
    (field, overrideRawVal = undefined) => {
      if (isReadOnly || !field || field.kind === "readonly_link") return;
      const targetClients = visibleClients.filter((c) => {
        if (bulkScope === "standard") return !c.isSelfServe;
        if (bulkScope === "selfServe") return c.isSelfServe;
        return true;
      });
      if (targetClients.length === 0) return;

      const raw =
        overrideRawVal !== undefined
          ? overrideRawVal
          : bulkDrafts[field.id] !== undefined
            ? bulkDrafts[field.id]
            : field.defaultValue !== undefined
              ? field.defaultValue
              : Array.isArray(field.options) && field.options.length > 0
                ? typeof field.options[0] === "object"
                  ? field.options[0].value
                  : field.options[0]
                : "";

      const normVal = normalizeFleetSettingValue(field, raw);
      let stagedCount = 0;
      let skippedIncomeCount = 0;

      setStagedByClient((prev) => {
        const next = { ...prev };
        for (const c of targetClients) {
          const effRevFocus = next[c.clientId]?.["customisation.revenueFocus"] ?? c.values?.["customisation.revenueFocus"];
          if (getIncomeModeStageWarning(field.id, normVal, effRevFocus, c.clientName)) { skippedIncomeCount++; continue; }
          const baseVal = c.values?.[field.id] ?? "";
          const prevClient = next[c.clientId] ? { ...next[c.clientId] } : {};
          if (String(normVal) === String(baseVal)) {
            if (Object.prototype.hasOwnProperty.call(prevClient, field.id)) delete prevClient[field.id];
          } else {
            prevClient[field.id] = normVal;
            stagedCount++;
          }
          if (field.id === "customisation.revenueFocus" && normVal === "Income") applyIncomeModeCoercionsToDraft(prevClient, c.values);
          if (Object.keys(prevClient).length === 0) delete next[c.clientId];
          else next[c.clientId] = prevClient;
        }
        return next;
      });

      if (skippedIncomeCount > 0) {
        toast.warning(
          `Staged ${stagedCount} update(s). Skipped ${skippedIncomeCount} client(s) in Income mode (requires Pass-through direct costs).`,
          { id: "fleet-matrix-bulk", duration: 6000 }
        );
      } else if (stagedCount > 0) {
        toast.success(
          `Staged "${formatFleetSettingDisplayLabel(field, normVal)}" for ${stagedCount} ${stagedCount === 1 ? "client" : "clients"}.`,
          { id: "fleet-matrix-bulk", duration: 4000 }
        );
      }
    },
    [isReadOnly, visibleClients, bulkScope, bulkDrafts]
  );

  const handleApplyDefaultsBulk = useCallback(
    (field) => {
      if (isReadOnly || !field || field.kind === "readonly_link") return;
      const targetClients = visibleClients.filter((c) => {
        if (bulkScope === "standard") return !c.isSelfServe;
        if (bulkScope === "selfServe") return c.isSelfServe;
        return true;
      });
      let stagedCount = 0;
      setStagedByClient((prev) => {
        const next = { ...prev };
        for (const c of targetClients) {
          const defVal = resolveFleetDefaultDisplayValue(field, {
            isSelfServe: c.isSelfServe,
            newClientDefaults,
            defaultKpiColourRules,
          });
          if (defVal === null) continue;
          const baseVal = c.values?.[field.id] ?? "";
          const prevClient = next[c.clientId] ? { ...next[c.clientId] } : {};
          if (String(defVal) === String(baseVal)) {
            delete prevClient[field.id];
          } else {
            prevClient[field.id] = defVal;
            stagedCount++;
          }
          if (field.id === "customisation.revenueFocus" && defVal === "Income") applyIncomeModeCoercionsToDraft(prevClient, c.values);
          if (Object.keys(prevClient).length === 0) delete next[c.clientId];
          else next[c.clientId] = prevClient;
        }
        return next;
      });
      if (stagedCount > 0) {
        toast.success(`Staged default value for ${stagedCount} ${stagedCount === 1 ? "client" : "clients"}.`, {
          id: "fleet-matrix-bulk",
          duration: 4000,
        });
      }
    },
    [isReadOnly, visibleClients, bulkScope, newClientDefaults, defaultKpiColourRules]
  );

  const handleDiscardAll = () => {
    setStagedByClient({});
    setCellTextDrafts({});
    setReviewError("");
    dismissToast("fleet-matrix-guard");
    dismissToast("fleet-matrix-bulk");
  };

  const validationConflicts = useMemo(
    () => computeFleetMatrixValidationConflicts(clients, stagedByClient, getEffectiveValue),
    [clients, stagedByClient, getEffectiveValue]
  );

  const handleConfirmSave = async () => {
    if (isReadOnly || stagedGroups.length === 0) return;
    setSaving(true);
    setReviewError("");
    try {
      const updatesByClient = stagedGroups.map((g) => ({
        clientId: g.clientId,
        clientName: g.clientName,
        changes: Object.fromEntries(g.diffs.map((d) => [d.settingId, d.newValue])),
      }));
      const res = await fetch("/api/pma/fleet-client-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ updatesByClient }),
      });
      const data = await res.json();
      if (!res.ok && !data.matrix) {
        throw new Error(data.error || "Failed to save client settings.");
      }
      if (data.matrix?.clients) {
        setClients(data.matrix.clients);
        setNewClientDefaults(data.matrix.newClientDefaults || null);
        setDefaultKpiColourRules(data.matrix.defaultKpiColourRules || null);
      }
      setStagedByClient({});
      setCellTextDrafts({});
      setShowReviewModal(false);
      onClientsChanged?.();

      const msg = `Saved ${data.totalFieldChanges || 0} change(s) across ${data.updatedClients || 0} client(s).`;
      if (Array.isArray(data.failedClients) && data.failedClients.length > 0) {
        toast.warning(
          `${msg} Failed: ${data.failedClients.map((f) => f.clientName).join(", ")}.`,
          { id: "fleet-matrix-save", duration: 0 }
        );
      } else if (Array.isArray(data.skipped) && data.skipped.length > 0) {
        toast.warning(`${msg} Skipped ${data.skipped.length} rule-protected field(s).`, {
          id: "fleet-matrix-save",
          duration: 7000,
        });
      } else {
        toast.success(msg, { id: "fleet-matrix-save", duration: 6000 });
      }
    } catch (err) {
      setReviewError(err?.message || "Failed to save client settings.");
    } finally {
      setSaving(false);
    }
  };

  if (!effectiveIsAdmin) {
    return (
      <div
        style={{
          padding: "40px",
          background: "#FFFFFF",
          borderRadius: "10px",
          border: "1px solid #E2E8F0",
          textAlign: "center",
          color: "#64748B",
        }}
      >
        Admin privileges are required to view the client settings matrix.
      </div>
    );
  }

  const renderBulkControl = (field) => {
    if (field.kind === "readonly_link") {
      return (
        <span style={{ fontSize: "11px", color: "#94A3B8" }}>
          Edit per client
        </span>
      );
    }
    const rawVal =
      bulkDrafts[field.id] !== undefined
        ? bulkDrafts[field.id]
        : field.defaultValue !== undefined
          ? field.defaultValue
          : Array.isArray(field.options) && field.options.length > 0
            ? typeof field.options[0] === "object"
              ? field.options[0].value
              : field.options[0]
            : "";

    const hasDefault = Boolean(field.newClientDefaultPath || field.kpiDefaultPath);

    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
        <div style={{ display: "flex", gap: "4px", alignItems: "center" }}>
          {field.kind === "select" ? (
            <select
              disabled={isReadOnly}
              value={String(rawVal)}
              onChange={(e) =>
                setBulkDrafts((prev) => ({ ...prev, [field.id]: e.target.value }))
              }
              style={{ ...compactInputStyle, flex: 1, minWidth: 0 }}
            >
              {(field.options || []).map((opt) => {
                const isObj = typeof opt === "object" && opt !== null;
                const val = isObj ? opt.value : opt;
                const lbl = isObj ? opt.label : (field.optionLabels?.[opt] || opt);
                return (
                  <option key={String(val)} value={val}>
                    {lbl}
                  </option>
                );
              })}
            </select>
          ) : (
            <input
              type="text"
              disabled={isReadOnly}
              value={String(rawVal)}
              onChange={(e) =>
                setBulkDrafts((prev) => ({ ...prev, [field.id]: e.target.value }))
              }
              placeholder={field.kind === "percent" ? "e.g. 20%" : "Value"}
              style={{ ...compactInputStyle, flex: 1, minWidth: 0 }}
            />
          )}
          <button
            type="button"
            disabled={isReadOnly}
            onClick={() => handleStageBulk(field)}
            style={{
              padding: "4px 7px",
              borderRadius: "5px",
              border: "1px solid #BFDBFE",
              background: "#EFF6FF",
              color: "#1D4ED8",
              fontSize: "11px",
              fontWeight: "600",
              cursor: isReadOnly ? "not-allowed" : "pointer",
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            Stage all
          </button>
        </div>
        {hasDefault && (
          <button
            type="button"
            disabled={isReadOnly}
            onClick={() => handleApplyDefaultsBulk(field)}
            style={{
              alignSelf: "flex-start",
              padding: 0,
              border: "none",
              background: "none",
              color: "#64748B",
              fontSize: "10.5px",
              textDecoration: "underline",
              cursor: isReadOnly ? "not-allowed" : "pointer",
            }}
          >
            Use default for each
          </button>
        )}
      </div>
    );
  };

  const renderClientCell = (client, field) => {
    if (field.kind === "readonly_link") {
      const summary = client.summaries?.[field.id] ?? client.values?.[field.id] ?? "—";
      return (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "6px",
          }}
        >
          <span
            style={{
              fontSize: "11.5px",
              color: "#475569",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={summary}
          >
            {summary || "—"}
          </span>
          <button
            type="button"
            onClick={() =>
              onOpenClientSetting?.(
                client.clientName,
                field.jumpSection || field.section,
                field.jumpSettingId || ""
              )
            }
            style={{
              padding: "2px 6px",
              borderRadius: "4px",
              border: "1px solid #CBD5E1",
              background: "#FFFFFF",
              color: "#0047AB",
              fontSize: "10.5px",
              fontWeight: "600",
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            Open
          </button>
        </div>
      );
    }

    const baseVal = client.values?.[field.id] ?? "";
    const effVal = getEffectiveValue(client, field.id);
    const isStaged = String(effVal) !== String(baseVal);
    const defVal = resolveFleetDefaultDisplayValue(field, {
      isSelfServe: client.isSelfServe,
      newClientDefaults,
      defaultKpiColourRules,
    });
    const differsFromDefault =
      highlightDefaults && defVal !== null && String(effVal) !== String(defVal);

    const draftKey = `${client.clientId}:${field.id}`;
    const displayText =
      cellTextDrafts[draftKey] !== undefined ? cellTextDrafts[draftKey] : String(effVal);
    const isIncomeClient = getEffectiveValue(client, "customisation.revenueFocus") === "Income";
    const effJobPctNum = parseFloat(String(getEffectiveValue(client, "jobs.jobCostingPct") ?? "0").replace(/[%\s,]/g, "")) || 0;
    const isContrBlockedByJobPct = field.id === "customisation.useDirectContractorCosts" && effJobPctNum > 0;
    const isJobPctDisabled = isReadOnly;

    return (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "4px",
        }}
        title={
          isStaged
            ? `Original: ${field.optionLabels?.[baseVal] ?? formatFleetSettingDisplayLabel(field, baseVal)}`
            : differsFromDefault
              ? `Default: ${field.optionLabels?.[defVal] ?? formatFleetSettingDisplayLabel(field, defVal)}`
              : undefined
        }
      >
        {field.kind === "select" ? (
          <select
            disabled={isReadOnly}
            value={String(effVal)}
            onChange={(e) => stageClientValue(client, field, e.target.value)}
            style={{
              ...compactInputStyle,
              flex: 1,
              minWidth: 0,
              borderColor: isStaged ? "#F59E0B" : differsFromDefault ? "#93C5FD" : "#CBD5E1",
              background: isStaged ? "#FFFBEB" : "#FFFFFF",
              fontWeight: isStaged ? "600" : "400",
            }}
          >
            {(field.options || []).map((opt) => {
              const isObj = typeof opt === "object" && opt !== null;
              const val = isObj ? opt.value : opt;
              const lbl = isObj ? opt.label : (field.optionLabels?.[opt] || opt);
              const optDisabled =
                (isIncomeClient &&
                  field.id === "customisation.useDirectPassthroughCosts" &&
                  String(val) === "No") ||
                (isContrBlockedByJobPct && String(val) === "No");
              return (
                <option key={String(val)} value={val} disabled={optDisabled}>
                  {lbl}
                </option>
              );
            })}
            {!((field.options || []).some((o) =>
              String(typeof o === "object" && o !== null ? o.value : o) === String(effVal)
            )) && (
              <option value={String(effVal)}>{field.optionLabels?.[effVal] || String(effVal)}</option>
            )}
          </select>
        ) : (
          <input
            type="text"
            disabled={isJobPctDisabled}
            value={displayText}
            onChange={(e) => {
              const v = e.target.value;
              setCellTextDrafts((prev) => ({ ...prev, [draftKey]: v }));
            }}
            onBlur={(e) => {
              const raw = e.target.value;
              setCellTextDrafts((prev) => {
                const next = { ...prev };
                delete next[draftKey];
                return next;
              });
              stageClientValue(client, field, raw);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.currentTarget.blur();
              }
            }}
            style={{
              ...compactInputStyle,
              flex: 1,
              minWidth: 0,
              borderColor: isStaged ? "#F59E0B" : differsFromDefault ? "#93C5FD" : "#CBD5E1",
              background: isStaged ? "#FFFBEB" : "#FFFFFF",
              fontWeight: isStaged ? "600" : "400",
            }}
          />
        )}
        {isStaged && (
          <button
            type="button"
            title="Revert change"
            onClick={() => revertSingleCell(client.clientId, field.id)}
            style={{
              padding: "2px 5px",
              borderRadius: "4px",
              border: "1px solid #FCD34D",
              background: "#FEF3C7",
              color: "#92400E",
              fontSize: "10px",
              fontWeight: "700",
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            ↺
          </button>
        )}
      </div>
    );
  };

  return (
    <div>
      {/* Top Bar */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
          background: "#FFFFFF",
          border: "1px solid #E2E8F0",
          borderRadius: "10px",
          padding: "12px 18px",
          marginBottom: "14px",
          boxShadow: "0 1px 2px rgba(0,0,0,0.03)",
        }}
      >
        <div>
          <div
            style={{
              fontSize: "var(--pma-text-lg, 15px)",
              fontWeight: "700",
              color: "#0047AB",
              display: "flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            <span>Client settings matrix</span>
            <HelpTooltip helpKey="settings.fleetMatrix" isAdmin={effectiveIsAdmin} />
          </div>
          <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748B", marginTop: "2px" }}>
            {visibleClients.length} visible {visibleClients.length === 1 ? "client" : "clients"} ·{" "}
            {visibleSettings.length} {visibleSettings.length === 1 ? "setting" : "settings"}
            {totalStagedChanges > 0 ? ` · ${totalStagedChanges} staged` : ""}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            disabled={loading || saving}
            onClick={loadMatrix}
            style={{
              padding: "7px 12px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: "600",
              color: "#334155",
              background: "#F1F5F9",
              border: "1px solid #CBD5E1",
              borderRadius: "6px",
              cursor: loading || saving ? "not-allowed" : "pointer",
            }}
          >
            {loading ? "Loading..." : "Reload"}
          </button>

          {isDirty && (
            <button
              type="button"
              disabled={saving}
              onClick={handleDiscardAll}
              style={{
                padding: "7px 12px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                color: "#DC2626",
                background: "#FEF2F2",
                border: "1px solid #FECACA",
                borderRadius: "6px",
                cursor: saving ? "not-allowed" : "pointer",
              }}
            >
              Discard changes
            </button>
          )}

          <button
            type="button"
            disabled={!isDirty || isReadOnly || saving}
            onClick={() => {
              const clientById = new Map(clients.map((x) => [x.clientId, x]));
              let nextDiffCount = 0;
              const flushed = {};
              for (const [cid, ch] of Object.entries(stagedByClient)) {
                if (ch && typeof ch === "object") flushed[cid] = { ...ch };
              }
              Object.entries(cellTextDrafts).forEach(([k, raw]) => {
                const sep = k.indexOf(":");
                if (sep <= 0) return;
                const c = clientById.get(k.slice(0, sep));
                const f = FLEET_SETTINGS_BY_ID[k.slice(sep + 1)];
                if (!c || !f) return;
                stageClientValue(c, f, raw);
                const nv = normalizeFleetSettingValue(f, raw, c.values?.[f.id]);
                const bv = c.values?.[f.id] ?? "";
                if (!flushed[c.clientId]) flushed[c.clientId] = {};
                if (String(nv) === String(bv)) delete flushed[c.clientId][f.id];
                else flushed[c.clientId][f.id] = nv;
              });
              for (const [cid, ch] of Object.entries(flushed)) {
                const c = clientById.get(cid);
                if (!c || !ch) continue;
                for (const [sid, nv] of Object.entries(ch)) {
                  if (String(c.values?.[sid] ?? "") !== String(nv)) nextDiffCount++;
                }
              }
              if (Object.keys(cellTextDrafts).length > 0) setCellTextDrafts({});
              if (nextDiffCount > 0) {
                setReviewError("");
                setShowReviewModal(true);
              }
            }}
            style={{
              padding: "7px 16px",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              color: "#FFFFFF",
              background: isDirty && !isReadOnly ? "#0066CC" : "#94A3B8",
              border: "none",
              borderRadius: "6px",
              cursor: !isDirty || isReadOnly || saving ? "default" : "pointer",
            }}
          >
            Review and save{totalStagedChanges > 0 ? ` (${totalStagedChanges})` : ""}
          </button>
        </div>
      </div>

      {/* Filters Toolbar */}
      <div
        style={{
          background: "#FFFFFF",
          border: "1px solid #E2E8F0",
          borderRadius: "10px",
          padding: "12px 16px",
          marginBottom: "14px",
          display: "flex",
          flexDirection: "column",
          gap: "10px",
        }}
      >
        <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", alignItems: "center" }}>
          <input
            type="text"
            value={settingSearch}
            onChange={(e) => setSettingSearch(e.target.value)}
            placeholder="Filter settings by keyword or cell ref..."
            style={{
              flex: "1 1 240px",
              padding: "7px 10px",
              borderRadius: "6px",
              border: "1px solid #CBD5E1",
              fontSize: "var(--pma-text-sm, 12.5px)",
            }}
          />
          <input
            type="text"
            value={clientSearch}
            onChange={(e) => setClientSearch(e.target.value)}
            placeholder="Filter clients by name..."
            style={{
              flex: "0 1 220px",
              padding: "7px 10px",
              borderRadius: "6px",
              border: "1px solid #CBD5E1",
              fontSize: "var(--pma-text-sm, 12.5px)",
            }}
          />
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              fontSize: "var(--pma-text-sm, 12px)",
              color: "#334155",
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={showDiffsOnly}
              onChange={(e) => setShowDiffsOnly(e.target.checked)}
            />
            Show differences across clients only
          </label>
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              fontSize: "var(--pma-text-sm, 12px)",
              color: "#334155",
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={highlightDefaults}
              onChange={(e) => setHighlightDefaults(e.target.checked)}
            />
            Highlight differences from defaults
          </label>
          {isDirty && (
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                color: "#92400E",
                fontWeight: "600",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={showStagedOnly}
                onChange={(e) => setShowStagedOnly(e.target.checked)}
              />
              Show staged only
            </label>
          )}
        </div>

        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" }}>
          <span style={{ fontSize: "11px", fontWeight: "700", color: "#64748B", marginRight: "4px" }}>
            Clients:
          </span>
          {CLIENT_FILTER_PILLS.filter((p) => p.id !== "sandbox" || hasSandboxClients).map((pill) => (
            <button
              key={pill.id}
              type="button"
              onClick={() => setClientFilter(pill.id)}
              style={chipBtnStyle(clientFilter === pill.id)}
            >
              {pill.label}
            </button>
          ))}
        </div>

        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" }}>
          <span style={{ fontSize: "11px", fontWeight: "700", color: "#64748B", marginRight: "4px" }}>
            Sections:
          </span>
          <button
            type="button"
            onClick={() => setActiveSectionFilter("all")}
            style={chipBtnStyle(activeSectionFilter === "all")}
          >
            All sections
          </button>
          {FLEET_SETTING_SECTIONS.map((sec) => (
            <button
              key={sec.id}
              type="button"
              onClick={() => setActiveSectionFilter(sec.id)}
              style={chipBtnStyle(activeSectionFilter === sec.id)}
            >
              {sec.label}
            </button>
          ))}
        </div>
      </div>

      {errorMsg && (
        <div
          style={{
            background: "#FEE2E2",
            border: "1px solid #FECACA",
            color: "#991B1B",
            padding: "10px 14px",
            borderRadius: "8px",
            fontSize: "var(--pma-text-base, 13px)",
            marginBottom: "14px",
          }}
        >
          {errorMsg}
        </div>
      )}

      {loading ? (
        <div
          style={{
            padding: "60px 24px",
            background: "#FFFFFF",
            borderRadius: "10px",
            border: "1px solid #E2E8F0",
            textAlign: "center",
          }}
        >
          <Spinner size={28} color="#0066CC" />
          <div style={{ marginTop: "12px", fontSize: "var(--pma-text-md, 14px)", fontWeight: "600", color: "#0F172A" }}>
            Loading client settings matrix...
          </div>
        </div>
      ) : (
        <div
          style={{
            background: "#FFFFFF",
            border: "1px solid #E2E8F0",
            borderRadius: "10px",
            overflow: "auto",
            maxHeight: "72vh",
            boxShadow: "0 1px 3px rgba(0,0,0,0.03)",
          }}
        >
          <table
            style={{
              borderCollapse: "separate",
              borderSpacing: 0,
              width: "max-content",
              minWidth: "100%",
              fontSize: "12px",
            }}
          >
            <thead>
              <tr>
                <th
                  style={{
                    position: "sticky",
                    top: 0,
                    left: 0,
                    zIndex: 30,
                    width: SETTING_COL_WIDTH,
                    minWidth: SETTING_COL_WIDTH,
                    maxWidth: SETTING_COL_WIDTH,
                    background: "#F8FAFC",
                    borderBottom: "2px solid #CBD5E1",
                    borderRight: "1px solid #E2E8F0",
                    padding: "10px 12px",
                    textAlign: "left",
                    color: "#0F172A",
                    fontWeight: "700",
                    verticalAlign: "bottom",
                  }}
                >
                  Setting
                </th>
                <th
                  style={{
                    position: "sticky",
                    top: 0,
                    left: SETTING_COL_WIDTH,
                    zIndex: 29,
                    width: BULK_COL_WIDTH,
                    minWidth: BULK_COL_WIDTH,
                    maxWidth: BULK_COL_WIDTH,
                    background: "#F8FAFC",
                    borderBottom: "2px solid #CBD5E1",
                    borderRight: "2px solid #CBD5E1",
                    padding: "8px 10px",
                    textAlign: "left",
                    color: "#0F172A",
                    fontWeight: "700",
                  }}
                >
                  <div style={{ marginBottom: "4px", fontSize: "11.5px" }}>Bulk update scope</div>
                  <select
                    value={bulkScope}
                    onChange={(e) => setBulkScope(e.target.value)}
                    style={{ ...compactInputStyle, fontWeight: "600" }}
                  >
                    {BULK_SCOPE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </th>
                {visibleClients.map((client) => {
                  const stagedCount = Object.keys(stagedByClient[client.clientId] || {}).length;
                  return (
                    <th
                      key={client.clientId}
                      style={{
                        position: "sticky",
                        top: 0,
                        zIndex: 20,
                        width: CLIENT_COL_WIDTH,
                        minWidth: CLIENT_COL_WIDTH,
                        maxWidth: CLIENT_COL_WIDTH,
                        background: stagedCount > 0 ? "#FFFBEB" : "#F8FAFC",
                        borderBottom: "2px solid #CBD5E1",
                        borderRight: "1px solid #E2E8F0",
                        padding: "8px 10px",
                        textAlign: "left",
                        verticalAlign: "top",
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => onOpenClientSetting?.(client.clientName, "main", "")}
                        style={{
                          border: "none",
                          background: "none",
                          padding: 0,
                          color: "#0047AB",
                          fontWeight: "700",
                          fontSize: "12px",
                          cursor: "pointer",
                          textAlign: "left",
                          display: "block",
                          maxWidth: "100%",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={`Open ${client.clientName} settings`}
                      >
                        {client.clientName}
                      </button>
                      <div style={{ display: "flex", gap: "4px", flexWrap: "wrap", marginTop: "4px" }}>
                        {client.isSelfServe && (
                          <span
                            style={{
                              fontSize: "10px",
                              fontWeight: "600",
                              background: "#E0E7FF",
                              color: "#3730A3",
                              padding: "1px 5px",
                              borderRadius: "4px",
                            }}
                          >
                            Self-serve
                          </span>
                        )}
                        {client.isSetupMode && (
                          <span
                            style={{
                              fontSize: "10px",
                              fontWeight: "600",
                              background: "#FEF3C7",
                              color: "#92400E",
                              padding: "1px 5px",
                              borderRadius: "4px",
                            }}
                          >
                            Setup
                          </span>
                        )}
                        {stagedCount > 0 && (
                          <span
                            style={{
                              fontSize: "10px",
                              fontWeight: "700",
                              background: "#FDE68A",
                              color: "#78350F",
                              padding: "1px 5px",
                              borderRadius: "4px",
                            }}
                          >
                            {stagedCount} staged
                          </span>
                        )}
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {groupedRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={2 + visibleClients.length}
                    style={{ padding: "36px", textAlign: "center", color: "#64748B" }}
                  >
                    No settings match the active filters.
                  </td>
                </tr>
              ) : (
                groupedRows.map(({ section, fields }) => {
                  const isCollapsed = Boolean(collapsedSections[section.id]);
                  return (
                    <React.Fragment key={section.id}>
                      <tr>
                        <td
                          colSpan={2 + visibleClients.length}
                          style={{
                            position: "sticky",
                            left: 0,
                            background: "#EFF6FF",
                            borderBottom: "1px solid #BFDBFE",
                            borderTop: "1px solid #BFDBFE",
                            padding: "6px 12px",
                          }}
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setCollapsedSections((prev) => ({
                                ...prev,
                                [section.id]: !prev[section.id],
                              }))
                            }
                            style={{
                              border: "none",
                              background: "none",
                              padding: 0,
                              color: "#1E3A8A",
                              fontWeight: "700",
                              fontSize: "12px",
                              cursor: "pointer",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "8px",
                            }}
                          >
                            <span>{isCollapsed ? "▸" : "▾"}</span>
                            <span>{section.label}</span>
                            <span style={{ color: "#3B82F6", fontWeight: "600", fontSize: "11px" }}>
                              ({fields.length})
                            </span>
                          </button>
                        </td>
                      </tr>
                      {!isCollapsed &&
                        fields.map((field, idx) => {
                          const rowBg = idx % 2 === 0 ? "#FFFFFF" : "#FAFCFF";
                          return (
                            <tr key={field.id}>
                              <td
                                style={{
                                  position: "sticky",
                                  left: 0,
                                  zIndex: 12,
                                  width: SETTING_COL_WIDTH,
                                  minWidth: SETTING_COL_WIDTH,
                                  maxWidth: SETTING_COL_WIDTH,
                                  background: rowBg,
                                  borderBottom: "1px solid #E2E8F0",
                                  borderRight: "1px solid #E2E8F0",
                                  padding: "7px 12px",
                                  verticalAlign: "middle",
                                }}
                              >
                                <div style={{ fontWeight: "600", color: "#0F172A", lineHeight: "1.3" }}>
                                  {field.label}
                                </div>
                                <div
                                  style={{
                                    fontSize: "10.5px",
                                    color: "#64748B",
                                    marginTop: "2px",
                                    display: "flex",
                                    gap: "6px",
                                    alignItems: "center",
                                    flexWrap: "wrap",
                                  }}
                                >
                                  <span>{field.group}</span>
                                  {field.cellRef && (
                                    <span style={{ fontFamily: "monospace", color: "#94A3B8" }}>
                                      {field.cellRef}
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td
                                style={{
                                  position: "sticky",
                                  left: SETTING_COL_WIDTH,
                                  zIndex: 11,
                                  width: BULK_COL_WIDTH,
                                  minWidth: BULK_COL_WIDTH,
                                  maxWidth: BULK_COL_WIDTH,
                                  background: rowBg,
                                  borderBottom: "1px solid #E2E8F0",
                                  borderRight: "2px solid #CBD5E1",
                                  padding: "7px 10px",
                                  verticalAlign: "middle",
                                }}
                              >
                                {renderBulkControl(field)}
                              </td>
                              {visibleClients.map((client) => {
                                const baseVal = client.values?.[field.id] ?? "";
                                const effVal = getEffectiveValue(client, field.id);
                                const isStaged =
                                  field.kind !== "readonly_link" &&
                                  String(effVal) !== String(baseVal);
                                const defVal = resolveFleetDefaultDisplayValue(field, {
                                  isSelfServe: client.isSelfServe,
                                  newClientDefaults,
                                  defaultKpiColourRules,
                                });
                                const differsFromDefault =
                                  highlightDefaults &&
                                  field.kind !== "readonly_link" &&
                                  defVal !== null &&
                                  String(effVal) !== String(defVal);

                                return (
                                  <td
                                    key={client.clientId}
                                    style={{
                                      width: CLIENT_COL_WIDTH,
                                      minWidth: CLIENT_COL_WIDTH,
                                      maxWidth: CLIENT_COL_WIDTH,
                                      background: isStaged
                                        ? "#FEF3C7"
                                        : differsFromDefault
                                          ? "#F0F9FF"
                                          : rowBg,
                                      borderBottom: "1px solid #E2E8F0",
                                      borderRight: "1px solid #F1F5F9",
                                      padding: "6px 8px",
                                      verticalAlign: "middle",
                                    }}
                                  >
                                    {renderClientCell(client, field)}
                                  </td>
                                );
                              })}
                            </tr>
                          );
                        })}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}

      <FleetSettingsReviewModal
        isOpen={showReviewModal}
        stagedGroups={stagedGroups}
        totalChanges={totalStagedChanges}
        hasRecalcChanges={hasRecalcChanges}
        validationConflicts={validationConflicts}
        saving={saving}
        errorMsg={reviewError}
        onClose={() => setShowReviewModal(false)}
        onConfirm={handleConfirmSave}
      />

      <FleetMatrixUnsavedModal
        isOpen={showUnsavedModal}
        totalStagedChanges={totalStagedChanges}
        onStay={() => {
          setShowUnsavedModal(false);
          setPendingNavAction(null);
        }}
        onDiscard={() => {
          handleDiscardAll();
          setShowUnsavedModal(false);
          const fn = pendingNavAction;
          setPendingNavAction(null);
          fn?.();
        }}
      />
    </div>
  );
}
