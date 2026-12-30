import ReportingTabSurfaceSection from "./reporting/ReportingTabSurfaceSection";
import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Spinner from "./Spinner";
import ReportStyleEditorModal from "./ReportStyleEditorModal";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import { eomWorkMonthToTargetMonth, sanitizeSpreadsheetTerms, toSafeExternalHref } from "../utils/helpers";
import { CHART_SPEAKER_NOTE_CODES } from "../config/mgmtRepChartCodes";
import { toast, dismissToast } from "../utils/toastManager";

/**
 * Shifts a YYYY-MM month key by delta months (+1 or -1)
 */
function shiftMonthKey(monthKey, delta) {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) {
    const d = new Date();
    d.setMonth(d.getMonth() + delta);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  }
  const [y, m] = monthKey.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/**
 * Formats a YYYY-MM string to "Month YYYY" (e.g. "September 2026")
 */
function formatMonthKey(monthKey) {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) return "";
  const [y, m] = monthKey.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
}

const HARDCODED_REPORTING_WEBAPP_URL = "";

function FlagIcon({ active = false }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill={active ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ opacity: active ? 1 : 0.55, flexShrink: 0 }}
    >
      <path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z" />
      <line x1="4" y1="22" x2="4" y2="15" />
    </svg>
  );
}

export default function ReportingTab({
  eomMonthKey = "",
  isAdmin = false,
  styles = {}
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const setStatusMsg = useCallback((next) => {
    if (!next || !next.text) {
      dismissToast("reporting-status");
      return;
    }
    const t = next.type === "error" ? "error" : next.type === "warning" ? "warning" : next.type === "info" ? "info" : "success";
    toast[t](next.text, { id: "reporting-status" });
  }, []);

  // Clients & configuration
  const [clients, setClients] = useState([]);
  const [systemWebAppUrl, setSystemWebAppUrl] = useState(HARDCODED_REPORTING_WEBAPP_URL);
  const [chartRefs, setChartRefs] = useState([]);
  const [copiedClient, setCopiedClient] = useState(null);

  // Checkbox selections for batch actions
  const [selectedClients, setSelectedClients] = useState(new Set());

  // Filter state: show configured decks only by default
  const [showConfiguredOnly, setShowConfiguredOnly] = useState(true);

  // Abort controller ref for in-flight batch reporting tasks
  const abortControllerRef = useRef(null);

  // Action states
  const [actionInProgress, setActionInProgress] = useState(null); // 'GENERATE' | 'UPDATE' | 'EMAIL' | null
  const [clientStatuses, setClientStatuses] = useState({}); // { [clientName]: { status, message, subDetail, percent, reportUrl, completedAt } }
  const [runProgress, setRunProgress] = useState(null);
  const activeStageRefsRef = useRef({ stageIdx: 0, refs: [], stageStartMs: 0, basePercent: 0, maxPercent: 0, clientName: "" });

  // Modals state
  const [emailModalClient, setEmailModalClient] = useState(null);
  const [emailForm, setEmailForm] = useState({ to: "", subj: "", body: "" });
  const [emailSaving, setEmailSaving] = useState(false);

  const [showLogModal, setShowLogModal] = useState(false);
  const [showChartRefsModal, setShowChartRefsModal] = useState(false);
  const [showStyleEditorModal, setShowStyleEditorModal] = useState(false);
  const [editingRef, setEditingRef] = useState(null); // { code, range, label, originalCode, isNew }
  const [refSaving, setRefSaving] = useState(false);
  const [refDeletingCode, setRefDeletingCode] = useState(null);
  const [refsModalTab, setRefsModalTab] = useState("tables"); // "tables" | "charts"
  const [copiedChartCode, setCopiedChartCode] = useState("");

  // Overhead expenses modal state
  const [overheadModalClient, setOverheadModalClient] = useState(null);
  const [overheadLoading, setOverheadLoading] = useState(false);
  const [overheadPreviewing, setOverheadPreviewing] = useState(false);
  const [overheadConfirming, setOverheadConfirming] = useState(false);
  const [addingBudgetCategory, setAddingBudgetCategory] = useState(null); // category name or "__ALL__"
  const [overheadError, setOverheadError] = useState("");
  const setOverheadNotice = useCallback((next) => {
    if (!next || !next.text) {
      dismissToast("reporting-overhead");
      return;
    }
    const t = next.type === "error" ? "error" : next.type === "warning" ? "warning" : next.type === "info" ? "info" : "success";
    toast[t](next.text, { id: "reporting-overhead" });
  }, []);
  const [overheadData, setOverheadData] = useState({
    currentMonthFormatted: "",
    leftHeaders: ["Category", "Actual", "Budget", "Variance", "%"],
    leftRows: [],
    rightRows: [],
    rightTotal: null,
    analysis: null
  });

  // Narrative workbench modal state
  const [narrativeModalClient, setNarrativeModalClient] = useState(null);
  const [narrativeLoading, setNarrativeLoading] = useState(false);
  const [narrativeError, setNarrativeError] = useState("");
  const setNarrativeNotice = useCallback((next) => {
    if (!next || !next.text) {
      dismissToast("reporting-narrative");
      return;
    }
    const t = next.type === "error" ? "error" : next.type === "warning" ? "warning" : next.type === "info" ? "info" : "success";
    toast[t](next.text, { id: "reporting-narrative" });
  }, []);
  const [narrativeWorkbench, setNarrativeWorkbench] = useState(null);
  const [activeSlideNumber, setActiveSlideNumber] = useState(null);
  const [generatingSlideNum, setGeneratingSlideNum] = useState(null); // slideNumber or "__ALL__"
  const [batchDraftProgress, setBatchDraftProgress] = useState(null); // { current, total, slideTitle }
  const [narrativeSaving, setNarrativeSaving] = useState(false);
  const [narrativeApplying, setNarrativeApplying] = useState(false);
  const [narrativeDirty, setNarrativeDirty] = useState(false);
  const [zoomedSlidePreview, setZoomedSlidePreview] = useState(null); // { slideNumber, slideTitle, base64 }

  // Report tables & side-by-side chart preview modal state
  const [reportPreviewClient, setReportPreviewClient] = useState(null);
  const [reportPreviewLoading, setReportPreviewLoading] = useState(false);
  const [reportPreviewError, setReportPreviewError] = useState("");
  const [reportPreviewData, setReportPreviewData] = useState(null);
  const [reportPreviewTab, setReportPreviewTab] = useState("charts"); // 'charts' | 'tables'

  useModalEscape(Boolean(emailModalClient), () => setEmailModalClient(null), {
    isSaving: Boolean(emailSaving),
    hasUnsavedChanges: Boolean(
      emailModalClient &&
        (emailForm.to !== (emailModalClient.emailTo || "") ||
          emailForm.subj !== (emailModalClient.emailSubj || "End of month queries") ||
          emailForm.body !== (emailModalClient.emailBody || ""))
    ),
  });
  useModalEscape(Boolean(showLogModal), () => setShowLogModal(false));
  useModalEscape(
    Boolean(showChartRefsModal),
    () => {
      setShowChartRefsModal(false);
      setEditingRef(null);
      setRefsModalTab("tables");
    },
    { isSaving: Boolean(refSaving || refDeletingCode) }
  );
  const editingRefSource = editingRef && !editingRef.isNew
    ? (chartRefs || []).find((r) => r.code === (editingRef.originalCode || editingRef.code))
    : null;
  const isEditingRefDirty = Boolean(
    editingRef &&
      (editingRef.isNew
        ? editingRef.code !== "" || editingRef.range !== "" || (editingRef.label || "") !== ""
        : editingRef.code !== (editingRefSource?.code || "") ||
          editingRef.range !== (editingRefSource?.range || "") ||
          (editingRef.label || "") !== (editingRefSource?.label || ""))
  );
  useModalEscape(Boolean(showChartRefsModal && editingRef), () => setEditingRef(null), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
    isSaving: Boolean(refSaving || refDeletingCode),
    hasUnsavedChanges: isEditingRefDirty,
  });
  useModalEscape(Boolean(overheadModalClient), () => setOverheadModalClient(null), {
    isSaving: Boolean(overheadConfirming || addingBudgetCategory),
  });
  useModalEscape(Boolean(narrativeModalClient), () => setNarrativeModalClient(null), {
    isSaving: Boolean(narrativeSaving || narrativeApplying || generatingSlideNum),
    hasUnsavedChanges: Boolean(narrativeDirty),
  });
  useModalEscape(Boolean(zoomedSlidePreview), () => setZoomedSlidePreview(null), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });
  useModalEscape(Boolean(reportPreviewClient), () => setReportPreviewClient(null));

  // Default report covered month is 1 month prior to the EoM work cycle (e.g. 2026-10 cycle reports on 2026-09)
  const defaultReportMonthKey = useMemo(() => {
    return eomWorkMonthToTargetMonth(eomMonthKey) || eomMonthKey;
  }, [eomMonthKey]);

  const [selectedReportMonthKey, setSelectedReportMonthKey] = useState(defaultReportMonthKey);
  const prevEomMonthRef = useRef(eomMonthKey);
  const overheadPreviewSeqRef = useRef(0);

  // When parent EoM cycle changes, synchronize the default report month
  useEffect(() => {
    if (prevEomMonthRef.current !== eomMonthKey) {
      prevEomMonthRef.current = eomMonthKey;
      setSelectedReportMonthKey(eomWorkMonthToTargetMonth(eomMonthKey) || eomMonthKey);
    }
  }, [eomMonthKey]);

  const reportMonthLabel = useMemo(() => {
    return formatMonthKey(selectedReportMonthKey);
  }, [selectedReportMonthKey]);

  const isOverridden = selectedReportMonthKey !== defaultReportMonthKey;

  // Filter clients by configured deck status
  const configuredCount = useMemo(() => {
    return (clients || []).filter(c => c.hasDeckConfigured || c.folderUrl).length;
  }, [clients]);

  const visibleClients = useMemo(() => {
    if (!showConfiguredOnly) return clients || [];
    return (clients || []).filter(c => c.hasDeckConfigured || c.folderUrl);
  }, [clients, showConfiguredOnly]);

  // Load reporting data
  const loadReqSeqRef = useRef(0);
  const loadReportingData = useCallback(async (preserveSelection = false) => {
    const reqSeq = ++loadReqSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_get_reporting_data",
          eomMonthKey,
          reportMonthKey: selectedReportMonthKey
        })
      });
      const data = await resp.json();
      if (loadReqSeqRef.current !== reqSeq) return;
      if (!data.success) {
        throw new Error(data.error || "Failed to load reporting data");
      }
      setClients(data.clients || []);
      setSystemWebAppUrl(data.systemWebAppUrl || HARDCODED_REPORTING_WEBAPP_URL);
      setChartRefs(data.chartRefs || []);

      // Default: do not check any clients on initial load, but preserve selection after running an action
      if (!preserveSelection) {
        setSelectedClients(new Set());
      }
    } catch (err) {
      if (loadReqSeqRef.current !== reqSeq) return;
      console.error("Error loading reporting data:", err);
      setError(isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
    } finally {
      if (loadReqSeqRef.current === reqSeq) setLoading(false);
    }
  }, [eomMonthKey, selectedReportMonthKey, isAdmin]);

  useEffect(() => {
    loadReportingData(false);
  }, [loadReportingData]);

  // Quick copy report URL to clipboard
  const handleCopyReportUrl = async (clientName, url) => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedClient(clientName);
      setTimeout(() => {
        setCopiedClient(prev => (prev === clientName ? null : prev));
      }, 2000);
    } catch (err) {
      console.error("Failed to copy URL:", err);
    }
  };

  // Toggle single client selection
  const toggleClientSelection = (clientName) => {
    setSelectedClients(prev => {
      const next = new Set(prev);
      if (next.has(clientName)) {
        next.delete(clientName);
      } else {
        next.add(clientName);
      }
      return next;
    });
  };

  // Toggle select all (operates on visible clients)
  const toggleSelectAll = () => {
    const visibleNames = visibleClients.map(c => c.clientName);
    const allVisibleSelected = visibleNames.length > 0 && visibleNames.every(name => selectedClients.has(name));
    if (allVisibleSelected) {
      setSelectedClients(prev => {
        const next = new Set(prev);
        visibleNames.forEach(name => next.delete(name));
        return next;
      });
    } else {
      setSelectedClients(prev => {
        const next = new Set(prev);
        visibleNames.forEach(name => next.add(name));
        return next;
      });
    }
  };

  // Stop / cancel running batch action
  const handleCancelAction = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setActionInProgress(null);
    setStatusMsg({ type: "warning", text: "Task was stopped by user." });
    setRunProgress(prev => prev ? {
      ...prev,
      isRunning: false,
      subStepLabel: "Task stopped by user.",
      stages: prev.stages.map(s => s.status === "running" ? { ...s, status: "cancelled" } : s),
      logs: [...(prev.logs || []), { time: new Date().toLocaleTimeString("en-GB"), text: "Task stopped by user.", type: "warning" }]
    } : null);
    setClientStatuses(prev => {
      const updated = { ...prev };
      Object.keys(updated).forEach(name => {
        if (updated[name]?.status === "running" || updated[name]?.status === "queued") {
          updated[name] = { status: "cancelled", message: "Stopped by user", subDetail: "" };
        }
      });
      return updated;
    });
  };

  // Live timer & sub-step progress interpolator while an action is running
  useEffect(() => {
    if (!actionInProgress) return;
    const interval = setInterval(() => {
      const now = Date.now();
      const stageMeta = activeStageRefsRef.current;

      setRunProgress(prev => {
        if (!prev || !prev.isRunning) return prev;
        const elapsedSec = Math.max(0, Math.floor((now - prev.startedAt) / 1000));
        let nextPercent = prev.overallPercent;
        let nextSubStep = prev.subStepLabel;

        if (stageMeta && (stageMeta.stageIdx === 1 || stageMeta.stageIdx === 2) && stageMeta.refs?.length > 0) {
          const stageElapsedSec = Math.max(0, (now - stageMeta.stageStartMs) / 1000);
          // Estimate ~34s per slides batch pass
          const ratio = Math.min(0.94, stageElapsedSec / 34);
          nextPercent = Math.round(stageMeta.basePercent + (stageMeta.maxPercent - stageMeta.basePercent) * ratio);

          if (stageMeta.stageIdx === 1 && stageElapsedSec < 5) {
            nextSubStep = prev.mode === "GENERATE"
              ? `Creating ${reportMonthLabel} presentation from template & syncing native charts...`
              : `Opening ${reportMonthLabel} presentation & syncing native charts...`;
          } else {
            const effectiveRefElapsed = stageMeta.stageIdx === 1 ? Math.max(0, stageElapsedSec - 5) : stageElapsedSec;
            const refIdx = Math.min(
              stageMeta.refs.length - 1,
              Math.floor((effectiveRefElapsed / 26) * stageMeta.refs.length)
            );
            const activeRef = stageMeta.refs[refIdx];
            if (activeRef) {
              const dimText = activeRef.rowCount && activeRef.colCount ? ` (${activeRef.rowCount}×${activeRef.colCount})` : "";
              nextSubStep = `Updating slide table ${refIdx + 1} of ${stageMeta.refs.length} in batch: ${activeRef.code} — ${activeRef.label || activeRef.range}${dimText}`;
            }
          }
        }

        if (stageMeta?.clientName) {
          setClientStatuses(cs => {
            const curr = cs[stageMeta.clientName];
            if (!curr || curr.status !== "running") return cs;
            return {
              ...cs,
              [stageMeta.clientName]: {
                ...curr,
                percent: nextPercent,
                subDetail: nextSubStep,
                elapsedSec
              }
            };
          });
        }

        return {
          ...prev,
          elapsedSec,
          overallPercent: nextPercent,
          subStepLabel: nextSubStep
        };
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [actionInProgress, reportMonthLabel]);

  // Run Batch Reporting Action (GENERATE | UPDATE | EMAIL) with detailed step-by-step progress
  const handleRunBatchAction = async (mode, overrideClients = null) => {
    const hasOverrideClients = Array.isArray(overrideClients) && overrideClients.length > 0;
    if (!hasOverrideClients && (!selectedClients || selectedClients.size === 0)) {
      setStatusMsg({ type: "error", text: "Please select at least one client to process." });
      return;
    }

    let targetClients = hasOverrideClients
      ? overrideClients
      : clients.filter(c => selectedClients.has(c.clientName));
    if (mode !== "EMAIL" && targetClients.some(c => !c.folderUrl)) {
      const missing = targetClients.filter(c => !c.folderUrl).map(c => c.clientName);
      if (targetClients.length === 1) {
        setStatusMsg({
          type: "error",
          text: `${missing[0]} does not have a management reports folder configured.`
        });
        return;
      }
      if (!window.confirm(`Warning: The following client(s) do not have a Management Reports folder configured:\n- ${missing.join("\n- ")}\n\nDo you want to continue for the remaining clients?`)) {
        return;
      }
      targetClients = targetClients.filter(c => Boolean(c.folderUrl));
      if (targetClients.length === 0) {
        setStatusMsg({
          type: "error",
          text: "No selected clients have a management reports folder configured."
        });
        return;
      }
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setActionInProgress(mode);
    setStatusMsg(null);

    const runStartedAt = Date.now();
    const nowTime = () => new Date().toLocaleTimeString("en-GB");

    const buildInitialStages = (forMode) => {
      if (forMode === "EMAIL") {
        return [
          { id: "draft", title: "Drafting Gmail message", detail: "Creating email draft with client template and signature", status: "pending" },
          { id: "finalize", title: "Finalising & logging", detail: "Updating EoM checklist task and activity log", status: "pending" }
        ];
      }
      return [
        {
          id: "prepare",
          title: "Step 1: Prepare report data",
          detail: `Computing ${reportMonthLabel} report tables and verifying populated ranges`,
          status: "pending"
        },
        {
          id: "batch1",
          title: forMode === "GENERATE"
            ? "Step 2: Create presentation, render charts & sync core tables"
            : "Step 2: Render charts & sync core performance tables",
          detail: "Rendering native charts and updating snapshot, performance & overhead tables",
          status: "pending"
        },
        {
          id: "batch2",
          title: "Step 3: Sync financial forecasts, cashflow & pipeline tables",
          detail: "Updating YTD, FY forecast, targets, cashflow, bookings, pipeline & utilisation tables",
          status: "pending"
        },
        {
          id: "finalize",
          title: "Step 4: Finalising & logging",
          detail: "Recording presentation link and activity log",
          status: "pending"
        }
      ];
    };

    // Set initial client statuses
    const initialStatuses = { ...clientStatuses };
    targetClients.forEach((c, idx) => {
      initialStatuses[c.clientName] = {
        status: idx === 0 ? "running" : "queued",
        message: idx === 0 ? "Starting..." : "Queued",
        subDetail: idx === 0 ? "Preparing report data..." : `Waiting (${idx + 1} of ${targetClients.length})`,
        percent: idx === 0 ? 5 : 0,
        elapsedSec: 0
      };
    });
    setClientStatuses(initialStatuses);

    setRunProgress({
      isRunning: true,
      mode,
      totalClients: targetClients.length,
      currentClientIdx: 0,
      currentClientName: targetClients[0].clientName,
      overallPercent: 5,
      subStepLabel: `Initialising ${mode === "GENERATE" ? "report generation" : (mode === "UPDATE" ? "deck update" : "email drafting")} for ${targetClients[0].clientName}...`,
      startedAt: runStartedAt,
      elapsedSec: 0,
      stages: buildInitialStages(mode),
      logs: [
        {
          time: nowTime(),
          text: `Started ${mode === "GENERATE" ? "Generate new reports" : (mode === "UPDATE" ? "Update existing decks" : "Draft emails")} for ${targetClients.length} client(s) (Report covers: ${reportMonthLabel}).`,
          type: "info"
        }
      ]
    });

    const appendLog = (text, type = "info") => {
      setRunProgress(prev => prev ? {
        ...prev,
        logs: [...(prev.logs || []), { time: nowTime(), text, type }]
      } : prev);
    };

    let successCount = 0;
    let failCount = 0;

    try {
      for (let cIdx = 0; cIdx < targetClients.length; cIdx++) {
        if (controller.signal.aborted) break;
        const client = targetClients[cIdx];
        const clientStartMs = Date.now();
        const stages = buildInitialStages(mode);

        // Helper to update stage status
        const updateStage = (stageIdx, status, detailOverride, overallPct, subStep) => {
          setRunProgress(prev => {
            if (!prev) return prev;
            const nextStages = prev.stages.map((s, idx) => {
              if (idx < stageIdx && s.status !== "done") return { ...s, status: "done" };
              if (idx === stageIdx) return { ...s, status, detail: detailOverride || s.detail };
              return s;
            });
            return {
              ...prev,
              currentClientIdx: cIdx,
              currentClientName: client.clientName,
              overallPercent: overallPct !== undefined ? overallPct : prev.overallPercent,
              subStepLabel: subStep || prev.subStepLabel,
              stages: nextStages
            };
          });
        };

        setRunProgress(prev => prev ? {
          ...prev,
          currentClientIdx: cIdx,
          currentClientName: client.clientName,
          stages
        } : prev);

        try {
          if (mode === "EMAIL") {
            activeStageRefsRef.current = { stageIdx: 0, refs: [], stageStartMs: Date.now(), basePercent: 20, maxPercent: 80, clientName: client.clientName };
            updateStage(0, "running", `Drafting email to ${client.emailTo || "recipient"}...`, 35, `${client.clientName}: Creating Gmail draft...`);
            setClientStatuses(prev => ({
              ...prev,
              [client.clientName]: {
                status: "running",
                message: "Step 1/2: Drafting email",
                subDetail: `Creating draft to ${client.emailTo || "recipient"}...`,
                percent: 35
              }
            }));
            appendLog(`${client.clientName}: Creating Gmail draft (${client.emailSubj || "End of month queries"})...`);

            const resp = await fetch("/api/triage", {
              method: "POST",
              signal: controller.signal,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "eom_run_reporting_action",
                mode: "EMAIL",
                clients: [client],
                eomMonthKey,
                reportMonthKey: selectedReportMonthKey,
                webAppUrlOverride: systemWebAppUrl,
              })
            });
            const data = await resp.json();
            if (!data.success) throw new Error(data.error || "Failed to draft email");
            const cRes = data.results?.[0];
            if (cRes && !cRes.success) throw new Error(cRes.error || "Failed to draft email");

            updateStage(0, "done", "Gmail draft created", 100, `${client.clientName}: Email draft created.`);
            updateStage(1, "done", "EoM checklist updated", 100, `${client.clientName}: Completed.`);

            const clientDur = Math.max(1, Math.round((Date.now() - clientStartMs) / 1000));
            const completedTimeStr = nowTime();
            setClientStatuses(prev => ({
              ...prev,
              [client.clientName]: {
                status: "success",
                message: `Draft created (${clientDur}s)`,
                subDetail: `Recipient: ${client.emailTo}`,
                completedAt: completedTimeStr,
                percent: 100
              }
            }));
            appendLog(`${client.clientName}: Gmail draft created successfully (${clientDur}s).`, "success");
            successCount++;
            continue;
          }

          // ── STAGE 1: PREPARE_MASTER ────────────────────────────────────────────
          activeStageRefsRef.current = { stageIdx: 0, refs: [], stageStartMs: Date.now(), basePercent: 5, maxPercent: 15, clientName: client.clientName };
          updateStage(
            0,
            "running",
            `Preparing ${reportMonthLabel} report data & scanning active table ranges...`,
            10,
            `${client.clientName}: Computing ${reportMonthLabel} report data...`
          );
          setClientStatuses(prev => ({
            ...prev,
            [client.clientName]: {
              status: "running",
              message: "Step 1/4: Preparing report data",
              subDetail: `Computing ${reportMonthLabel} report data...`,
              percent: 10
            }
          }));
          appendLog(`${client.clientName}: Computing ${reportMonthLabel} report data and verifying table ranges...`);

          const prepResp = await fetch("/api/triage", {
            method: "POST",
            signal: controller.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "eom_run_reporting_action",
              step: "PREPARE_MASTER",
              mode,
              clients: [client],
              eomMonthKey,
              reportMonthKey: selectedReportMonthKey,
              webAppUrlOverride: systemWebAppUrl,
            })
          });
          const prepData = await prepResp.json();
          if (!prepData.success) throw new Error(prepData.error || "Report data preparation failed");

          const activeRefs = Array.isArray(prepData.activeChartRefs) && prepData.activeChartRefs.length > 0
            ? prepData.activeChartRefs
            : (chartRefs.length > 0 ? chartRefs : []);

          updateStage(
            0,
            "done",
            `Report date ${prepData.targetDateFormatted} ready (${activeRefs.length} populated table ranges)`,
            15,
            `${client.clientName}: Report data prepared (${activeRefs.length} active table ranges).`
          );
          appendLog(`${client.clientName}: Report data prepared (${prepData.targetDateFormatted}). Found ${activeRefs.length} populated table ranges.`);

          // Split activeRefs into 2 balanced batches so each Slides batch pass completes smoothly
          const midIdx = Math.ceil(activeRefs.length / 2);
          const batch1Refs = activeRefs.slice(0, midIdx);
          const batch2Refs = activeRefs.slice(midIdx);

          const batch1Map = {};
          batch1Refs.forEach(r => { batch1Map[r.code] = r.range; });
          const batch2Map = {};
          batch2Refs.forEach(r => { batch2Map[r.code] = r.range; });

          // ── STAGE 2: SLIDES_BATCH 1 (Charts + Core Performance Tables) ─────────
          activeStageRefsRef.current = {
            stageIdx: 1,
            refs: batch1Refs,
            stageStartMs: Date.now(),
            basePercent: 16,
            maxPercent: 54,
            clientName: client.clientName
          };
          const batch1CodesPreview = batch1Refs.map(r => r.code).join(", ");
          updateStage(
            1,
            "running",
            `Rendering native charts & syncing ${batch1Refs.length} tables (${batch1CodesPreview})`,
            18,
            mode === "GENERATE"
              ? `${client.clientName}: Creating ${reportMonthLabel} presentation from template & syncing charts...`
              : `${client.clientName}: Opening ${reportMonthLabel} presentation & syncing charts...`
          );
          setClientStatuses(prev => ({
            ...prev,
            [client.clientName]: {
              status: "running",
              message: "Step 2/4: Charts & core tables",
              subDetail: `Refreshing charts & syncing ${batch1Refs.length} core tables...`,
              percent: 18
            }
          }));
          appendLog(`${client.clientName}: ${mode === "GENERATE" ? "Creating new deck from template, refreshing" : "Refreshing"} linked charts & syncing ${batch1Refs.length} core tables (${batch1Refs.map(r => r.code).slice(0, 5).join(", ")}${batch1Refs.length > 5 ? "..." : ""})...`);

          const batch1StartMs = Date.now();
          const batch1Resp = await fetch("/api/triage", {
            method: "POST",
            signal: controller.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "eom_run_reporting_action",
              step: "SLIDES_BATCH",
              batchIndex: 0,
              chartMapOverride: batch1Map,
              mode,
              clients: [client],
              eomMonthKey,
              reportMonthKey: selectedReportMonthKey,
              webAppUrlOverride: systemWebAppUrl,
            })
          });
          const batch1Data = await batch1Resp.json();
          if (!batch1Data.success) throw new Error(batch1Data.error || "Failed during slides batch 1");
          const batch1ClientRes = batch1Data.results?.[0];
          if (!batch1ClientRes || !batch1ClientRes.success) {
            throw new Error(batch1ClientRes?.error || "Failed during slides batch 1");
          }

          const batch1Sec = Math.max(1, Math.round((Date.now() - batch1StartMs) / 1000));
          const unmatchedCharts = Array.isArray(batch1ClientRes.unmatchedCharts) ? batch1ClientRes.unmatchedCharts : [];
          const updatedInBatch1 = Array.isArray(batch1ClientRes.tablesUpdated) && batch1ClientRes.tablesUpdated.length > 0
            ? batch1ClientRes.tablesUpdated.map(t => `${t.code} (slide ${t.slideNumber})`).join(", ")
            : `${batch1Refs.length} core table ranges checked`;

          updateStage(
            1,
            "done",
            unmatchedCharts.length > 0
              ? `Charts refreshed (${unmatchedCharts.length} unmatched skipped) & core tables synced in ${batch1Sec}s (${updatedInBatch1})`
              : `Charts refreshed & core tables synced in ${batch1Sec}s (${updatedInBatch1})`,
            55,
            `${client.clientName}: Core tables synced (${batch1Sec}s).`
          );
          appendLog(`${client.clientName}: Linked charts refreshed & core tables synced in ${batch1Sec}s (${batch1ClientRes.reportName || "deck"}).`);
          if (unmatchedCharts.length > 0) {
            const unmatchedSummary = unmatchedCharts
              .map(u => `Slide ${u.slideNumber}${u.slideTitle ? ` ("${u.slideTitle}")` : ""}`)
              .join(", ");
            appendLog(
              `${client.clientName}: Skipped ${unmatchedCharts.length} unmatched chart(s) — ${unmatchedSummary}. Add a [Chart:...] code to speaker notes to link them.`,
              "warning"
            );
          }

          let finalClientRes = batch1ClientRes;

          // ── STAGE 3: SLIDES_BATCH 2 (Forecasts, Cashflow, Bookings, Pipeline & Util) ──
          if (batch2Refs.length > 0) {
            activeStageRefsRef.current = {
              stageIdx: 2,
              refs: batch2Refs,
              stageStartMs: Date.now(),
              basePercent: 56,
              maxPercent: 90,
              clientName: client.clientName
            };
            const batch2CodesPreview = batch2Refs.map(r => r.code).join(", ");
            updateStage(
              2,
              "running",
              `Syncing ${batch2Refs.length} forecast, cashflow & pipeline tables (${batch2CodesPreview})`,
              58,
              `${client.clientName}: Syncing ${batch2Refs[0]?.code || "forecast"} table...`
            );
            setClientStatuses(prev => ({
              ...prev,
              [client.clientName]: {
                status: "running",
                message: "Step 3/4: Forecast & cashflow tables",
                subDetail: `Syncing ${batch2Refs.length} remaining tables...`,
                percent: 58,
                reportUrl: batch1ClientRes.reportUrl || null
              }
            }));
            appendLog(`${client.clientName}: Syncing ${batch2Refs.length} forecast, cashflow, pipeline & utilisation tables (${batch2Refs.map(r => r.code).slice(0, 5).join(", ")}${batch2Refs.length > 5 ? "..." : ""})...`);

            const batch2StartMs = Date.now();
            const batch2Resp = await fetch("/api/triage", {
              method: "POST",
              signal: controller.signal,
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "eom_run_reporting_action",
                step: "SLIDES_BATCH",
                batchIndex: 1,
                chartMapOverride: batch2Map,
                mode,
                clients: [client],
                eomMonthKey,
                reportMonthKey: selectedReportMonthKey,
                webAppUrlOverride: systemWebAppUrl,
              })
            });
            const batch2Data = await batch2Resp.json();
            if (!batch2Data.success) throw new Error(batch2Data.error || "Failed during slides batch 2");
            const batch2ClientRes = batch2Data.results?.[0];
            if (!batch2ClientRes || !batch2ClientRes.success) {
              throw new Error(batch2ClientRes?.error || "Failed during slides batch 2");
            }

            finalClientRes = { ...batch2ClientRes, unmatchedCharts };
            const batch2Sec = Math.max(1, Math.round((Date.now() - batch2StartMs) / 1000));
            const updatedInBatch2 = Array.isArray(batch2ClientRes.tablesUpdated) && batch2ClientRes.tablesUpdated.length > 0
              ? batch2ClientRes.tablesUpdated.map(t => `${t.code} (slide ${t.slideNumber})`).join(", ")
              : `${batch2Refs.length} forecast/cashflow table ranges checked`;

            updateStage(
              2,
              "done",
              `Forecast, cashflow & utilisation tables synced in ${batch2Sec}s (${updatedInBatch2})`,
              92,
              `${client.clientName}: All slide tables synced (${batch2Sec}s).`
            );
            appendLog(`${client.clientName}: Forecast, cashflow & utilisation tables synced in ${batch2Sec}s.`);
          } else {
            updateStage(2, "done", "No additional table batch needed", 92);
          }

          // ── STAGE 4: FINALIZE (ReportsLog & Activity Log) ──────────────────────
          activeStageRefsRef.current = { stageIdx: 3, refs: [], stageStartMs: Date.now(), basePercent: 92, maxPercent: 99, clientName: client.clientName };
          updateStage(
            3,
            "running",
            "Recording presentation link & activity log...",
            95,
            `${client.clientName}: Saving deck link & activity log...`
          );
          setClientStatuses(prev => ({
            ...prev,
            [client.clientName]: {
              status: "running",
              message: "Step 4/4: Finalising & logging",
              subDetail: "Recording presentation link & activity log...",
              percent: 95,
              reportUrl: finalClientRes.reportUrl || null
            }
          }));

          const finResp = await fetch("/api/triage", {
            method: "POST",
            signal: controller.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "eom_run_reporting_action",
              step: "FINALIZE",
              mode,
              clients: [client],
              clientResults: [finalClientRes],
              eomMonthKey,
              reportMonthKey: selectedReportMonthKey,
            })
          });
          const finData = await finResp.json();
          if (!finResp.ok || !finData?.success) {
            throw new Error(finData?.error || "Failed to finalise report log");
          }

          const totalClientSec = Math.max(1, Math.round((Date.now() - clientStartMs) / 1000));
          const completedTimeStr = nowTime();
          updateStage(
            3,
            "done",
            `Logged report (total time: ${totalClientSec}s)`,
            100,
            `${client.clientName}: ${mode === "GENERATE" ? "Report generated" : "Deck updated"} successfully (${totalClientSec}s).`
          );

          setClientStatuses(prev => ({
            ...prev,
            [client.clientName]: {
              status: "success",
              message: mode === "GENERATE" ? `Report generated (${totalClientSec}s)` : `Deck updated (${totalClientSec}s)`,
              subDetail: unmatchedCharts.length > 0
                ? `${finalClientRes.reportName || reportMonthLabel} · ${unmatchedCharts.length} unmatched chart(s)`
                : (finalClientRes.reportName || reportMonthLabel),
              completedAt: completedTimeStr,
              percent: 100,
              reportUrl: finalClientRes.reportUrl || null
            }
          }));

          appendLog(`${client.clientName}: ${mode === "GENERATE" ? "Report generated" : "Deck updated"} successfully in ${totalClientSec}s (${finalClientRes.reportName || "presentation"}).`, "success");
          successCount++;
        } catch (clientErr) {
          if (clientErr.name === "AbortError" || controller.signal.aborted) {
            throw clientErr;
          }
          console.error(`Error processing ${client.clientName}:`, clientErr);
          failCount++;
          const failedTimeStr = nowTime();
          setRunProgress(prev => prev ? {
            ...prev,
            stages: prev.stages.map(s => s.status === "running" ? { ...s, status: "error", detail: clientErr.message } : s),
            subStepLabel: `${client.clientName}: Error — ${clientErr.message}`
          } : prev);
          setClientStatuses(prev => ({
            ...prev,
            [client.clientName]: {
              status: "error",
              message: "Error",
              subDetail: clientErr.message,
              completedAt: failedTimeStr,
              percent: 0
            }
          }));
          appendLog(`${client.clientName}: Error — ${clientErr.message}`, "error");
        }
      }

      if (!controller.signal.aborted) {
        const totalSec = Math.max(1, Math.round((Date.now() - runStartedAt) / 1000));
        setRunProgress(prev => prev ? {
          ...prev,
          isRunning: false,
          overallPercent: 100,
          elapsedSec: totalSec,
          subStepLabel: failCount === 0
            ? `Completed ${successCount} client(s) in ${totalSec}s.`
            : `Completed with ${successCount} succeeded and ${failCount} failed (${totalSec}s).`
        } : null);

        if (failCount === 0) {
          setStatusMsg({
            type: "success",
            text: mode === "GENERATE"
              ? `Successfully generated ${successCount} report(s) in ${totalSec}s.`
              : (mode === "UPDATE"
                ? `Successfully updated ${successCount} deck(s) in ${totalSec}s.`
                : `Successfully drafted ${successCount} email(s) in Gmail.`)
          });
        } else {
          setStatusMsg({
            type: "error",
            text: `Finished with ${successCount} succeeded and ${failCount} failed. Check the progress log below for details.`
          });
        }

        // Reload fresh state to pull new report URLs and logs, preserving selected checkboxes
        loadReportingData(true);
      }
    } catch (err) {
      if (err.name === "AbortError" || controller.signal.aborted) {
        console.log("Reporting action cancelled by user.");
        return;
      }
      console.error("Batch reporting action error:", err);
      setStatusMsg({ type: "error", text: err.message });
      setRunProgress(prev => prev ? { ...prev, isRunning: false, subStepLabel: `Error: ${err.message}` } : null);
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      activeStageRefsRef.current = { stageIdx: 0, refs: [], stageStartMs: 0, basePercent: 0, maxPercent: 0, clientName: "" };
      setActionInProgress(null);
    }
  };

  // Open Email Template Modal
  const openEmailModal = (client) => {
    setEmailModalClient(client);
    setEmailForm({
      to: client.emailTo || "",
      subj: client.emailSubj || "End of month queries",
      body: client.emailBody || ""
    });
  };

  // Save Email Template
  const handleSaveEmailTemplate = async () => {
    if (!emailModalClient) return;
    setEmailSaving(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_save_reporting_config",
          clientName: emailModalClient.clientName,
          emailTo: emailForm.to,
          emailSubj: emailForm.subj,
          emailBody: emailForm.body,
        })
      });
      const data = await resp.json();
      if (!data.success) throw new Error(data.error || "Failed to save template");

      // Update local client object
      setClients(prev => prev.map(c => c.clientName === emailModalClient.clientName ? {
        ...c,
        emailTo: emailForm.to,
        emailSubj: emailForm.subj,
        emailBody: emailForm.body
      } : c));

      setEmailModalClient(null);
      setStatusMsg({ type: "success", text: `Email template for ${emailModalClient.clientName} saved.` });
    } catch (err) {
      alert(`Error saving email template: ${err.message}`);
    } finally {
      setEmailSaving(false);
    }
  };

  // Save (Create or Update) Chart Reference
  const handleSaveChartRef = async () => {
    if (!editingRef || !editingRef.code.trim() || !editingRef.range.trim()) {
      alert("Both speaker notes code and cell range are required.");
      return;
    }
    setRefSaving(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_save_chart_ref",
          code: editingRef.code.trim(),
          range: editingRef.range.trim(),
          label: editingRef.label?.trim() || "",
          originalCode: editingRef.originalCode || null
        })
      });
      const data = await resp.json();
      if (!data.success) throw new Error(data.error || "Failed to save chart reference");

      const savedRef = data.chartRef;
      setChartRefs(prev => {
        const lookup = editingRef.originalCode || savedRef.code;
        const exists = prev.some(r => r.code === lookup);
        if (exists) {
          return prev.map(r => r.code === lookup ? savedRef : r);
        }
        return [...prev, savedRef];
      });

      setEditingRef(null);
      setStatusMsg({ type: "success", text: data.message || `Reference ${savedRef.code} saved.` });
    } catch (err) {
      alert(`Error saving chart reference: ${err.message}`);
    } finally {
      setRefSaving(false);
    }
  };

  // Delete Chart Reference
  const handleDeleteChartRef = async (code) => {
    if (!window.confirm(`Are you sure you want to delete reference ${code}?`)) {
      return;
    }
    setRefDeletingCode(code);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_delete_chart_ref",
          code
        })
      });
      const data = await resp.json();
      if (!data.success) throw new Error(data.error || "Failed to delete chart reference");

      setChartRefs(prev => prev.filter(r => r.code !== code));
      if (editingRef?.originalCode === code || editingRef?.code === code) {
        setEditingRef(null);
      }
      setStatusMsg({ type: "success", text: data.message || `Reference ${code} deleted.` });
    } catch (err) {
      alert(`Error deleting chart reference: ${err.message}`);
    } finally {
      setRefDeletingCode(null);
    }
  };

  // ── OVERHEAD EXPENSES HANDLERS ──────────────────────────────────────────────
  const openOverheadModal = async (client) => {
    setOverheadModalClient(client);
    setOverheadLoading(true);
    setOverheadError("");
    setOverheadNotice(null);
    setOverheadData({
      currentMonthFormatted: "",
      leftHeaders: ["Category", "Actual", "Budget", "Variance", "%"],
      leftRows: [],
      rightRows: [],
      rightTotal: null,
      analysis: null
    });

    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_get_overhead_expenses",
          ...(client.clientId ? { clientId: client.clientId } : {}),
          clientName: client.clientName,
          reportMonthKey: selectedReportMonthKey
        })
      });
      const data = await resp.json();
      if (!data.success) throw new Error(data.error || "Failed to load overhead expenses");

      setOverheadData({
        currentMonthFormatted: data.currentMonthFormatted || reportMonthLabel,
        leftHeaders: data.leftHeaders || ["Category", "Actual", "Budget", "Variance", "%"],
        leftRows: data.leftRows || [],
        rightRows: data.rightRows || [],
        rightTotal: data.rightTotal || null,
        analysis: data.analysis || null
      });
    } catch (err) {
      console.error("Error loading overhead expenses:", err);
      setOverheadError(isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
    } finally {
      setOverheadLoading(false);
    }
  };

  const applyLeftRowsAndServerPreview = async (nextLeftRows) => {
    const seq = ++overheadPreviewSeqRef.current;
    setOverheadData(prev => ({
      ...prev,
      leftRows: nextLeftRows
    }));
    setOverheadPreviewing(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_preview_overhead_expenses",
          leftRows: nextLeftRows
        })
      });
      const data = await resp.json();
      if (seq !== overheadPreviewSeqRef.current) return;
      if (!data.success) throw new Error(data.error || "Failed to update preview");

      setOverheadData(prev => ({
        ...prev,
        leftRows: nextLeftRows,
        rightRows: data.rightRows || [],
        rightTotal: data.rightTotal || null,
        analysis: data.analysis || null
      }));
    } catch (err) {
      if (seq !== overheadPreviewSeqRef.current) return;
      console.error("Error updating overhead preview:", err);
      setOverheadError(isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
    } finally {
      if (seq === overheadPreviewSeqRef.current) {
        setOverheadPreviewing(false);
      }
    }
  };

  const getOverheadRowKey_ = (item) =>
    item?.outgoingItemUuid ||
    item?.id ||
    (item?.sheetRow !== null && item?.sheetRow !== undefined
      ? `row:${item.sheetRow}`
      : `cat:${String(item?.category || "").trim().toLowerCase()}`);

  const handleToggleOverheadRow = (rowOrKey) => {
    const targetKey = typeof rowOrKey === "object" && rowOrKey !== null
      ? getOverheadRowKey_(rowOrKey)
      : rowOrKey;
    const nextLeftRows = (overheadData.leftRows || []).map(r => {
      if (!r.isTotalRow && (getOverheadRowKey_(r) === targetKey || (typeof targetKey === "number" && r.sheetRow === targetKey))) {
        return { ...r, checked: !r.checked };
      }
      return r;
    });
    applyLeftRowsAndServerPreview(nextLeftRows);
  };

  const handleApplySuggestedOverheadItems = () => {
    const analysis = overheadData.analysis;
    if (!analysis || !Array.isArray(analysis.suggestedItems) || analysis.suggestedItems.length === 0) return;
    const targetKeys = new Set(analysis.suggestedItems.map(item => getOverheadRowKey_(item)));
    const shouldCheck = analysis.suggestionDirection !== "uncheck";

    const nextLeftRows = (overheadData.leftRows || []).map(r => {
      if (targetKeys.has(getOverheadRowKey_(r)) && !r.isTotalRow) {
        return { ...r, checked: shouldCheck };
      }
      return r;
    });
    applyLeftRowsAndServerPreview(nextLeftRows);
  };

  const handleUncheckDeliveryOverheadItems = () => {
    const nextLeftRows = (overheadData.leftRows || []).map(r => {
      if (r.isDelivery && !r.isTotalRow && r.checked) {
        return { ...r, checked: false };
      }
      return r;
    });
    applyLeftRowsAndServerPreview(nextLeftRows);
  };

  const buildOverheadCheckboxPayloads = (rows = []) => {
    const checkboxOverrides = {};
    const checkedCategoriesByName = {};
    (rows || []).forEach(r => {
      if (r.isTotalRow) return;
      const val = Boolean(r.checked);
      if (r.sheetRow !== undefined && r.sheetRow !== null) {
        checkboxOverrides[r.sheetRow] = val;
      }
      const anchorKey = String(r.categoryAnchorKey || r.category || "").trim();
      if (anchorKey) {
        checkedCategoriesByName[anchorKey] = val;
      }
    });
    return { checkboxOverrides, checkedCategoriesByName };
  };

  const handleAddZeroBudgetCategories = async (categoriesToAdd) => {
    if (!overheadModalClient) return;
    const list = Array.isArray(categoriesToAdd) ? categoriesToAdd.filter(Boolean) : [categoriesToAdd].filter(Boolean);
    if (list.length === 0) return;

    const busyKey = list.length > 1 ? "__ALL__" : list[0];
    setAddingBudgetCategory(busyKey);
    setOverheadError("");
    setOverheadNotice(null);

    try {
      const { checkboxOverrides, checkedCategoriesByName } = buildOverheadCheckboxPayloads(overheadData.leftRows);

      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_add_zero_budget_category",
          ...(overheadModalClient.clientId ? { clientId: overheadModalClient.clientId } : {}),
          clientName: overheadModalClient.clientName,
          reportMonthKey: selectedReportMonthKey,
          categories: list,
          checkboxOverrides,
          checkedCategoriesByName,
        })
      });
      const data = await resp.json();
      if (!data.success) throw new Error(data.error || "Failed to add £0 budget category");

      setOverheadData({
        currentMonthFormatted: data.currentMonthFormatted || overheadData.currentMonthFormatted,
        leftHeaders: data.leftHeaders || overheadData.leftHeaders,
        leftRows: data.leftRows || [],
        rightRows: data.rightRows || [],
        rightTotal: data.rightTotal || null,
        analysis: data.analysis || null
      });
      setOverheadNotice({
        type: "success",
        text: data.message || `Added £0 budget category (${list.join(", ")}).`
      });
    } catch (err) {
      console.error("Error adding £0 budget category:", err);
      setOverheadError(isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
    } finally {
      setAddingBudgetCategory(null);
    }
  };

  const handleConfirmOverheadExpenses = async () => {
    if (!overheadModalClient) return;
    setOverheadConfirming(true);
    setOverheadError("");
    setOverheadNotice(null);

    try {
      const { checkboxOverrides, checkedCategoriesByName } = buildOverheadCheckboxPayloads(overheadData.leftRows);

      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_confirm_overhead_expenses",
          ...(overheadModalClient.clientId ? { clientId: overheadModalClient.clientId } : {}),
          clientName: overheadModalClient.clientName,
          reportMonthKey: selectedReportMonthKey,
          checkboxOverrides,
          checkedCategoriesByName,
        })
      });
      const data = await resp.json();
      if (!data.success) throw new Error(data.error || "Failed to confirm overhead expenses");

      const confirmedMonthKey = data.reportMonthKey || selectedReportMonthKey;
      const confirmedAt = data.finalisedAt || new Date().toISOString();

      setClients(prev => prev.map(c => {
        if (c.clientName !== overheadModalClient.clientName) return c;
        const nextMap = {
          ...(c.overheadFinalisedByMonth || {}),
          ...(data.overheadFinalisedByMonth || {}),
          [confirmedMonthKey]: confirmedAt
        };
        return {
          ...c,
          overheadFinalisedByMonth: nextMap,
          overheadFinalisedAt: nextMap[selectedReportMonthKey] || confirmedAt,
          isOverheadFinalised: Boolean(nextMap[selectedReportMonthKey])
        };
      }));

      setOverheadData({
        currentMonthFormatted: data.currentMonthFormatted || overheadData.currentMonthFormatted,
        leftHeaders: data.leftHeaders || overheadData.leftHeaders,
        leftRows: data.leftRows || [],
        rightRows: data.rightRows || [],
        rightTotal: data.rightTotal || null,
        analysis: data.analysis || null
      });
      setStatusMsg({
        type: "success",
        text: data.message || `Saved overhead expense selections for ${overheadModalClient.clientName}.`
      });
      setOverheadModalClient(null);
    } catch (err) {
      console.error("Error confirming overhead expenses:", err);
      setOverheadError(isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
    } finally {
      setOverheadConfirming(false);
    }
  };

  // ── NARRATIVE WORKBENCH HANDLERS ────────────────────────────────────────────
  const updateClientNarrativeBadge = useCallback((clientName, monthKey, statusInfo) => {
    setClients(prev => prev.map(c => {
      if (c.clientName !== clientName) return c;
      const nextByMonth = {
        ...(c.narrativeStatusByMonth || {}),
        [monthKey]: statusInfo
      };
      return {
        ...c,
        narrativeStatusByMonth: nextByMonth,
        narrativeStatusForMonth: monthKey === selectedReportMonthKey ? statusInfo : c.narrativeStatusForMonth
      };
    }));
  }, [selectedReportMonthKey]);

  const openNarrativeModal = async (client, forceRefresh = false) => {
    if (!client) return;
    setNarrativeModalClient(client);
    setNarrativeLoading(true);
    setNarrativeError("");
    setNarrativeNotice(null);
    if (!forceRefresh) {
      setNarrativeWorkbench(null);
      setActiveSlideNumber(null);
    }
    setNarrativeDirty(false);

    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_get_narrative_workbench",
          clientName: client.clientName,
          reportMonthKey: selectedReportMonthKey,
          folderUrl: client.folderUrl || "",
          ...(client.clientId ? { clientId: client.clientId } : {}),
          forceRefresh: Boolean(forceRefresh)
        })
      });
      const data = await parseJsonResponseSafely_(resp);
      if (!data.success) throw new Error(data.error || "Failed to load narrative workbench");

      setNarrativeWorkbench(data);
      if (Array.isArray(data.slides) && data.slides.length > 0) {
        if (!forceRefresh || !activeSlideNumber) {
          setActiveSlideNumber(data.slides[0].slideNumber);
        }
      }
      if (forceRefresh) {
        setNarrativeNotice({
          type: "success",
          text: "Reloaded latest slide data and previews from Google Slides."
        });
      }
    } catch (err) {
      console.error("Error loading narrative workbench:", err);
      setNarrativeError(isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
    } finally {
      setNarrativeLoading(false);
    }
  };

  const handleUpdateSlideLocalField = (slideNumber, field, value) => {
    const cleanValue = field === "draftText" && typeof value === "string"
      ? value.replace(/\s*\u2014\s*/g, " - ")
      : value;
    setNarrativeWorkbench(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        slides: (prev.slides || []).map(s => {
          if (s.slideNumber !== slideNumber) return s;
          const hasText = field === "draftText"
            ? Boolean(String(cleanValue || "").trim())
            : Boolean(String(s.draftText || "").trim());
          const nextStatus = field === "draftText" && hasText
            ? "drafted"
            : s.status;
          return {
            ...s,
            [field]: cleanValue,
            status: nextStatus,
            isUneditedClone: field === "draftText" && hasText ? false : s.isUneditedClone
          };
        })
      };
    });
    if (field === "draftText" || field === "steerText" || field === "hasFlag") {
      setNarrativeDirty(true);
    }
  };

  /**
   * Safely parses JSON response from API routes, providing clean error messages if HTML or non-JSON is returned (e.g. HTTP 413, 502, 504).
   */
  const parseJsonResponseSafely_ = async (resp) => {
    const text = await resp.text();
    try {
      return JSON.parse(text);
    } catch (_) {
      const cleanSnippet = text.slice(0, 160).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
      throw new Error(`Server returned HTTP ${resp.status} (${cleanSnippet || resp.statusText || "non-JSON"}).`);
    }
  };

  /**
   * Strips heavy binary data (base64 slide previews and chart images) from non-target slides
   * before sending to /api/triage to prevent HTTP 413 (Request Entity Too Large).
   * Only the target slide retains its preview image (or chart images).
   */
  const prepareSlidesForGenerationPayload_ = (allSlides, targetSlideNumber) => {
    if (!Array.isArray(allSlides)) return [];
    const targetNum = Number(targetSlideNumber);
    return allSlides.map(s => {
      const isTarget = Number(s.slideNumber) === targetNum;
      if (isTarget) {
        return {
          slideNumber: s.slideNumber,
          pageId: s.pageId || "",
          slideTitle: s.slideTitle,
          chartCode: s.chartCode,
          hasFlag: Boolean(s.hasFlag),
          isTakeawaysSlide: Boolean(s.isTakeawaysSlide),
          isOverheadsSlide: Boolean(s.isOverheadsSlide),
          tables: s.tables,
          slideTransactions: s.slideTransactions,
          previousNarratives: s.previousNarratives,
          deckText: s.deckText,
          draftText: s.draftText,
          steerText: s.steerText,
          // If slidePreviewBase64 exists, omit chartImages to avoid duplicate large base64 payload
          slidePreviewBase64: s.slidePreviewBase64 || "",
          chartImages: s.slidePreviewBase64 ? [] : (s.chartImages || []).slice(0, 2)
        };
      }
      // Non-target slides: lightweight summary only for takeaways slide context
      return {
        slideNumber: s.slideNumber,
        slideTitle: s.slideTitle,
        chartCode: s.chartCode,
        hasFlag: Boolean(s.hasFlag),
        isTakeawaysSlide: Boolean(s.isTakeawaysSlide),
        isOverheadsSlide: Boolean(s.isOverheadsSlide),
        deckText: s.deckText,
        draftText: s.draftText,
        tables: (s.tables || []).slice(0, 1).map(tbl => (tbl || []).slice(0, 10))
      };
    });
  };

  const handleToggleSlideFlag = (slideNumber, e) => {
    if (e && e.stopPropagation) e.stopPropagation();
    setNarrativeWorkbench(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        slides: (prev.slides || []).map(s =>
          s.slideNumber === slideNumber ? { ...s, hasFlag: !s.hasFlag } : s
        )
      };
    });
    setNarrativeDirty(true);
  };

  const handleDraftSingleSlide = async (slideNumber, mode = "single") => {
    if (!narrativeWorkbench || !narrativeModalClient) return;
    const targetSlide = (narrativeWorkbench.slides || []).find(s => s.slideNumber === slideNumber);
    if (!targetSlide) return;

    setGeneratingSlideNum(slideNumber);
    setNarrativeError("");
    setNarrativeNotice(null);

    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_generate_narrative",
          mode,
          clientName: narrativeWorkbench.clientName,
          reportMonthKey: narrativeWorkbench.reportMonthKey,
          presentationId: narrativeWorkbench.presentationId,
          slideNumber,
          steerText: targetSlide.steerText || "",
          slides: prepareSlidesForGenerationPayload_(narrativeWorkbench.slides, slideNumber),
          snapshotContext: narrativeWorkbench.snapshotContext,
          overheadMismatchWarning: narrativeWorkbench.overheadMismatchWarning,
        })
      });
      const data = await parseJsonResponseSafely_(resp);
      if (!data.success) throw new Error(data.error || "Failed to generate slide narrative");

      setNarrativeWorkbench(prev => {
        if (!prev) return prev;
        const nextSlides = (prev.slides || []).map(s =>
          s.slideNumber === slideNumber
            ? { ...s, draftText: data.generatedText, status: "drafted", isUneditedClone: false }
            : s
        );
        const draftedCount = nextSlides.filter(s => s.draftText && s.draftText.trim() && !s.isUneditedClone).length;
        updateClientNarrativeBadge(prev.clientName, prev.reportMonthKey, {
          status: "drafted",
          draftedCount,
          totalSlides: nextSlides.length,
          updatedAt: data.updatedAt || new Date().toISOString()
        });
        return {
          ...prev,
          overallStatus: "drafted",
          updatedAt: data.updatedAt,
          slides: nextSlides
        };
      });

      setNarrativeNotice({
        type: "success",
        text: mode === "shorten"
          ? `Shortened narrative for slide ${slideNumber} (${targetSlide.slideTitle}).`
          : `Drafted narrative for slide ${slideNumber} (${targetSlide.slideTitle}).`
      });
    } catch (err) {
      console.error("Error generating slide narrative:", err);
      setNarrativeError(isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
    } finally {
      setGeneratingSlideNum(null);
    }
  };

  const handleDraftAllSlides = async () => {
    if (!narrativeWorkbench || !narrativeModalClient) return;
    const allSlides = narrativeWorkbench.slides || [];
    if (allSlides.length === 0) return;

    setGeneratingSlideNum("__ALL__");
    setNarrativeError("");
    setNarrativeNotice(null);

    // Draft detail slides before key takeaways slides so takeaways can summarise all slide commentary
    const orderedQueue = [...allSlides].sort(
      (a, b) =>
        Number(Boolean(a.isTakeawaysSlide)) - Number(Boolean(b.isTakeawaysSlide)) ||
        Number(a.slideNumber) - Number(b.slideNumber)
    );

    let workingSlides = [...allSlides];
    let completed = 0;

    try {
      for (const slide of orderedQueue) {
        completed++;
        setBatchDraftProgress({
          current: completed,
          total: orderedQueue.length,
          slideNumber: slide.slideNumber,
          slideTitle: slide.slideTitle
        });
        // Do not force active slide change here so the user remains on their currently viewed slide

        const resp = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "eom_generate_narrative",
            mode: "single",
            clientName: narrativeWorkbench.clientName,
            reportMonthKey: narrativeWorkbench.reportMonthKey,
            presentationId: narrativeWorkbench.presentationId,
            slideNumber: slide.slideNumber,
            steerText: slide.steerText || "",
            slides: prepareSlidesForGenerationPayload_(workingSlides, slide.slideNumber),
            snapshotContext: narrativeWorkbench.snapshotContext,
            overheadMismatchWarning: narrativeWorkbench.overheadMismatchWarning,
          })
        });
        const data = await parseJsonResponseSafely_(resp);
        if (!data.success) throw new Error(data.error || `Failed on slide ${slide.slideNumber}`);

        workingSlides = workingSlides.map(s =>
          s.slideNumber === slide.slideNumber
            ? { ...s, draftText: data.generatedText, status: "drafted", isUneditedClone: false }
            : s
        );

        setNarrativeWorkbench(prev => prev ? {
          ...prev,
          overallStatus: "drafted",
          updatedAt: data.updatedAt,
          slides: workingSlides
        } : prev);
      }

      // Do not force active slide change so the user's active view is preserved

      const draftedCount = workingSlides.filter(s => s.draftText && s.draftText.trim() && !s.isUneditedClone).length;
      updateClientNarrativeBadge(narrativeWorkbench.clientName, narrativeWorkbench.reportMonthKey, {
        status: "drafted",
        draftedCount,
        totalSlides: workingSlides.length,
        updatedAt: new Date().toISOString()
      });

      setNarrativeDirty(false);
      setNarrativeNotice({
        type: "success",
        text: `Drafted all ${orderedQueue.length} narrative slides in deck order.`
      });
    } catch (err) {
      console.error("Error batch drafting narrative:", err);
      setNarrativeError(isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
    } finally {
      setGeneratingSlideNum(null);
      setBatchDraftProgress(null);
    }
  };

  const handleSaveNarrativeDrafts = async () => {
    if (!narrativeWorkbench) return;
    setNarrativeSaving(true);
    setNarrativeError("");
    setNarrativeNotice(null);

    try {
      const draftsMap = {};
      (narrativeWorkbench.slides || []).forEach(s => {
        const hasDraftText = Boolean(s.draftText && s.draftText.trim());
        const flagChanged = Boolean(s.hasFlag) !== Boolean(s.deckHasFlag);
        if (hasDraftText || flagChanged || s.steerText) {
          draftsMap[s.slideNumber] = {
            slideNumber: s.slideNumber,
            slideTitle: s.slideTitle,
            chartCode: s.chartCode || "",
            text: s.draftText || "",
            steerText: s.steerText || "",
            hasFlag: Boolean(s.hasFlag),
            status: hasDraftText ? (s.status === "applied" ? "applied" : "drafted") : s.status
          };
        }
      });

      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_save_narrative_draft",
          clientName: narrativeWorkbench.clientName,
          reportMonthKey: narrativeWorkbench.reportMonthKey,
          presentationId: narrativeWorkbench.presentationId,
          draftsMap,
          totalNarrativeSlides: (narrativeWorkbench.slides || []).length
        })
      });
      const data = await parseJsonResponseSafely_(resp);
      if (!data.success) throw new Error(data.error || "Failed to save narrative drafts");

      const draftedCount = (narrativeWorkbench.slides || []).filter(s => Boolean(s.draftText && s.draftText.trim())).length;
      updateClientNarrativeBadge(narrativeWorkbench.clientName, narrativeWorkbench.reportMonthKey, {
        status: data.status || "drafted",
        draftedCount,
        totalSlides: (narrativeWorkbench.slides || []).length,
        updatedAt: data.updatedAt || new Date().toISOString()
      });

      setNarrativeDirty(false);
      setNarrativeNotice({
        type: "success",
        text: `Saved narrative drafts and flag settings for ${narrativeWorkbench.clientName}.`
      });
    } catch (err) {
      console.error("Error saving narrative drafts:", err);
      setNarrativeError(isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
    } finally {
      setNarrativeSaving(false);
    }
  };

  const handleApplyNarrativeToDeck = async (onlySlideNumber = null) => {
    if (!narrativeWorkbench || !narrativeModalClient) return;
    const slidesToPush = (narrativeWorkbench.slides || []).filter(s => {
      const hasNewText = Boolean(s.draftText && s.draftText.trim());
      const hasFlagChange = Boolean(s.hasFlag) !== Boolean(s.deckHasFlag);
      if (onlySlideNumber !== null) {
        return s.slideNumber === onlySlideNumber && (hasNewText || hasFlagChange);
      }
      return hasNewText || hasFlagChange;
    });

    if (slidesToPush.length === 0) {
      setNarrativeError("No drafted slide narrative or red flag changes to apply. Draft or edit at least one slide first.");
      return;
    }

    setNarrativeApplying(true);
    setNarrativeError("");
    setNarrativeNotice(null);

    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_apply_narrative_to_deck",
          clientName: narrativeWorkbench.clientName,
          reportMonthKey: narrativeWorkbench.reportMonthKey,
          presentationId: narrativeWorkbench.presentationId,
          donorPresentationId: narrativeWorkbench.donorPresentationId || "",
          folderUrl: narrativeWorkbench.folderUrl || narrativeModalClient.folderUrl || "",
          webAppUrl: narrativeModalClient.webAppUrl || systemWebAppUrl || "",
          totalNarrativeSlides: (narrativeWorkbench.slides || []).length,
          slideUpdates: slidesToPush.map(s => ({
            slideNumber: s.slideNumber,
            pageId: s.pageId || "",
            shapeName: s.shapeName || "",
            newText: s.draftText && s.draftText.trim() ? s.draftText : "",
            hasFlag: Boolean(s.hasFlag),
            isTakeawaysSlide: Boolean(s.isTakeawaysSlide),
            slideTitle: s.slideTitle,
            chartCode: s.chartCode || ""
          }))
        })
      });
      const data = await parseJsonResponseSafely_(resp);
      if (!data.success) throw new Error(data.error || "Failed to apply narrative to presentation");

      const updatedSlideNums = new Set(slidesToPush.map(s => s.slideNumber));
      const updatedPreviews = data.updatedPreviewsBySlide || {};
      setNarrativeWorkbench(prev => {
        if (!prev) return prev;
        const nextSlides = (prev.slides || []).map(s =>
          updatedSlideNums.has(s.slideNumber)
            ? {
              ...s,
              deckText: s.draftText && s.draftText.trim() ? s.draftText : s.deckText,
              deckHasFlag: Boolean(s.hasFlag),
              status: s.draftText && s.draftText.trim() ? "applied" : s.status,
              isUneditedClone: s.draftText && s.draftText.trim() ? false : s.isUneditedClone,
              slidePreviewBase64: updatedPreviews[s.slideNumber] || s.slidePreviewBase64
            }
            : s
        );
        const appliedOrDraftedCount = nextSlides.filter(s => Boolean(s.draftText && s.draftText.trim())).length;
        updateClientNarrativeBadge(prev.clientName, prev.reportMonthKey, {
          status: "applied",
          draftedCount: appliedOrDraftedCount,
          totalSlides: nextSlides.length,
          updatedAt: data.updatedAt || new Date().toISOString()
        });
        return {
          ...prev,
          overallStatus: "applied",
          updatedAt: data.updatedAt,
          slides: nextSlides
        };
      });

      setNarrativeDirty(false);
      setNarrativeNotice({
        type: "success",
        text: onlySlideNumber !== null
          ? `Applied narrative & flag settings to slide ${onlySlideNumber} in Google Slides presentation.`
          : `Applied narrative & flag settings across ${data.updatedCount || slidesToPush.length} slides in Google Slides presentation.`
      });
    } catch (err) {
      console.error("Error applying narrative to deck:", err);
      setNarrativeError(isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
    } finally {
      setNarrativeApplying(false);
    }
  };

  // Open report tables & side-by-side charts preview modal
  const openReportPreviewModal = async (client) => {
    setReportPreviewClient(client);
    setReportPreviewLoading(true);
    setReportPreviewError("");
    setReportPreviewData(null);
    setReportPreviewTab("charts");
    const activeReportEntry = (client.reportHistory || []).find(h => h.month === selectedReportMonthKey) || client.latestReport || null;
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_preview_mgmt_report",
          ...(client.clientId ? { clientId: client.clientId } : {}),
          clientName: client.clientName,
          reportMonthKey: selectedReportMonthKey,
          reportUrl: activeReportEntry?.reportUrl || ""
        })
      });
      const data = await resp.json();
      if (!data.success) throw new Error(data.error || "Failed to load report preview");
      setReportPreviewData(data);
    } catch (err) {
      setReportPreviewError(isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
    } finally {
      setReportPreviewLoading(false);
    }
  };

  if (!isAdmin) {
    return (
      <div style={{ padding: "40px 20px", textAlign: "center", color: "#64748b" }}>
        <p style={{ fontSize: "16px", fontWeight: "600", color: "#0f172a" }}>Admin access required</p>
        <p style={{ fontSize: "13px" }}>The reporting control section is restricted to administrators.</p>
      </div>
    );
  }

  return (
    <ReportingTabSurfaceSection
      FlagIcon={FlagIcon}
      actionInProgress={actionInProgress}
      activeSlideNumber={activeSlideNumber}
      addingBudgetCategory={addingBudgetCategory}
      batchDraftProgress={batchDraftProgress}
      chartRefs={chartRefs}
      clientStatuses={clientStatuses}
      clients={clients}
      configuredCount={configuredCount}
      copiedChartCode={copiedChartCode}
      copiedClient={copiedClient}
      defaultReportMonthKey={defaultReportMonthKey}
      editingRef={editingRef}
      emailForm={emailForm}
      emailModalClient={emailModalClient}
      emailSaving={emailSaving}
      error={error}
      formatMonthKey={formatMonthKey}
      generatingSlideNum={generatingSlideNum}
      handleAddZeroBudgetCategories={handleAddZeroBudgetCategories}
      handleApplyNarrativeToDeck={handleApplyNarrativeToDeck}
      handleApplySuggestedOverheadItems={handleApplySuggestedOverheadItems}
      handleCancelAction={handleCancelAction}
      handleConfirmOverheadExpenses={handleConfirmOverheadExpenses}
      handleCopyReportUrl={handleCopyReportUrl}
      handleDeleteChartRef={handleDeleteChartRef}
      handleDraftAllSlides={handleDraftAllSlides}
      handleDraftSingleSlide={handleDraftSingleSlide}
      handleRunBatchAction={handleRunBatchAction}
      handleSaveChartRef={handleSaveChartRef}
      handleSaveEmailTemplate={handleSaveEmailTemplate}
      handleSaveNarrativeDrafts={handleSaveNarrativeDrafts}
      handleToggleOverheadRow={handleToggleOverheadRow}
      handleToggleSlideFlag={handleToggleSlideFlag}
      handleUncheckDeliveryOverheadItems={handleUncheckDeliveryOverheadItems}
      handleUpdateSlideLocalField={handleUpdateSlideLocalField}
      isOverridden={isOverridden}
      loading={loading}
      narrativeApplying={narrativeApplying}
      narrativeDirty={narrativeDirty}
      narrativeError={narrativeError}
      narrativeLoading={narrativeLoading}
      narrativeModalClient={narrativeModalClient}
      narrativeSaving={narrativeSaving}
      narrativeWorkbench={narrativeWorkbench}
      openEmailModal={openEmailModal}
      openNarrativeModal={openNarrativeModal}
      openOverheadModal={openOverheadModal}
      openReportPreviewModal={openReportPreviewModal}
      overheadConfirming={overheadConfirming}
      overheadData={overheadData}
      overheadError={overheadError}
      overheadLoading={overheadLoading}
      overheadModalClient={overheadModalClient}
      overheadPreviewing={overheadPreviewing}
      refDeletingCode={refDeletingCode}
      refSaving={refSaving}
      refsModalTab={refsModalTab}
      reportMonthLabel={reportMonthLabel}
      reportPreviewClient={reportPreviewClient}
      reportPreviewData={reportPreviewData}
      reportPreviewError={reportPreviewError}
      reportPreviewLoading={reportPreviewLoading}
      reportPreviewTab={reportPreviewTab}
      runProgress={runProgress}
      selectedClients={selectedClients}
      selectedReportMonthKey={selectedReportMonthKey}
      setActiveSlideNumber={setActiveSlideNumber}
      setCopiedChartCode={setCopiedChartCode}
      setEditingRef={setEditingRef}
      setEmailForm={setEmailForm}
      setEmailModalClient={setEmailModalClient}
      setNarrativeError={setNarrativeError}
      setNarrativeModalClient={setNarrativeModalClient}
      setOverheadModalClient={setOverheadModalClient}
      setRefsModalTab={setRefsModalTab}
      setReportPreviewClient={setReportPreviewClient}
      setReportPreviewTab={setReportPreviewTab}
      setRunProgress={setRunProgress}
      setSelectedReportMonthKey={setSelectedReportMonthKey}
      setShowChartRefsModal={setShowChartRefsModal}
      setShowConfiguredOnly={setShowConfiguredOnly}
      setShowLogModal={setShowLogModal}
      setShowStyleEditorModal={setShowStyleEditorModal}
      setZoomedSlidePreview={setZoomedSlidePreview}
      shiftMonthKey={shiftMonthKey}
      showChartRefsModal={showChartRefsModal}
      showConfiguredOnly={showConfiguredOnly}
      showLogModal={showLogModal}
      showStyleEditorModal={showStyleEditorModal}
      toggleClientSelection={toggleClientSelection}
      toggleSelectAll={toggleSelectAll}
      visibleClients={visibleClients}
      zoomedSlidePreview={zoomedSlidePreview}
    />
  );
}
