import React, { useState, useRef, useMemo } from "react";
import Spinner from "./Spinner";
import { isActiveClientRow } from "../utils/helpers";

export const PARITY_STAGES = [
  {
    id: "bridge",
    phase: "Phase 1",
    label: "Sheet bridge parity",
    description: "Compares paired live Client Google Sheets against Supabase workbook state.",
    action: "verify_sheet_bridge_parity",
    group: "core",
    buildPayload: ({ clientName, scope }) => ({
      allBridged: scope !== "selected",
      clientName,
    }),
  },
  {
    id: "p2a",
    phase: "Phase 2A",
    label: "Relational jobs (write)",
    description: "Checks normalised jobs, retainer series, invoices, and expenses against grids/relational state.",
    action: "verify_relational_jobs_parity",
    group: "legacy_layers",
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
      source: "auto",
    }),
  },
  {
    id: "p2b",
    phase: "Phase 2B",
    label: "Relational jobs (read)",
    description: "Checks Confirmed and Pipeline relational projection against live engine reads.",
    action: "verify_relational_jobs_read_parity",
    group: "legacy_layers",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
    }),
  },
  {
    id: "p3a",
    phase: "Phase 3A",
    label: "Operating inputs (write)",
    description: "Checks Salaries, Outgoings, OutgNotes, NBtoFind, Budget, and Cash adjustments parity.",
    action: "verify_relational_inputs_parity",
    group: "legacy_layers",
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
      source: "auto",
    }),
  },
  {
    id: "p3b",
    phase: "Phase 3B",
    label: "Operating inputs (read)",
    description: "Checks relational operating input tab reconstruction parity.",
    action: "verify_relational_inputs_read_parity",
    group: "legacy_layers",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
    }),
  },
  {
    id: "p4a",
    phase: "Phase 4A/B",
    label: "Master ingestion (write)",
    description: "Checks normalised Master invoices, direct costs, P&L lines, CRM deals, and time entries.",
    action: "verify_relational_master_parity",
    group: "legacy_layers",
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
      source: "auto",
    }),
  },
  {
    id: "p4b",
    phase: "Phase 4A/B",
    label: "Master comparisons (read)",
    description: "Checks relational reconstruction of Master comparison and configuration tabs.",
    action: "verify_relational_master_read_parity",
    group: "legacy_layers",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
      source: "auto",
    }),
  },
  {
    id: "p4c_w",
    phase: "Phase 4C",
    label: "Bank recon (write)",
    description: "Checks bank reconciliation periods, items, and learning rule ingestion parity.",
    action: "verify_relational_recon_parity",
    group: "legacy_layers",
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
      source: "auto",
    }),
  },
  {
    id: "p4c_r",
    phase: "Phase 4C",
    label: "Bank recon (read)",
    description: "Checks bank reconciliation SQL tab reconstruction parity.",
    action: "verify_relational_recon_read_parity",
    group: "legacy_layers",
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
      source: "auto",
    }),
  },
  {
    id: "p5_w",
    phase: "Phase 5",
    label: "Financial engine (write)",
    description: "Checks Calcs rollups, statements, VAT schedules, Cashflow lines, and configs parity.",
    action: "verify_relational_financials_parity",
    group: "legacy_layers",
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
      source: "auto",
    }),
  },
  {
    id: "p5_r",
    phase: "Phase 5",
    label: "Financial engine (read)",
    description: "Checks Phase 5 relational financial statement and Dashboard read reconstruction.",
    action: "verify_relational_financials_read_parity",
    group: "legacy_layers",
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
      source: "auto",
    }),
  },
  {
    id: "p6a",
    phase: "Phase 6A",
    label: "Native client calc",
    description: "Replays Client formula calculations purely from relational tables and blueprints.",
    action: "verify_native_client_calc_parity",
    group: "core",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
      source: "auto",
    }),
  },
  {
    id: "p6b_m",
    phase: "Phase 6B",
    label: "Native master comparisons",
    description: "Replays Master comparisons purely from relational tables without Master grid rows.",
    action: "verify_native_master_comparisons_parity",
    group: "core",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
      source: "auto",
    }),
  },
  {
    id: "p6b_i",
    phase: "Phase 6B",
    label: "SQL accounting invariants",
    description: "Verifies independent accounting double-entry and balance invariants in SQL.",
    action: "verify_relational_accounting_invariants",
    group: "core",
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
    }),
  },
  {
    id: "p6c",
    phase: "Phase 6C",
    label: "Native connectors",
    description: "Verifies connector pull state and deterministic replay suites (Xero, QB, CRM, Harvest).",
    action: "verify_native_connectors_parity",
    group: "core",
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
      includeMockReplay: true,
    }),
  },
  {
    id: "p6d",
    phase: "Phase 6D",
    label: "Native sync orchestrator",
    description: "Verifies sync state parity and deterministic native orchestration replay suites.",
    action: "verify_native_sync_parity",
    group: "core",
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
      includeReplay: true,
    }),
  },
  {
    id: "p6e",
    phase: "Phase 6E",
    label: "Zero-grid readiness",
    description: "Verifies every client satisfies relational readiness and retired grid invariants.",
    action: "verify_grid_retirement_readiness",
    group: "core",
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      clientName,
    }),
  },
  {
    id: "p7a",
    phase: "Phase 7A",
    label: "Relational discrepancies",
    description: "Verifies typed SQL discrepancy rows against InvComp, DirComp, and CRMComp rules.",
    action: "verify_relational_discrepancies_parity",
    group: "phase7",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      onlyActive: scope === "active",
      clientName,
    }),
  },
  {
    id: "p7b",
    phase: "Phase 7B",
    label: "Direct relational writes",
    description: "Verifies row-slot binding and direct SQL mutation readiness across all screens.",
    action: "verify_direct_writes_parity",
    group: "phase7",
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      onlyActive: scope === "active",
      clientName,
    }),
  },
  {
    id: "p7c",
    phase: "Phase 7C",
    label: "Relational proactive checks",
    description: "Verifies all 20 proactive checks, AutoLog filters, and option loaders in relational mode.",
    action: "verify_relational_proactive_parity",
    group: "phase7",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      onlyActive: scope === "active",
      clientName,
    }),
  },
  {
    id: "p7d",
    phase: "Phase 7D",
    label: "Incremental relational calc",
    description: "Verifies Phase 7D financial core evaluation, OutgNotes contractor slice, Portal KPIs, and V2 lazy hydration.",
    action: "verify_relational_calc_parity",
    group: "phase7",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      onlyActive: scope === "active",
      clientName,
    }),
  },
  {
    id: "p7e",
    phase: "Phase 7E",
    label: "Native automator, outgoings, invoices, CRM, and expenses",
    description: "Verifies Phase 7E native Outgoings, notes, expense breakdown, retainer audit, invoice engine, CRM workflow, and expense engine determinism and invariants (20 suites).",
    action: "verify_phase7e_parity",
    group: "phase7",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      onlyActive: scope === "active",
      clientName,
    }),
  },
  {
    id: "p8a",
    phase: "Phase 8A",
    label: "Pure relational foundation and Bridge layout",
    description: "Verifies Bridge layout map, typed fixed-retainer periods, formula classification, inbound row alignment, and YYYY-MM operating input round-trips.",
    action: "verify_phase8a_parity",
    group: "phase8",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      onlyActive: scope === "active",
      clientName,
    }),
  },
  {
    id: "p8b",
    phase: "Phase 8B",
    label: "Pure UUID entity cutover",
    description: "Verifies jobs, invoices, expenses, and retainer period UUID anchors plus retired 3-slot view readiness.",
    action: "verify_phase8b_parity",
    group: "phase8",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      onlyActive: scope === "active",
      clientName,
    }),
  },
  {
    id: "p8c",
    phase: "Phase 8C-1",
    label: "Two-way Sheet Bridge, formula isolation, and sheet-scoped layout",
    description: "Verifies slotless multi-row packing, inbound UUID preservation, formula shift isolation, sheet-scoped job_structure_error, and 16-client live layout completeness.",
    action: "verify_phase8c_parity",
    group: "phase8",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      onlyActive: scope === "active",
      clientName,
    }),
  },
  {
    id: "p8d",
    phase: "Phase 8D",
    label: "Direct-SQL relational automators",
    description: "Verifies Phase 8D direct-SQL invoice, expense, CRM, and outgoings automators match 2D grid outputs with zero UUID churn and zero virtual proxy writes.",
    action: "verify_phase8d_parity",
    group: "phase8",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      onlyActive: scope === "active",
      clientName,
    }),
  },
  {
    id: "p8e",
    phase: "Phase 8E",
    label: "Semantic YYYY-MM & UUID operating inputs",
    description: "Verifies pure YYYY-MM + UUID operating input reconstruction across Salaries, Outgoings, OutgNotes, NBtoFind, Budget, and Cash.",
    action: "verify_phase8e_parity",
    group: "phase8",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      onlyActive: scope === "active",
      clientName,
    }),
  },
  {
    id: "p8f",
    phase: "Phase 8F",
    label: "Pure relational cutover and cleanup readiness",
    description: "Verifies Migration 0029 semantic keys, discrepancy metadata safety for legacy blob pruning, and pure relational cutover readiness.",
    action: "verify_phase8f_parity",
    group: "phase8",
    perClientBatch: true,
    buildPayload: ({ clientName, scope }) => ({
      allClients: scope !== "selected",
      onlyActive: scope === "active",
      clientName,
    }),
  },
];

function normalizeStageResponse(stage, data) {
  if (!data || !data.success) {
    return {
      status: "error",
      checked: 0,
      matched: 0,
      mismatched: 0,
      errored: 1,
      summaryText: data?.error || "Stage verification request failed.",
      clientResults: [],
      suiteResults: [],
      raw: data || null,
    };
  }

  if (stage.id === "p6e" && data.readinessReport) {
    const r = data.readinessReport;
    const checked = Number(r.clientsChecked) || 0;
    const matched = Number(r.readyClientsCount) || 0;
    const notReady = Number(r.notReadyClientsCount) || 0;
    const clientResults = (r.results || []).map((item) => ({
      clientName: item.clientName,
      matched: Boolean(item.ready),
      mismatchCount: item.ready ? 0 : (item.blockers?.length || 1),
      error: item.error || null,
      detail: item.blockers?.join("; ") || (item.ready ? "Ready" : "Blocked"),
    }));
    return {
      status: notReady > 0 ? "mismatch" : "pass",
      checked,
      matched,
      mismatched: notReady,
      errored: 0,
      summaryText: `${matched}/${checked} client(s) ready for zero-grid operation`,
      clientResults,
      suiteResults: [],
      raw: r,
    };
  }

  if (stage.id === "p7b" && data.parityReport) {
    const r = data.parityReport;
    const checked = Number(r.checkedClients) || 0;
    const matched = Number(r.passedClients) || 0;
    const failed = Number(r.failedClients) || 0;
    const clientResults = (r.results || []).map((item) => ({
      clientName: item.clientName,
      matched: Boolean(item.matched) && !item.error,
      mismatchCount: Number(item.mismatchCount) || (item.matched ? 0 : 1),
      error: item.error || null,
      detail: item.reason || (item.matched ? "Passed" : "Failed readiness"),
    }));
    return {
      status: failed > 0 ? "mismatch" : "pass",
      checked,
      matched,
      mismatched: failed,
      errored: 0,
      summaryText: `${matched}/${checked} client(s) passed direct-write readiness`,
      clientResults,
      suiteResults: [],
      raw: r,
    };
  }

  const pr = data.parityReport || data.report || {};
  const replay = data.mockReplayReport || data.replayReport || null;
  const checked = Number(pr.clientsChecked ?? pr.results?.length ?? 0);
  const matched = Number(pr.matchedClientsCount ?? 0);
  const mismatched = Number(pr.mismatchClientsCount ?? 0);
  const errored = Number(pr.errorClientsCount ?? 0);
  const suitesPassed = Number(replay?.suitesPassed ?? 0);
  const suitesFailed = Number(replay?.suitesFailed ?? 0);
  const suitesTotal = Number(replay?.suitesTotal ?? 0);

  let status = "pass";
  if (errored > 0) status = "error";
  else if (mismatched > 0 || suitesFailed > 0) status = "mismatch";

  const parts = [];
  if (stage.id === "bridge" && checked === 0) {
    parts.push("0 active bridges in scope");
  } else {
    parts.push(`${matched}/${checked} client(s) matched`);
  }
  if (mismatched > 0) parts.push(`${mismatched} mismatch(es)`);
  if (errored > 0) parts.push(`${errored} error(s)`);
  if (replay && suitesTotal > 0) {
    parts.push(`${suitesPassed}/${suitesTotal} replay suite(s)`);
  }
  if (stage.id === "p7d" && pr.fleetSavedPct !== undefined) {
    parts.push(`${pr.totalBaselineMs || 0}ms -> ${pr.totalIncrementalMs || 0}ms · blueprints -${pr.fleetSavedPct}%`);
  }

  const clientResults = (pr.results || []).map((item) => ({
    clientName: item.clientName || item.client || "Unknown",
    matched: Boolean(item.matched) && !item.error,
    mismatchCount: Number(item.mismatchCount ?? item.totalMismatches ?? (item.matched ? 0 : 1)),
    error: item.error || item.lastError || null,
    sampleMismatches: item.sampleMismatches || item.mismatches || item.diffs || [],
  }));

  const suiteResults = (replay?.suites || []).map((s) => ({
    id: s.id,
    name: s.name,
    matched: Boolean(s.matched),
    diffs: s.diffs || [],
  }));

  return {
    status,
    checked,
    matched,
    mismatched: mismatched + suitesFailed,
    errored,
    summaryText: parts.join(" · "),
    clientResults,
    suiteResults,
    raw: data,
  };
}

async function parseSafeJsonResponse_(res) {
  const rawText = await res.text();
  try {
    return JSON.parse(rawText);
  } catch {
    return {
      success: false,
      error: res.ok
        ? rawText.slice(0, 200) || "Invalid JSON response."
        : `HTTP ${res.status}: ${rawText.slice(0, 200) || "Server error"}`,
    };
  }
}

export default function AllStagesParitySuite({
  activeClientName = "APPTEST",
  clients = [],
  automationCommanderSheetId = "",
  disabled = false,
}) {
  const [expanded, setExpanded] = useState(false);
  const [scope, setScope] = useState("active"); // "selected" | "active" | "all"
  const [preset, setPreset] = useState("all"); // "all" | "phase7" | "core"
  const [isRunning, setIsRunning] = useState(false);
  const [currentStageId, setCurrentStageId] = useState(null);
  const [stageOutcomes, setStageOutcomes] = useState({});
  const [expandedDetailsId, setExpandedDetailsId] = useState(null);
  const [copiedReport, setCopiedReport] = useState(false);
  const [runMeta, setRunMeta] = useState({ startedAt: null, finishedAt: null, cancelled: false });

  const cancelRef = useRef(false);
  const abortControllerRef = useRef(null);

  const visibleStages = useMemo(() => {
    if (preset === "phase8") return PARITY_STAGES.filter((s) => s.group === "phase8");
    if (preset === "phase7") return PARITY_STAGES.filter((s) => s.group === "phase7");
    if (preset === "core") return PARITY_STAGES.filter((s) => s.group === "core" || s.group === "phase7" || s.group === "phase8");
    return PARITY_STAGES;
  }, [preset]);

  const executeSingleStage = async (stage) => {
    setCurrentStageId(stage.id);
    setStageOutcomes((prev) => ({
      ...prev,
      [stage.id]: {
        ...(prev[stage.id] || {}),
        status: "running",
        startedAt: Date.now(),
      },
    }));

    const controller = new AbortController();
    abortControllerRef.current = controller;
    const t0 = Date.now();

    try {
      const targetClients =
        stage.perClientBatch && scope !== "selected" && Array.isArray(clients)
          ? (scope === "active" ? clients.filter(isActiveClientRow) : clients)
              .map((c) => c?.client_name)
              .filter(Boolean)
          : [];

      if (stage.perClientBatch && scope !== "selected" && targetClients.length > 0) {
        let checked = 0;
        let matched = 0;
        let mismatched = 0;
        let errored = 0;
        const clientResults = [];
        let suiteResults = [];
        let totalBaselineMs = 0;
        let totalIncrementalMs = 0;
        let totalOrigMB = 0;
        let totalCompMB = 0;

        for (let idx = 0; idx < targetClients.length; idx++) {
          if (cancelRef.current) {
            setStageOutcomes((prev) => ({
              ...prev,
              [stage.id]: {
                status: "cancelled",
                checked,
                matched,
                mismatched,
                errored,
                summaryText: `Stopped by user (${idx}/${targetClients.length}).`,
                clientResults,
                suiteResults,
                durationMs: Date.now() - t0,
              },
            }));
            return "cancelled";
          }

          const clName = targetClients[idx];
          setStageOutcomes((prev) => ({
            ...prev,
            [stage.id]: {
              ...(prev[stage.id] || {}),
              status: "running",
              summaryText: `Running ${idx + 1}/${targetClients.length} (${clName})...`,
            },
          }));

          const singlePayload = {
            action: stage.action,
            automationCommanderSheetId,
            ...stage.buildPayload({ clientName: clName, scope: "selected" }),
          };
          const res = await fetch("/api/pma/master-engine", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(singlePayload),
            signal: controller.signal,
          });
          const data = await parseSafeJsonResponse_(res);
          const norm = normalizeStageResponse(stage, data);

          if (norm.clientResults.length > 0) {
            checked += norm.checked || norm.clientResults.length;
            matched += norm.matched;
            mismatched += norm.mismatched;
            errored += norm.errored;
            clientResults.push(...norm.clientResults);
          } else {
            checked += 1;
            errored += 1;
            clientResults.push({
              clientName: clName,
              matched: false,
              mismatchCount: 0,
              error: norm.summaryText || "Verification request failed.",
              sampleMismatches: [],
            });
          }
          if (suiteResults.length === 0 && norm.suiteResults.length > 0) {
            suiteResults = norm.suiteResults;
          }
          if (stage.id === "p7d" && data?.parityReport) {
            const pr = data.parityReport;
            totalBaselineMs += Number(pr.totalBaselineMs) || 0;
            totalIncrementalMs += Number(pr.totalIncrementalMs) || 0;
            const r0 = pr.results?.[0];
            if (r0) {
              totalOrigMB += Number(r0.origMB) || 0;
              totalCompMB += Number(r0.compactedMB) || 0;
            }
          }
        }

        let status = "pass";
        if (errored > 0) status = "error";
        else if (mismatched > 0) status = "mismatch";

        const parts = [`${matched}/${checked} client(s) matched`];
        if (mismatched > 0) parts.push(`${mismatched} mismatch(es)`);
        if (errored > 0) parts.push(`${errored} error(s)`);
        if (stage.id === "p7d") {
          const savedPct =
            totalOrigMB > 0 ? +((1 - totalCompMB / totalOrigMB) * 100).toFixed(1) : 0;
          parts.push(`${totalBaselineMs}ms -> ${totalIncrementalMs}ms · blueprints -${savedPct}%`);
        }

        setStageOutcomes((prev) => ({
          ...prev,
          [stage.id]: {
            status,
            checked,
            matched,
            mismatched,
            errored,
            summaryText: parts.join(" · "),
            clientResults,
            suiteResults,
            durationMs: Date.now() - t0,
          },
        }));
        return status;
      }

      const payload = {
        action: stage.action,
        automationCommanderSheetId,
        ...stage.buildPayload({ clientName: activeClientName, scope }),
      };
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const data = await parseSafeJsonResponse_(res);
      const normalized = normalizeStageResponse(stage, data);
      setStageOutcomes((prev) => ({
        ...prev,
        [stage.id]: {
          ...normalized,
          durationMs: Date.now() - t0,
        },
      }));
      return normalized.status;
    } catch (err) {
      const isAbort = err?.name === "AbortError";
      setStageOutcomes((prev) => ({
        ...prev,
        [stage.id]: {
          status: isAbort ? "cancelled" : "error",
          checked: 0,
          matched: 0,
          mismatched: 0,
          errored: isAbort ? 0 : 1,
          summaryText: isAbort ? "Stopped by user." : err?.message || "Network or server error.",
          clientResults: [],
          suiteResults: [],
          durationMs: Date.now() - t0,
        },
      }));
      return isAbort ? "cancelled" : "error";
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    }
  };

  const runStagesSequential = async (stagesToRun, { clearExisting = true } = {}) => {
    if (isRunning || disabled || stagesToRun.length === 0) return;
    setExpanded(true);
    cancelRef.current = false;
    setIsRunning(true);
    setRunMeta({ startedAt: Date.now(), finishedAt: null, cancelled: false });
    if (clearExisting) {
      const resetMap = {};
      for (const s of stagesToRun) {
        resetMap[s.id] = { status: "pending", summaryText: "Queued" };
      }
      setStageOutcomes(resetMap);
    }

    for (const stage of stagesToRun) {
      if (cancelRef.current) break;
      const st = await executeSingleStage(stage);
      if (st === "cancelled" || cancelRef.current) break;
    }

    setCurrentStageId(null);
    setIsRunning(false);
    setRunMeta((prev) => ({
      ...prev,
      finishedAt: Date.now(),
      cancelled: cancelRef.current,
    }));
  };

  const handleStop = () => {
    cancelRef.current = true;
    if (abortControllerRef.current) {
      try {
        abortControllerRef.current.abort();
      } catch { }
    }
  };

  const handleRunAll = () => runStagesSequential(visibleStages, { clearExisting: true });

  const handleRerunFailed = () => {
    const failedStages = visibleStages.filter((s) => {
      const st = stageOutcomes[s.id]?.status;
      return st === "mismatch" || st === "error" || st === "cancelled";
    });
    runStagesSequential(failedStages, { clearExisting: false });
  };

  const stats = useMemo(() => {
    let passed = 0;
    let mismatched = 0;
    let errored = 0;
    let completed = 0;
    let totalMs = 0;
    for (const s of visibleStages) {
      const out = stageOutcomes[s.id];
      if (!out) continue;
      if (out.status === "pass") {
        passed++;
        completed++;
      } else if (out.status === "mismatch") {
        mismatched++;
        completed++;
      } else if (out.status === "error") {
        errored++;
        completed++;
      }
      if (typeof out.durationMs === "number") totalMs += out.durationMs;
    }
    return { passed, mismatched, errored, completed, total: visibleStages.length, totalMs };
  }, [visibleStages, stageOutcomes]);

  const handleCopyJsonReport = () => {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    const reportPayload = {
      generatedAt: new Date().toISOString(),
      scope,
      activeClientName,
      preset,
      summary: stats,
      stages: visibleStages.map((s) => ({
        id: s.id,
        phase: s.phase,
        label: s.label,
        ...(stageOutcomes[s.id] ? {
          status: stageOutcomes[s.id].status,
          checked: stageOutcomes[s.id].checked,
          matched: stageOutcomes[s.id].matched,
          mismatched: stageOutcomes[s.id].mismatched,
          errored: stageOutcomes[s.id].errored,
          durationMs: stageOutcomes[s.id].durationMs,
          summaryText: stageOutcomes[s.id].summaryText,
          clientResults: stageOutcomes[s.id].clientResults,
          suiteResults: stageOutcomes[s.id].suiteResults,
        } : { status: "not_run" }),
      })),
    };
    navigator.clipboard.writeText(JSON.stringify(reportPayload, null, 2));
    setCopiedReport(true);
    setTimeout(() => setCopiedReport(false), 3000);
  };

  const hasFailures = stats.mismatched > 0 || stats.errored > 0;
  const pct = stats.total > 0 ? Math.round((stats.completed / stats.total) * 100) : 0;

  return (
    <div
      style={{
        marginTop: "12px",
        background: "#ffffff",
        border: `1px solid ${hasFailures ? "#fca5a5" : stats.completed === stats.total && stats.total > 0 && stats.passed === stats.total ? "#86efac" : "#cbd5e1"}`,
        borderRadius: "10px",
        padding: "12px 14px",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "10px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          <strong style={{ fontSize: "13px", color: "#0f172a" }}>
            All-stages migration parity tester
          </strong>
          <span
            style={{
              padding: "2px 8px",
              borderRadius: "999px",
              fontSize: "11px",
              fontWeight: 600,
              background: "#f1f5f9",
              color: "#334155",
              border: "1px solid #cbd5e1",
            }}
          >
            {`${visibleStages.length} stage${visibleStages.length === 1 ? "" : "s"}`}
          </span>
          {stats.completed > 0 && (
            <span
              style={{
                padding: "2px 8px",
                borderRadius: "999px",
                fontSize: "11px",
                fontWeight: 600,
                background: hasFailures ? "#fee2e2" : "#dcfce7",
                color: hasFailures ? "#991b1b" : "#166534",
                border: `1px solid ${hasFailures ? "#fecaca" : "#86efac"}`,
              }}
            >
              {`${stats.passed}/${stats.total} passed${stats.mismatched > 0 ? ` · ${stats.mismatched} mismatch` : ""}${stats.errored > 0 ? ` · ${stats.errored} error` : ""} (${(stats.totalMs / 1000).toFixed(1)}s)`}
            </span>
          )}
          {isRunning && currentStageId && (
            <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "11.5px", color: "#1d4ed8", fontWeight: 600 }}>
              <Spinner size={12} color="#1d4ed8" style={{ marginRight: 0 }} />
              <span>
                {`Running ${visibleStages.find((s) => s.id === currentStageId)?.phase || ""}: ${visibleStages.find((s) => s.id === currentStageId)?.label || ""}`}
              </span>
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            disabled={isRunning || disabled}
            onClick={handleRunAll}
            style={{
              padding: "6px 12px",
              fontSize: "12px",
              fontWeight: 600,
              borderRadius: "6px",
              border: "1px solid #2563eb",
              background: isRunning || disabled ? "#93c5fd" : "#2563eb",
              color: "#ffffff",
              cursor: isRunning || disabled ? "not-allowed" : "pointer",
            }}
          >
            {isRunning ? `Running (${stats.completed}/${stats.total})...` : `Run ${preset === "all" ? `all ${PARITY_STAGES.length}` : visibleStages.length} stages`}
          </button>

          {isRunning && (
            <button
              type="button"
              onClick={handleStop}
              style={{
                padding: "6px 10px",
                fontSize: "12px",
                fontWeight: 600,
                borderRadius: "6px",
                border: "1px solid #ef4444",
                background: "#fef2f2",
                color: "#b91c1c",
                cursor: "pointer",
              }}
            >
              Stop
            </button>
          )}

          {!isRunning && hasFailures && (
            <button
              type="button"
              disabled={disabled}
              onClick={handleRerunFailed}
              style={{
                padding: "6px 10px",
                fontSize: "12px",
                fontWeight: 600,
                borderRadius: "6px",
                border: "1px solid #f59e0b",
                background: "#fffbeb",
                color: "#92400e",
                cursor: disabled ? "not-allowed" : "pointer",
              }}
            >
              Re-run failed stages
            </button>
          )}

          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            style={{
              padding: "6px 10px",
              fontSize: "12px",
              fontWeight: 600,
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#f8fafc",
              color: "#334155",
              cursor: "pointer",
            }}
          >
            {expanded ? "Hide stages" : "Show stages"}
          </button>
        </div>
      </div>

      {expanded && (
        <div style={{ marginTop: "12px", borderTop: "1px solid #e2e8f0", paddingTop: "12px" }}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "10px",
              marginBottom: "10px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <label htmlFor="parity-scope-select" style={{ fontSize: "12px", fontWeight: 600, color: "#475569" }}>
                Client scope:
              </label>
              <select
                id="parity-scope-select"
                value={scope}
                disabled={isRunning}
                onChange={(e) => setScope(e.target.value)}
                style={{
                  padding: "4px 8px",
                  fontSize: "12px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#0f172a",
                }}
              >
                <option value="selected">{`Selected client (${activeClientName})`}</option>
                <option value="active">All active clients</option>
                <option value="all">All clients (including archived)</option>
              </select>

              <span style={{ fontSize: "12px", fontWeight: 600, color: "#475569", marginLeft: "6px" }}>
                Preset:
              </span>
              {[
                { key: "all", label: `All stages (${PARITY_STAGES.length})` },
                { key: "core", label: `Core live (${PARITY_STAGES.filter((s) => s.group === "core").length})` },
                { key: "phase7", label: `Phase 7 only (${PARITY_STAGES.filter((s) => s.group === "phase7").length})` },
                { key: "phase8", label: `Phase 8 only (${PARITY_STAGES.filter((s) => s.group === "phase8").length})` },
              ].map((p) => (
                <button
                  key={p.key}
                  type="button"
                  disabled={isRunning}
                  onClick={() => setPreset(p.key)}
                  style={{
                    padding: "4px 9px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: `1px solid ${preset === p.key ? "#2563eb" : "#cbd5e1"}`,
                    background: preset === p.key ? "#eff6ff" : "#ffffff",
                    color: preset === p.key ? "#1e40af" : "#475569",
                    cursor: isRunning ? "not-allowed" : "pointer",
                  }}
                >
                  {p.label}
                </button>
              ))}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              {stats.completed > 0 && (
                <button
                  type="button"
                  onClick={handleCopyJsonReport}
                  style={{
                    padding: "4px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    cursor: "pointer",
                  }}
                >
                  {copiedReport ? "Copied JSON report" : "Copy JSON report"}
                </button>
              )}
            </div>
          </div>

          {(isRunning || stats.completed > 0) && (
            <div style={{ marginBottom: "10px" }}>
              <div style={{ height: "6px", background: "#e2e8f0", borderRadius: "999px", overflow: "hidden" }}>
                <div
                  style={{
                    width: `${pct}%`,
                    height: "100%",
                    background: hasFailures ? "#ef4444" : "#22c55e",
                    transition: "width 0.2s ease",
                  }}
                />
              </div>
              {runMeta.cancelled && (
                <p style={{ margin: "4px 0 0", fontSize: "11.5px", color: "#92400e" }}>
                  Run stopped early by user. Use &quot;Re-run failed stages&quot; or re-run individual rows to resume.
                </p>
              )}
            </div>
          )}

          <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", textAlign: "left", color: "#475569" }}>
                  <th style={{ padding: "8px 10px", fontWeight: 600 }}>Stage</th>
                  <th style={{ padding: "8px 10px", fontWeight: 600 }}>Status</th>
                  <th style={{ padding: "8px 10px", fontWeight: 600 }}>Result summary</th>
                  <th style={{ padding: "8px 10px", fontWeight: 600, textAlign: "right" }}>Time</th>
                  <th style={{ padding: "8px 10px", fontWeight: 600, textAlign: "right" }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {visibleStages.map((stage) => {
                  const out = stageOutcomes[stage.id];
                  const st = out?.status || "idle";
                  const badgeStyle =
                    st === "pass"
                      ? { background: "#dcfce7", color: "#166534", border: "1px solid #86efac", text: "Pass" }
                      : st === "mismatch"
                        ? { background: "#fef3c7", color: "#92400e", border: "1px solid #fcd34d", text: "Mismatch" }
                        : st === "error"
                          ? { background: "#fee2e2", color: "#991b1b", border: "1px solid #fecaca", text: "Error" }
                          : st === "running"
                            ? { background: "#dbeafe", color: "#1e40af", border: "1px solid #93c5fd", text: "Running" }
                            : st === "pending"
                              ? { background: "#f1f5f9", color: "#475569", border: "1px solid #cbd5e1", text: "Queued" }
                              : st === "cancelled"
                                ? { background: "#f3f4f6", color: "#6b7280", border: "1px solid #d1d5db", text: "Stopped" }
                                : { background: "#f8fafc", color: "#64748b", border: "1px solid #e2e8f0", text: "Not run" };
                  const isDetailsOpen = expandedDetailsId === stage.id;
                  const hasDetailRows =
                    (out?.clientResults && out.clientResults.length > 0) ||
                    (out?.suiteResults && out.suiteResults.length > 0);

                  return (
                    <React.Fragment key={stage.id}>
                      <tr style={{ borderBottom: "1px solid #f1f5f9" }}>
                        <td style={{ padding: "7px 10px", verticalAlign: "top" }}>
                          <div style={{ fontWeight: 600, color: "#0f172a" }}>
                            {`${stage.phase}: ${stage.label}`}
                          </div>
                          <div style={{ fontSize: "11px", color: "#64748b" }}>
                            {stage.description}
                          </div>
                        </td>
                        <td style={{ padding: "7px 10px", verticalAlign: "middle", whiteSpace: "nowrap" }}>
                          <span
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "4px",
                              padding: "2px 8px",
                              borderRadius: "999px",
                              fontSize: "11px",
                              fontWeight: 600,
                              background: badgeStyle.background,
                              color: badgeStyle.color,
                              border: badgeStyle.border,
                            }}
                          >
                            {st === "running" && <Spinner size={10} color="#1e40af" style={{ marginRight: 0 }} />}
                            {badgeStyle.text}
                          </span>
                        </td>
                        <td style={{ padding: "7px 10px", verticalAlign: "middle", color: st === "error" ? "#991b1b" : "#334155" }}>
                          {out?.summaryText || "Ready to run"}
                        </td>
                        <td style={{ padding: "7px 10px", verticalAlign: "middle", textAlign: "right", fontFamily: "monospace", color: "#64748b", whiteSpace: "nowrap" }}>
                          {typeof out?.durationMs === "number" ? `${(out.durationMs / 1000).toFixed(2)}s` : "—"}
                        </td>
                        <td style={{ padding: "7px 10px", verticalAlign: "middle", textAlign: "right", whiteSpace: "nowrap" }}>
                          <div style={{ display: "inline-flex", gap: "6px" }}>
                            {hasDetailRows && (
                              <button
                                type="button"
                                onClick={() => setExpandedDetailsId(isDetailsOpen ? null : stage.id)}
                                style={{
                                  padding: "3px 8px",
                                  fontSize: "11px",
                                  fontWeight: 600,
                                  borderRadius: "5px",
                                  border: "1px solid #cbd5e1",
                                  background: "#ffffff",
                                  color: "#334155",
                                  cursor: "pointer",
                                }}
                              >
                                {isDetailsOpen ? "Hide details" : "Details"}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={isRunning || disabled}
                              onClick={() => runStagesSequential([stage], { clearExisting: false })}
                              style={{
                                padding: "3px 8px",
                                fontSize: "11px",
                                fontWeight: 600,
                                borderRadius: "5px",
                                border: "1px solid #cbd5e1",
                                background: isRunning || disabled ? "#f3f4f6" : "#f8fafc",
                                color: isRunning || disabled ? "#9ca3af" : "#1e293b",
                                cursor: isRunning || disabled ? "not-allowed" : "pointer",
                              }}
                            >
                              Run
                            </button>
                          </div>
                        </td>
                      </tr>

                      {isDetailsOpen && out && (
                        <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                          <td colSpan={5} style={{ padding: "8px 12px" }}>
                            {out.suiteResults && out.suiteResults.length > 0 && (
                              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginBottom: "8px" }}>
                                {out.suiteResults.map((sr) => (
                                  <span
                                    key={sr.id}
                                    title={sr.diffs?.length ? JSON.stringify(sr.diffs) : ""}
                                    style={{
                                      padding: "2px 8px",
                                      borderRadius: "999px",
                                      fontSize: "11px",
                                      fontWeight: 600,
                                      background: sr.matched ? "#dcfce7" : "#fee2e2",
                                      color: sr.matched ? "#166534" : "#991b1b",
                                    }}
                                  >
                                    {`Suite ${sr.id} (${sr.name}): ${sr.matched ? "Matched" : `${sr.diffs?.length || 0} diff(s)`}`}
                                  </span>
                                ))}
                              </div>
                            )}

                            {out.clientResults && out.clientResults.length > 0 && (
                              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                                {out.clientResults.map((cr, idx) => (
                                  <span
                                    key={`${cr.clientName}-${idx}`}
                                    title={cr.error || (cr.sampleMismatches?.length ? JSON.stringify(cr.sampleMismatches) : cr.detail || "")}
                                    style={{
                                      padding: "2px 8px",
                                      borderRadius: "999px",
                                      fontSize: "11px",
                                      fontWeight: 600,
                                      background: cr.error || !cr.matched ? "#fee2e2" : "#dcfce7",
                                      color: cr.error || !cr.matched ? "#991b1b" : "#166534",
                                    }}
                                  >
                                    {`${cr.clientName}: ${cr.error ? cr.error : cr.matched ? "Matched" : cr.detail || `${cr.mismatchCount} diff(s)`}`}
                                  </span>
                                ))}
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
