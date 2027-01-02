import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers";
import Spinner from "./Spinner";
import HelpTooltip from "./HelpTooltip";
import FleetSettingsReviewModal from "./globalSettings/FleetSettingsReviewModal";
import FleetMatrixUnsavedModal from "./globalSettings/FleetMatrixUnsavedModal";
import FleetMatrixTableSection from "./globalSettings/FleetMatrixTableSection";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import { toast, dismissToast } from "../utils/toastManager";
import {
  FLEET_SETTINGS_BY_ID,
  FLEET_SETTINGS_CATALOG,
  FLEET_SETTING_SECTIONS,
  buildFleetTemplateMatrixEntries,
  formatFleetSettingDisplayLabel,
  isFleetTemplateEditableField,
  normalizeFleetSettingValueForColumn,
  resolveFleetDefaultDisplayValue,
} from "../utils/fleetClientSettingsCatalog";
import {
  applyIncomeModeCoercionsToDraft,
  applyJobCostingPctCoercionToDraft,
  computeFleetMatrixValidationConflicts,
  getDirectCostsStageWarning,
} from "../utils/fleetMatrixStagingHelpers";

const CLIENT_FILTER_PILLS = [
  { id: "all", label: "All clients" },
  { id: "templates", label: "Templates" },
  { id: "live", label: "Live" },
  { id: "setup", label: "In setup" },
  { id: "standard", label: "Standard" },
  { id: "selfServe", label: "Self-serve" },
  { id: "sandbox", label: "Sandbox" },
];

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
  onOpenGlobalDefaults,
  onClientsChanged,
}) {
  const effectiveIsAdmin = Boolean(isAdmin || user?.isAdmin || user?.role === "Admin");
  const isReadOnly = Boolean(user?.isReadOnly);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [clients, setClients] = useState([]);
  const [templates, setTemplates] = useState([]);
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
  const stagedByClientRef = useRef(stagedByClient);
  useEffect(() => {
    stagedByClientRef.current = stagedByClient;
  }, [stagedByClient]);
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
      const nextClients = Array.isArray(data.clients) ? data.clients : [];
      const nextDefaults = data.newClientDefaults || null;
      const nextKpi = data.defaultKpiColourRules || null;
      const nextTemplates = Array.isArray(data.templates)
        ? data.templates
        : buildFleetTemplateMatrixEntries(nextDefaults, nextKpi);
      setClients(nextClients);
      setTemplates(nextTemplates);
      setNewClientDefaults(nextDefaults);
      setDefaultKpiColourRules(nextKpi);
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

  const allColumns = useMemo(() => [...templates, ...clients], [templates, clients]);
  const columnById = useMemo(() => new Map(allColumns.map((c) => [c.clientId, c])), [allColumns]);

  const effectiveStagedByClient = useMemo(() => {
    const merged = {};
    for (const [cid, changes] of Object.entries(stagedByClient)) {
      if (changes && typeof changes === "object") merged[cid] = { ...changes };
    }
    for (const [k, raw] of Object.entries(cellTextDrafts)) {
      const sep = k.indexOf(":");
      if (sep <= 0) continue;
      const cid = k.slice(0, sep);
      const sid = k.slice(sep + 1);
      const col = columnById.get(cid);
      const f = FLEET_SETTINGS_BY_ID[sid];
      if (!col || !f) continue;
      if (col.isTemplate && !isFleetTemplateEditableField(f)) continue;
      const normVal = normalizeFleetSettingValueForColumn(f, raw, col.values?.[f.id], {
        isTemplate: Boolean(col.isTemplate),
      });
      const baseVal = col.values?.[f.id] ?? "";
      if (!merged[cid]) merged[cid] = {};
      if (String(normVal) === String(baseVal)) delete merged[cid][sid];
      else merged[cid][sid] = normVal;
      if (Object.keys(merged[cid]).length === 0) delete merged[cid];
    }
    return merged;
  }, [columnById, stagedByClient, cellTextDrafts]);

  const stagedGroups = useMemo(() => {
    const groups = [];
    for (const [clientId, changes] of Object.entries(effectiveStagedByClient)) {
      const col = columnById.get(clientId);
      if (!col || !changes || typeof changes !== "object") continue;
      const diffs = [];
      for (const [settingId, newValue] of Object.entries(changes)) {
        const oldValue = col.values?.[settingId] ?? "";
        if (String(oldValue) !== String(newValue)) {
          diffs.push({ settingId, oldValue, newValue });
        }
      }
      if (diffs.length > 0) {
        groups.push({
          clientId,
          clientName: col.clientName,
          isTemplate: Boolean(col.isTemplate),
          templateKey: col.templateKey || null,
          isSelfServe: Boolean(col.isSelfServe),
          diffs,
        });
      }
    }
    return groups.sort((a, b) => {
      if (a.isTemplate !== b.isTemplate) return a.isTemplate ? -1 : 1;
      if (a.isTemplate && b.isTemplate) {
        if (a.isSelfServe !== b.isSelfServe) return a.isSelfServe ? 1 : -1;
      }
      return a.clientName.localeCompare(b.clientName);
    });
  }, [columnById, effectiveStagedByClient]);

  const totalStagedChanges = useMemo(() => stagedGroups.reduce((s, g) => s + g.diffs.length, 0), [stagedGroups]);
  const hasRecalcChanges = useMemo(
    () =>
      stagedGroups.some(
        (g) => !g.isTemplate && g.diffs.some((d) => Number(FLEET_SETTINGS_BY_ID[d.settingId]?.tier) === 2)
      ),
    [stagedGroups]
  );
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

  const visibleTemplates = useMemo(() => {
    return templates.filter((tpl) => {
      if (clientFilter === "standard") return !tpl.isSelfServe;
      if (clientFilter === "selfServe") return tpl.isSelfServe;
      return true;
    });
  }, [templates, clientFilter]);

  const visibleClients = useMemo(() => {
    if (clientFilter === "templates") return [];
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

  const getClientDefaultValue = useCallback(
    (client, field) => {
      if (!field || field.kind === "readonly_link") return null;
      if (field.newClientDefaultPath) {
        const matchingTpl = templates.find((t) => Boolean(t.isSelfServe) === Boolean(client.isSelfServe));
        if (matchingTpl) {
          return getEffectiveValue(matchingTpl, field.id);
        }
      }
      return resolveFleetDefaultDisplayValue(field, {
        isSelfServe: client.isSelfServe,
        newClientDefaults,
        defaultKpiColourRules,
      });
    },
    [templates, getEffectiveValue, newClientDefaults, defaultKpiColourRules]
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
        if (!matchesCompiledSearchQuery([field.label, field.group, field.section, field.keywords], parsedSettingSearch)) return false;
      }
      if (showDiffsOnly) {
        if (clientFilter === "templates" && !field.newClientDefaultPath && !field.kpiDefaultPath) {
          return false;
        }
        const comparedCols =
          field.newClientDefaultPath || field.kpiDefaultPath
            ? [...visibleTemplates, ...visibleClients]
            : visibleClients;
        if (comparedCols.length > 1) {
          const distinct = new Set(comparedCols.map((c) => String(getEffectiveValue(c, field.id) ?? "")));
          if (distinct.size <= 1) return false;
        }
      }
      return true;
    });
  }, [
    activeSectionFilter,
    clientFilter,
    settingSearch,
    showDiffsOnly,
    showStagedOnly,
    isDirty,
    stagedSettingIds,
    visibleTemplates,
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
    (col, field, rawValue) => {
      if (isReadOnly || !field || field.kind === "readonly_link") return;
      if (col.isTemplate && !isFleetTemplateEditableField(field)) return;
      const nextVal = normalizeFleetSettingValueForColumn(field, rawValue, col.values?.[field.id], {
        isTemplate: Boolean(col.isTemplate),
      });
      const baseVal = col.values?.[field.id] ?? "";

      const stageWarn = getDirectCostsStageWarning(
        field.id,
        nextVal,
        {
          effectiveRevenueFocus: getEffectiveValue(col, "customisation.revenueFocus"),
          effectiveJobCostingPct: getEffectiveValue(col, "jobs.jobCostingPct"),
        },
        col.clientName
      );
      if (stageWarn) {
        toast.warning(stageWarn, { id: "fleet-matrix-guard", duration: 5000 });
        return;
      }

      setStagedByClient((prev) => {
        const prevCol = prev[col.clientId] ? { ...prev[col.clientId] } : {};
        if (String(nextVal) === String(baseVal)) delete prevCol[field.id];
        else prevCol[field.id] = nextVal;
        if (field.id === "customisation.revenueFocus" && nextVal === "Income") {
          applyIncomeModeCoercionsToDraft(prevCol, col.values);
        }
        if (field.id === "jobs.jobCostingPct") {
          applyJobCostingPctCoercionToDraft(prevCol, nextVal, col.values);
        }
        const next = { ...prev };
        if (Object.keys(prevCol).length === 0) {
          delete next[col.clientId];
        } else {
          next[col.clientId] = prevCol;
        }
        return next;
      });
    },
    [isReadOnly, getEffectiveValue]
  );

  const revertSingleCell = useCallback(
    (clientId, settingId) => {
      const col = columnById.get(clientId);
      if (col) {
        const baseVal = col.values?.[settingId] ?? "";
        const stageWarn = getDirectCostsStageWarning(
          settingId,
          baseVal,
          {
            effectiveRevenueFocus: getEffectiveValue(col, "customisation.revenueFocus"),
            effectiveJobCostingPct: getEffectiveValue(col, "jobs.jobCostingPct"),
          },
          col.clientName
        );
        if (stageWarn) {
          toast.warning(stageWarn, { id: "fleet-matrix-guard", duration: 5000 });
          return;
        }
      }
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
    },
    [columnById, getEffectiveValue]
  );

  const handleStageBulk = useCallback(
    (field, overrideRawVal = undefined) => {
      if (isReadOnly || !field || field.kind === "readonly_link") return;
      const targetClients = visibleClients.filter((c) => {
        if (bulkScope === "standard") return !c.isSelfServe;
        if (bulkScope === "selfServe") return c.isSelfServe;
        return true;
      });
      const targetTemplates =
        bulkScope === "visibleAndTemplates" && isFleetTemplateEditableField(field)
          ? visibleTemplates
          : [];
      const targets = [...targetTemplates, ...targetClients];
      if (targets.length === 0) return;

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

      const nextMap = { ...(stagedByClientRef.current || {}) };
      let stagedCount = 0;
      let skippedCount = 0;
      let sampleNorm = "";

      for (const c of targets) {
        const normVal = normalizeFleetSettingValueForColumn(field, raw, undefined, {
          isTemplate: Boolean(c.isTemplate),
        });
        if (!sampleNorm) sampleNorm = normVal;
        const effRevFocus = nextMap[c.clientId]?.["customisation.revenueFocus"] ?? c.values?.["customisation.revenueFocus"];
        const effJobPct = nextMap[c.clientId]?.["jobs.jobCostingPct"] ?? c.values?.["jobs.jobCostingPct"];
        if (
          getDirectCostsStageWarning(
            field.id,
            normVal,
            { effectiveRevenueFocus: effRevFocus, effectiveJobCostingPct: effJobPct },
            c.clientName
          )
        ) {
          skippedCount++;
          continue;
        }
        const baseVal = c.values?.[field.id] ?? "";
        const prevCol = nextMap[c.clientId] ? { ...nextMap[c.clientId] } : {};
        if (String(normVal) === String(baseVal)) {
          if (Object.prototype.hasOwnProperty.call(prevCol, field.id)) delete prevCol[field.id];
        } else {
          prevCol[field.id] = normVal;
          stagedCount++;
        }
        if (field.id === "customisation.revenueFocus" && normVal === "Income") {
          applyIncomeModeCoercionsToDraft(prevCol, c.values);
        }
        if (field.id === "jobs.jobCostingPct") {
          applyJobCostingPctCoercionToDraft(prevCol, normVal, c.values);
        }
        if (Object.keys(prevCol).length === 0) delete nextMap[c.clientId];
        else nextMap[c.clientId] = prevCol;
      }

      stagedByClientRef.current = nextMap;
      setStagedByClient(nextMap);

      if (skippedCount > 0) {
        toast.warning(
          `Staged ${stagedCount} update(s). Skipped ${skippedCount} item(s) protected by direct costs rules.`,
          { id: "fleet-matrix-bulk", duration: 6000 }
        );
      } else if (stagedCount > 0) {
        toast.success(
          `Staged "${formatFleetSettingDisplayLabel(field, sampleNorm)}" for ${stagedCount} ${stagedCount === 1 ? "column" : "columns"}.`,
          { id: "fleet-matrix-bulk", duration: 4000 }
        );
      }
    },
    [isReadOnly, visibleClients, visibleTemplates, bulkScope, bulkDrafts]
  );

  const handleApplyDefaultsBulk = useCallback(
    (field) => {
      if (isReadOnly || !field || field.kind === "readonly_link") return;
      const targetClients = visibleClients.filter((c) => {
        if (bulkScope === "standard") return !c.isSelfServe;
        if (bulkScope === "selfServe") return c.isSelfServe;
        return true;
      });
      const nextMap = { ...(stagedByClientRef.current || {}) };
      let stagedCount = 0;
      let skippedCount = 0;
      for (const c of targetClients) {
        const defVal = getClientDefaultValue(c, field);
        if (defVal === null) continue;
        const effRevFocus = nextMap[c.clientId]?.["customisation.revenueFocus"] ?? c.values?.["customisation.revenueFocus"];
        const effJobPct = nextMap[c.clientId]?.["jobs.jobCostingPct"] ?? c.values?.["jobs.jobCostingPct"];
        if (
          getDirectCostsStageWarning(
            field.id,
            defVal,
            { effectiveRevenueFocus: effRevFocus, effectiveJobCostingPct: effJobPct },
            c.clientName
          )
        ) {
          skippedCount++;
          continue;
        }
        const baseVal = c.values?.[field.id] ?? "";
        const prevClient = nextMap[c.clientId] ? { ...nextMap[c.clientId] } : {};
        if (String(defVal) === String(baseVal)) {
          delete prevClient[field.id];
        } else {
          prevClient[field.id] = defVal;
          stagedCount++;
        }
        if (field.id === "customisation.revenueFocus" && defVal === "Income") applyIncomeModeCoercionsToDraft(prevClient, c.values);
        if (field.id === "jobs.jobCostingPct") applyJobCostingPctCoercionToDraft(prevClient, defVal, c.values);
        if (Object.keys(prevClient).length === 0) delete nextMap[c.clientId];
        else nextMap[c.clientId] = prevClient;
      }
      stagedByClientRef.current = nextMap;
      setStagedByClient(nextMap);
      if (skippedCount > 0) {
        toast.warning(
          `Staged ${stagedCount} default value(s). Skipped ${skippedCount} item(s) protected by direct costs rules.`,
          { id: "fleet-matrix-bulk", duration: 6000 }
        );
      } else if (stagedCount > 0) {
        toast.success(`Staged default value for ${stagedCount} ${stagedCount === 1 ? "client" : "clients"}.`, {
          id: "fleet-matrix-bulk",
          duration: 4000,
        });
      }
    },
    [isReadOnly, visibleClients, bulkScope, getClientDefaultValue]
  );

  const handleDiscardAll = () => {
    setStagedByClient({});
    setCellTextDrafts({});
    setReviewError("");
    dismissToast("fleet-matrix-guard");
    dismissToast("fleet-matrix-bulk");
  };

  const validationConflicts = useMemo(
    () => computeFleetMatrixValidationConflicts(allColumns, stagedByClient, getEffectiveValue),
    [allColumns, stagedByClient, getEffectiveValue]
  );

  const handleConfirmSave = async () => {
    if (isReadOnly || stagedGroups.length === 0) return;
    setSaving(true);
    setReviewError("");
    try {
      const updatesByClient = [];
      const templateUpdates = {};
      for (const g of stagedGroups) {
        const changeMap = Object.fromEntries(g.diffs.map((d) => [d.settingId, d.newValue]));
        if (g.isTemplate && g.templateKey) {
          templateUpdates[g.templateKey] = changeMap;
        } else {
          updatesByClient.push({
            clientId: g.clientId,
            clientName: g.clientName,
            changes: changeMap,
          });
        }
      }
      const hasTemplates = Object.keys(templateUpdates).length > 0;
      const res = await fetch("/api/pma/fleet-client-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          updatesByClient,
          ...(hasTemplates ? { templateUpdates } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok && !data.matrix) {
        throw new Error(data.error || "Failed to save client settings.");
      }
      if (data.matrix?.clients) {
        const nextDefaults = data.matrix.newClientDefaults || null;
        const nextKpi = data.matrix.defaultKpiColourRules || null;
        setClients(data.matrix.clients);
        setTemplates(
          Array.isArray(data.matrix.templates)
            ? data.matrix.templates
            : buildFleetTemplateMatrixEntries(nextDefaults, nextKpi)
        );
        setNewClientDefaults(nextDefaults);
        setDefaultKpiColourRules(nextKpi);
      }
      const failedList = Array.isArray(data.failedClients) ? data.failedClients : [];
      if (failedList.length > 0) {
        const failedIds = new Set(failedList.map((f) => f?.clientId).filter(Boolean));
        const failedNames = new Set(
          failedList.map((f) => String(f?.clientName || "").trim().toLowerCase()).filter(Boolean)
        );
        const retained = {};
        for (const g of stagedGroups) {
          if (g.isTemplate) continue;
          if (
            failedIds.has(g.clientId) ||
            failedNames.has(String(g.clientName || "").trim().toLowerCase())
          ) {
            retained[g.clientId] = Object.fromEntries(g.diffs.map((d) => [d.settingId, d.newValue]));
          }
        }
        stagedByClientRef.current = retained;
        setStagedByClient(retained);
      } else {
        stagedByClientRef.current = {};
        setStagedByClient({});
      }
      setCellTextDrafts({});
      setShowReviewModal(false);
      if ((data.updatedClients || 0) > 0) {
        onClientsChanged?.();
      }

      const parts = [];
      if ((data.updatedTemplates || 0) > 0) {
        parts.push(
          `${data.totalTemplateFieldChanges || 0} template change(s) across ${data.updatedTemplates} template(s)`
        );
      }
      if ((data.updatedClients || 0) > 0) {
        parts.push(
          `${data.totalFieldChanges || 0} change(s) across ${data.updatedClients} client(s)`
        );
      }
      const msg = `Saved ${parts.join(" and ") || "0 changes"}.`;
      if (failedList.length > 0) {
        const detail = failedList
          .map((f) => `${f.clientName || f.clientId}: ${f.error || "Failed"}`)
          .join("; ");
        setErrorMsg(`${msg} Failed: ${detail}`);
        toast.warning(`${msg} Failed: ${detail}`, { id: "fleet-matrix-save", duration: 0 });
      } else if (Array.isArray(data.skipped) && data.skipped.length > 0) {
        setErrorMsg("");
        toast.warning(`${msg} Skipped ${data.skipped.length} rule-protected field(s).`, {
          id: "fleet-matrix-save",
          duration: 7000,
        });
      } else {
        setErrorMsg("");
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
            {visibleTemplates.length} {visibleTemplates.length === 1 ? "template" : "templates"} ·{" "}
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
              let nextDiffCount = 0;
              const flushed = {};
              for (const [cid, ch] of Object.entries(stagedByClient)) {
                if (ch && typeof ch === "object") flushed[cid] = { ...ch };
              }
              Object.entries(cellTextDrafts).forEach(([k, raw]) => {
                const sep = k.indexOf(":");
                if (sep <= 0) return;
                const c = columnById.get(k.slice(0, sep));
                const f = FLEET_SETTINGS_BY_ID[k.slice(sep + 1)];
                if (!c || !f) return;
                if (c.isTemplate && !isFleetTemplateEditableField(f)) return;
                const nv = normalizeFleetSettingValueForColumn(f, raw, c.values?.[f.id], {
                  isTemplate: Boolean(c.isTemplate),
                });
                const effRevFocus =
                  flushed[c.clientId]?.["customisation.revenueFocus"] ??
                  c.values?.["customisation.revenueFocus"];
                const effJobPct =
                  flushed[c.clientId]?.["jobs.jobCostingPct"] ?? c.values?.["jobs.jobCostingPct"];
                const stageWarn = getDirectCostsStageWarning(
                  f.id,
                  nv,
                  { effectiveRevenueFocus: effRevFocus, effectiveJobCostingPct: effJobPct },
                  c.clientName
                );
                if (stageWarn) {
                  toast.warning(stageWarn, { id: "fleet-matrix-guard", duration: 5000 });
                  return;
                }
                stageClientValue(c, f, raw);
                const bv = c.values?.[f.id] ?? "";
                if (!flushed[c.clientId]) flushed[c.clientId] = {};
                if (String(nv) === String(bv)) delete flushed[c.clientId][f.id];
                else flushed[c.clientId][f.id] = nv;
              });
              for (const [cid, ch] of Object.entries(flushed)) {
                const c = columnById.get(cid);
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
            placeholder="Filter settings by keyword..."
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
            Show differences only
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
        <FleetMatrixTableSection
          groupedRows={groupedRows}
          visibleTemplates={visibleTemplates}
          visibleClients={visibleClients}
          collapsedSections={collapsedSections}
          onToggleSection={(sectionId) =>
            setCollapsedSections((prev) => ({ ...prev, [sectionId]: !prev[sectionId] }))
          }
          bulkScope={bulkScope}
          onChangeBulkScope={setBulkScope}
          bulkDrafts={bulkDrafts}
          onChangeBulkDraft={(fieldId, val) =>
            setBulkDrafts((prev) => ({ ...prev, [fieldId]: val }))
          }
          onStageBulk={handleStageBulk}
          onApplyDefaultsBulk={handleApplyDefaultsBulk}
          stagedByClient={stagedByClient}
          cellTextDrafts={cellTextDrafts}
          onChangeCellTextDraft={(draftKey, val) =>
            setCellTextDrafts((prev) => ({ ...prev, [draftKey]: val }))
          }
          onClearCellTextDraft={(draftKey) =>
            setCellTextDrafts((prev) => {
              const next = { ...prev };
              delete next[draftKey];
              return next;
            })
          }
          getEffectiveValue={getEffectiveValue}
          getClientDefaultValue={getClientDefaultValue}
          highlightDefaults={highlightDefaults}
          isReadOnly={isReadOnly}
          onStageClientValue={stageClientValue}
          onRevertSingleCell={revertSingleCell}
          onOpenClientSetting={onOpenClientSetting}
          onOpenGlobalDefaults={onOpenGlobalDefaults}
        />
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
