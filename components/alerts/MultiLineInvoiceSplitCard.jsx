import React, { useEffect, useMemo, useState } from "react";
import Spinner from "../Spinner";
import ExploreJobsModal from "../ExploreJobsModal";
import dynamic from "next/dynamic";
const PlaceInvoiceModal = dynamic(() => import("../PlaceInvoiceModal"), { ssr: false });
import InvoicesNewJobModal from "../InvoicesNewJobModal";
import {
  buildLineNewJobDefaults,
  cleanUserFacingText,
  formatSignedGbp,
  getCrmDisplayName,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
  isCreditNoteAlert,
  normalizeMissingInvoiceLineItems,
  sanitizeSpreadsheetTerms,
} from "../../utils/helpers";
import { canUserOverrideCrm } from "../../utils/crmSyncPermissions";
import { parseMoney } from "../../utils/formatMoney";

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const parseAmt = (v, thousandsSeparator = ",") => {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  return parseMoney(v, thousandsSeparator);
};

const buildExistingJobKey = (alloc) => {
  const idPart = alloc?.jobUuid || alloc?.jobRow || "row";
  const namePart = String(alloc?.jobName || "").trim().toLowerCase();
  return `existing:${idPart}:${namePart}`;
};

const buildPipelineJobKey = (job) => {
  const idPart = job?.jobUuid || job?.rows?.[0]?.rowNum || job?.rowNum || "row";
  const namePart = String(job?.jobName || "").trim().toLowerCase();
  return `pipeline:${idPart}:${namePart}`;
};

export default function MultiLineInvoiceSplitCard({
  alert,
  splitOption = null,
  targetClientId = "",
  targetClientName = "",
  selectedClient = null,
  clientInfo = null,
  isAdmin = false,
  effectiveUser = null,
  isAccepting = false,
  onApplySplit,
  onViewJob,
  onCollapse = null,
  smartMatchingEnabled = true,
}) {
  const isReadOnly = Boolean(effectiveUser?.isReadOnly);
  const effectiveDisabled = Boolean(isAccepting || isReadOnly);
  const alertKey = alert?.fingerprintHash || `${alert?.sheetName || "InvComp"}-${alert?.rowNumber || "0"}`;
  const invoiceNo = String(alert?.summary?.invoiceNo || alert?.data?.accounting?.[5] || "").trim();
  const invoiceClient = String(alert?.summary?.client || alert?.data?.accounting?.[0] || "").trim();
  const invoiceTotalNum = round2(
    parseAmt(splitOption?.invoiceTotal ?? alert?.summary?.amount ?? alert?.data?.accounting?.[3] ?? alert?.data?.accounting?.[2])
  );
  const sentDate = String(splitOption?.sentDate || alert?.summary?.sentDate || alert?.data?.accounting?.[6] || "").trim();
  const dueDate = String(alert?.summary?.dueDate || alert?.data?.accounting?.[7] || "").trim();
  const invoiceStatus = String(splitOption?.invoiceStatus || alert?.summary?.status || alert?.data?.accounting?.[9] || "Sent").trim() || "Sent";
  const vatIncluded = parseAmt(alert?.summary?.vatIncluded ?? alert?.summary?.vatAmount ?? alert?.data?.accounting?.[4]);
  const isCreditNote = Boolean(alert?.isCreditNote || alert?.summary?.isCreditNote || isCreditNoteAlert(alert));
  const docLabel = isCreditNote ? "credit note" : "invoice";
  const DocLabel = isCreditNote ? "Credit note" : "Invoice";

  const initialModel = useMemo(() => {
    const rawLineItems = Array.isArray(alert?.summary?.lineItems)
      ? alert.summary.lineItems
      : (Array.isArray(alert?.invoiceLineItems) ? alert.invoiceLineItems : []);
    let normalizedLines = normalizeMissingInvoiceLineItems(rawLineItems);

    const allocs = Array.isArray(splitOption?.splitAllocations) ? splitOption.splitAllocations : [];
    const unmatchedList = Array.isArray(splitOption?.unmatchedLines) ? splitOption.unmatchedLines : [];
    const perLineSugg = Array.isArray(splitOption?.perLineSuggestions) ? splitOption.perLineSuggestions : [];

    if (normalizedLines.length === 0 && (allocs.length > 0 || unmatchedList.length > 0)) {
      const rebuilt = [];
      let synthIdx = 0;
      for (const a of allocs) {
        const descs = Array.isArray(a.lineDescriptions) ? a.lineDescriptions : [];
        const indices = Array.isArray(a.lineIndices) ? a.lineIndices : [synthIdx];
        if (indices.length === 1) {
          rebuilt.push({
            index: indices[0],
            rawIndex: indices[0],
            description: descs[0] || a.jobName || "Line item",
            amount: round2(parseAmt(a.amount)),
            isRecharged: Math.abs(parseAmt(a.ofWhichRechgd)) > 0.005,
            accountCode: "",
            accountName: "",
          });
        } else {
          const perAmt = round2(parseAmt(a.amount) / Math.max(1, indices.length));
          indices.forEach((liIdx, pos) => {
            rebuilt.push({
              index: liIdx,
              rawIndex: liIdx,
              description: descs[pos] || a.jobName || "Line item",
              amount: perAmt,
              isRecharged: false,
              accountCode: "",
              accountName: "",
            });
          });
        }
        synthIdx += indices.length;
      }
      for (const ul of unmatchedList) {
        const idx = ul.index !== undefined ? ul.index : synthIdx++;
        rebuilt.push({
          index: idx,
          rawIndex: idx,
          description: ul.description || "Line item",
          amount: round2(parseAmt(ul.amount)),
          isRecharged: Boolean(ul.isRecharged),
          accountCode: "",
          accountName: "",
        });
      }
      rebuilt.sort((a, b) => a.rawIndex - b.rawIndex);
      normalizedLines = rebuilt;
    }

    const allocByLineIdx = new Map();
    for (const a of allocs) {
      const idxs = Array.isArray(a.lineIndices) ? a.lineIndices : [];
      for (const liIdx of idxs) {
        allocByLineIdx.set(liIdx, a);
      }
    }
    const unmatchedByLineIdx = new Map();
    for (const ul of unmatchedList) {
      if (ul && ul.index !== undefined) unmatchedByLineIdx.set(ul.index, ul);
    }
    const perLineByIdx = new Map();
    for (const p of perLineSugg) {
      if (p && p.index !== undefined) perLineByIdx.set(p.index, p);
    }

    const configs = {};
    const lines = normalizedLines.map((line) => {
      const alloc = allocByLineIdx.get(line.rawIndex) || null;
      const ul = unmatchedByLineIdx.get(line.rawIndex) || null;
      const pl = perLineByIdx.get(line.rawIndex) || null;

      if (alloc) {
        const jobKey = buildExistingJobKey(alloc);
        const lineAmt =
          Array.isArray(alloc.lineIndices) && alloc.lineIndices.length === 1 && Math.abs(parseAmt(alloc.amount)) > 0.005
            ? round2(parseAmt(alloc.amount))
            : round2(line.amount);
        if (!configs[jobKey]) {
          configs[jobKey] = {
            kind: "existing_job",
            jobUuid: alloc.jobUuid || null,
            jobRow: alloc.jobRow || null,
            clientName: alloc.clientName || invoiceClient || targetClientName,
            jobName: alloc.jobName || "",
            projectCode: alloc.projectCode || "",
            targetRowNum: alloc.targetRowNum || alloc.jobRow || null,
            slotNum: alloc.slotNum || 1,
            slotLabel: alloc.slotLabel || `Invoice ${alloc.slotNum || 1}`,
            createNewRow: Boolean(alloc.createNewRow),
            updateClientName: Boolean(alloc.updateClientName),
            newClientName: alloc.updateClientName ? invoiceClient : "",
            confirmConfig: null,
            initialAllocRecharged: round2(parseAmt(alloc.ofWhichRechgd)),
            initialLineCount: Array.isArray(alloc.lineIndices) ? alloc.lineIndices.length : 1,
            isFixedRetainer: Boolean(alloc.isFixedRetainer),
            isVariableRetainer: Boolean(alloc.isVariableRetainer),
            jobRevenue: round2(parseAmt(alloc.jobRevenue)),
            uninvoicedRevenue: round2(parseAmt(alloc.uninvoicedRevenue)),
            totalRealInvoiced: alloc.totalRealInvoiced !== undefined ? round2(parseAmt(alloc.totalRealInvoiced)) : null,
            jobRechargedExpenses: round2(parseAmt(alloc.jobRechargedExpenses)),
            autoOverrunChoice: "increase_revenue",
            expectedSlotFee: round2(parseAmt(alloc.expectedSlotFee)),
            jobObj: null,
          };
        }
        const amtStr = lineAmt.toFixed(2);
        return {
          rawIndex: line.rawIndex,
          description: line.description,
          defaultAmount: line.amount,
          isRecharged: line.isRecharged,
          accountCode: line.accountCode || "",
          accountName: line.accountName || "",
          mode: "existing_job",
          enabled: true,
          amount: amtStr,
          jobKey,
          isAutoSuggestion: true,
          originalSuggestion: {
            jobKey,
            amount: amtStr,
            config: { ...configs[jobKey] },
          },
          pipelineHint: "",
          pipelineJob: null,
        };
      }

      return {
        rawIndex: line.rawIndex,
        description: line.description,
        defaultAmount: line.amount,
        isRecharged: line.isRecharged,
        accountCode: line.accountCode || "",
        accountName: line.accountName || "",
        mode: "unassigned",
        enabled: false,
        amount: round2(line.amount).toFixed(2),
        jobKey: null,
        isAutoSuggestion: false,
        originalSuggestion: null,
        pipelineHint: ul?.pipelineHint || pl?.pipelineHint || "",
        pipelineJob: ul?.pipelineJob || pl?.pipelineJob || null,
      };
    });

    return { lines, configs };
  }, [alert, splitOption, invoiceClient, targetClientName]);

  const [linesState, setLinesState] = useState(initialModel.lines);
  const [jobConfigsByKey, setJobConfigsByKey] = useState(initialModel.configs);
  const [alreadyPlacedLineIndices, setAlreadyPlacedLineIndices] = useState(() => new Set());
  const [alreadyPlacedTotal, setAlreadyPlacedTotal] = useState(0);
  const [cardError, setCardError] = useState("");
  const [pipelineResolvingLineIdx, setPipelineResolvingLineIdx] = useState(null);
  const [pipelineJobsCache, setPipelineJobsCache] = useState(null);
  const [confirmedJobsCache, setConfirmedJobsCache] = useState(null);
  const [configuringLineIdx, setConfiguringLineIdx] = useState(null);

  // Modal states
  const [exploreState, setExploreState] = useState(null);
  const [placeModalState, setPlaceModalState] = useState(null);
  const [newJobModalState, setNewJobModalState] = useState(null);
  const [rememberMapping, setRememberMapping] = useState(false);

  useEffect(() => {
    setLinesState(initialModel.lines);
    setJobConfigsByKey(initialModel.configs);
    setAlreadyPlacedLineIndices(new Set());
    setAlreadyPlacedTotal(0);
    setCardError("");
    setExploreState(null);
    setPlaceModalState(null);
    setNewJobModalState(null);
    setPipelineJobsCache(null);
    setConfirmedJobsCache(null);
    setConfiguringLineIdx(null);
    setRememberMapping(false);
  }, [alertKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const stagedNewJobsList = useMemo(() => {
    const sumsByKey = new Map();
    for (const l of linesState) {
      if (alreadyPlacedLineIndices.has(l.rawIndex)) continue;
      if (l.enabled && l.mode === "new_job" && l.jobKey) {
        sumsByKey.set(l.jobKey, round2((sumsByKey.get(l.jobKey) || 0) + parseAmt(l.amount)));
      }
    }
    return Object.entries(jobConfigsByKey)
      .filter(([, cfg]) => cfg?.kind === "new_job" && cfg?.draft)
      .map(([key, cfg]) => ({
        ...cfg.draft,
        jobKey: key,
        stagedAmount: sumsByKey.get(key) ?? Number(cfg.draft.revenue || 0),
      }));
  }, [jobConfigsByKey, linesState, alreadyPlacedLineIndices]);

  const updateLineAt = (lineIdx, updater) => {
    setCardError("");
    setLinesState((prev) => {
      const next = prev.map((item, idx) =>
        idx === lineIdx ? (typeof updater === "function" ? updater(item) : { ...item, ...updater }) : item
      );
      return next;
    });
  };

  const syncUneditedNewJobRevenue = (nextLines, nextConfigs) => {
    const groupedTotals = new Map();
    const groupedRech = new Map();
    for (const l of nextLines) {
      if (alreadyPlacedLineIndices.has(l.rawIndex)) continue;
      if (!l.enabled || l.mode !== "new_job" || !l.jobKey) continue;
      const amt = round2(parseAmt(l.amount));
      groupedTotals.set(l.jobKey, round2((groupedTotals.get(l.jobKey) || 0) + amt));
      if (l.isRecharged) {
        groupedRech.set(l.jobKey, round2((groupedRech.get(l.jobKey) || 0) + Math.abs(amt)));
      }
    }
    const updatedConfigs = { ...nextConfigs };
    for (const [key, cfg] of Object.entries(updatedConfigs)) {
      if (cfg?.kind !== "new_job" || !cfg?.draft) continue;
      if (!groupedTotals.has(key)) continue;
      const total = groupedTotals.get(key);
      const rech = cfg.draft.hasRechargedExpenses ? Number(cfg.draft.ofWhichRechgd || groupedRech.get(key) || 0) : 0;
      if (!cfg.draft.revenueManuallyEdited) {
        updatedConfigs[key] = {
          ...cfg,
          draft: {
            ...cfg.draft,
            revenue: total < -0.005 ? 0 : Math.max(0, round2(total - rech)),
          },
        };
      }
    }
    return updatedConfigs;
  };

  const buildCombinedInvoicePayloadForJob = (jobKey, candidateLineIdx, overrideAmt = null) => {
    const matchedLines = [];
    linesState.forEach((l, idx) => {
      if (alreadyPlacedLineIndices.has(l.rawIndex)) return;
      if (idx === candidateLineIdx || (l.enabled && l.jobKey === jobKey)) {
        const amt = idx === candidateLineIdx && overrideAmt !== null ? round2(overrideAmt) : round2(parseAmt(l.amount));
        matchedLines.push({
          line: l,
          amount: amt,
        });
      }
    });
    const combinedAmount = round2(matchedLines.reduce((s, m) => s + m.amount, 0));
    const detectedRechargedAmount = round2(
      matchedLines.reduce((s, m) => s + (m.line.isRecharged ? m.amount : 0), 0)
    );
    const lineItems = matchedLines.map((m) => ({
      description: m.line.description,
      amountGbp: m.amount,
      isRecharged: m.line.isRecharged,
      accountCode: m.line.accountCode,
      accountName: m.line.accountName,
    }));
    const existingCfg = jobConfigsByKey[jobKey]?.confirmConfig || null;
    const combinedDesc = matchedLines.map((m) => m.line.description).filter(Boolean).join(" • ");
    return {
      invoiceNo,
      amount: combinedAmount,
      sentDate,
      status: invoiceStatus,
      client: invoiceClient,
      job: combinedDesc || alert?.summary?.job || "",
      detectedRechargedAmount:
        existingCfg?.ofWhichRechgd !== undefined && existingCfg?.ofWhichRechgd !== ""
          ? parseAmt(existingCfg.ofWhichRechgd)
          : detectedRechargedAmount,
      lineItems,
      isCreditNote,
      invoiceType: alert?.invoiceType || alert?.summary?.invoiceType || "",
      allocatedInvoiceNumbers: Array.isArray(alert?.allocatedInvoiceNumbers)
        ? alert.allocatedInvoiceNumbers
        : (Array.isArray(alert?.summary?.allocatedInvoiceNumbers) ? alert.summary.allocatedInvoiceNumbers : []),
      hasCashRefund: Boolean(alert?.hasCashRefund || alert?.summary?.hasCashRefund),
      remainingCredit: Number(alert?.remainingCredit ?? alert?.summary?.remainingCredit ?? 0) || 0,
    };
  };

  const openPlaceModalForExistingJob = (lineIdx, jobRow, slotNum, slot, rowNum, createNewRow, customLabel) => {
    const jobKey = buildExistingJobKey({
      jobUuid: jobRow?.jobUuid || null,
      jobRow: jobRow?.rows?.[0]?.rowNum || jobRow?.rowNum || rowNum,
      jobName: jobRow?.jobName,
    });
    const combinedInv = buildCombinedInvoicePayloadForJob(jobKey, lineIdx);
    const isRetainer = String(jobRow?.projectRetainer || jobRow?.rows?.[0]?.projectRetainer || "").toLowerCase().includes("retainer");
    setPlaceModalState({
      mode: "existing_job",
      lineIdx,
      jobKey,
      job: jobRow,
      invoice: combinedInv,
      targetRowNum: rowNum || jobRow?.rows?.[0]?.rowNum || jobRow?.rowNum || null,
      targetSlotNum: slotNum || 1,
      slot: slot || null,
      slotLabel: customLabel || (createNewRow ? "New invoice entry" : `Invoice ${slotNum || 1}`),
      isRetainer,
      createNewRow: Boolean(createNewRow),
      pipelinePromotion: null,
    });
  };

  const openPlaceModalForPipelineJob = (lineIdx, pipeJob, crmMeta) => {
    const jobKey = buildPipelineJobKey(pipeJob);
    const combinedInv = buildCombinedInvoicePayloadForJob(jobKey, lineIdx);
    const crmTool = crmMeta?.crmTool || "None";
    const crmDrives = crmMeta?.crmDrives || "NA";
    const hasCode = Boolean(String(pipeJob?.projectCode || "").trim());
    const requiresCrmOverride = Boolean(
      hasCode && hasActiveCrmIntegration(crmTool) && isCrmDrivenTab("pipeline", crmDrives)
    );
    const canOverride = Boolean(isAdmin || canUserOverrideCrm(effectiveUser));
    const isRetainer = String(pipeJob?.projectRetainer || pipeJob?.rows?.[0]?.projectRetainer || "").toLowerCase().includes("retainer");
    setPlaceModalState({
      mode: "promote_pipeline",
      lineIdx,
      jobKey,
      job: pipeJob,
      invoice: combinedInv,
      targetRowNum: null,
      targetSlotNum: 1,
      slot: null,
      slotLabel: "Invoice 1",
      isRetainer,
      createNewRow: false,
      pipelinePromotion: {
        jobName: pipeJob.jobName,
        requiresCrmOverride,
        crmDisplayName: getCrmDisplayName(crmTool),
        blockedByCrmPermissions: requiresCrmOverride && !canOverride,
      },
    });
  };

  const handlePipelineQuickAssignClick = async (lineIdx) => {
    const line = linesState[lineIdx];
    if (!line || !targetClientId) return;
    setCardError("");
    setPipelineResolvingLineIdx(lineIdx);
    try {
      let cached = pipelineJobsCache;
      if (!cached) {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "get_all_client_jobs",
            clientId: targetClientId,
            tabName: "Pipeline",
          }),
        });
        const data = await res.json();
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || "Failed to load pipeline jobs.");
        }
        cached = {
          jobs: Array.isArray(data.jobs) ? data.jobs : [],
          crmTool: data.crmTool || "None",
          crmDrives: data.crmDrives || "NA",
          crmFieldLocks: data.crmFieldLocks || null,
        };
        setPipelineJobsCache(cached);
      }

      const pipeJobs = cached.jobs || [];
      const pj = line.pipelineJob || null;
      let matched = null;

      if (pj?.jobUuid) {
        matched = pipeJobs.find((j) => j.jobUuid === pj.jobUuid) || null;
      }
      if (!matched && pj?.rowNum) {
        matched = pipeJobs.find((j) => Number(j.rows?.[0]?.rowNum || j.rowNum) === Number(pj.rowNum)) || null;
      }
      if (!matched && pj?.projectCode) {
        const codeMatches = pipeJobs.filter(
          (j) => String(j.projectCode || "").trim().toLowerCase() === String(pj.projectCode).trim().toLowerCase()
        );
        if (codeMatches.length === 1) matched = codeMatches[0];
      }
      const hintName = String(pj?.jobName || String(line.pipelineHint || "").replace(/^Found in pipeline:\s*/i, "")).trim();
      if (!matched && hintName) {
        const nameMatches = pipeJobs.filter(
          (j) => String(j.jobName || "").trim().toLowerCase() === hintName.toLowerCase()
        );
        if (nameMatches.length === 1) matched = nameMatches[0];
      }

      if (matched) {
        openPlaceModalForPipelineJob(lineIdx, matched, cached);
      } else {
        setExploreState({
          lineIdx,
          initialTab: "Pipeline",
          initialSearchQuery: pj?.projectCode || hintName || "",
        });
      }
    } catch (err) {
      const rawErr = err?.message || "Failed to look up pipeline job.";
      setCardError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
    } finally {
      setPipelineResolvingLineIdx(null);
    }
  };

  const handleConfigureExistingOrPipelineLine = async (lineIdx) => {
    const line = linesState[lineIdx];
    const cfg = line?.jobKey ? jobConfigsByKey[line.jobKey] : null;
    if (!line || !cfg || (cfg.kind !== "existing_job" && cfg.kind !== "promote_pipeline")) return;
    setCardError("");
    if (cfg.jobObj) {
      if (cfg.kind === "promote_pipeline") {
        openPlaceModalForPipelineJob(lineIdx, cfg.jobObj, pipelineJobsCache || {});
      } else {
        openPlaceModalForExistingJob(
          lineIdx,
          cfg.jobObj,
          cfg.slotNum || 1,
          null,
          cfg.targetRowNum || cfg.jobRow || null,
          Boolean(cfg.createNewRow),
          cfg.slotLabel
        );
      }
      return;
    }
    if (!targetClientId) return;
    setConfiguringLineIdx(lineIdx);
    try {
      const tabName = cfg.kind === "promote_pipeline" ? "Pipeline" : "Confirmed";
      let cached = tabName === "Pipeline" ? pipelineJobsCache : confirmedJobsCache;
      if (!cached) {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "get_all_client_jobs",
            clientId: targetClientId,
            tabName,
          }),
        });
        const data = await res.json();
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || `Failed to load ${tabName.toLowerCase()} jobs.`);
        }
        cached = {
          jobs: Array.isArray(data.jobs) ? data.jobs : [],
          crmTool: data.crmTool || "None",
          crmDrives: data.crmDrives || "NA",
          crmFieldLocks: data.crmFieldLocks || null,
        };
        if (tabName === "Pipeline") setPipelineJobsCache(cached);
        else setConfirmedJobsCache(cached);
      }
      const list = cached.jobs || [];
      let matched = null;
      if (cfg.jobUuid) matched = list.find((j) => j.jobUuid === cfg.jobUuid) || null;
      const targetRowLookup = cfg.kind === "promote_pipeline" ? cfg.pipelineRow : cfg.jobRow;
      if (!matched && targetRowLookup) {
        matched = list.find((j) => Number(j.rows?.[0]?.rowNum || j.rowNum) === Number(targetRowLookup)) || null;
      }
      if (!matched && cfg.projectCode) {
        const codeMatches = list.filter(
          (j) => String(j.projectCode || "").trim().toLowerCase() === String(cfg.projectCode).trim().toLowerCase()
        );
        if (codeMatches.length === 1) matched = codeMatches[0];
      }
      if (!matched && cfg.jobName) {
        const nameMatches = list.filter(
          (j) => String(j.jobName || "").trim().toLowerCase() === String(cfg.jobName).trim().toLowerCase()
        );
        if (nameMatches.length === 1) matched = nameMatches[0];
      }
      if (!matched) {
        setExploreState({
          lineIdx,
          initialTab: tabName,
          initialSearchQuery: cfg.projectCode || cfg.jobName || "",
        });
        return;
      }
      setJobConfigsByKey((prev) => ({
        ...prev,
        [line.jobKey]: { ...(prev[line.jobKey] || cfg), jobObj: matched },
      }));
      if (cfg.kind === "promote_pipeline") {
        openPlaceModalForPipelineJob(lineIdx, matched, cached);
      } else {
        openPlaceModalForExistingJob(
          lineIdx,
          matched,
          cfg.slotNum || 1,
          null,
          cfg.targetRowNum || cfg.jobRow || null,
          Boolean(cfg.createNewRow),
          cfg.slotLabel
        );
      }
    } catch (err) {
      const rawErr = err?.message || "Failed to load job details for configuration.";
      setCardError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
    } finally {
      setConfiguringLineIdx(null);
    }
  };

  const openNewJobModalForLine = (lineIdx, editExistingKey = null) => {
    const line = linesState[lineIdx];
    if (!line) return;
    const parentInv = {
      invoiceNo,
      client: invoiceClient || targetClientName,
      job: alert?.summary?.job || "",
      sentDate,
      dueDate,
      status: invoiceStatus,
      vatAmount: vatIncluded,
      isCreditNote,
      invoiceType: alert?.invoiceType || alert?.summary?.invoiceType || "",
    };
    const defaults = buildLineNewJobDefaults(line, parentInv);
    const existingDraft = editExistingKey ? jobConfigsByKey[editExistingKey]?.draft || null : null;
    const modalAmt = existingDraft
      ? linesState.reduce(
          (sum, l, idx) =>
            !alreadyPlacedLineIndices.has(l.rawIndex) && (idx === lineIdx || (l.enabled && l.jobKey === editExistingKey))
              ? round2(sum + parseAmt(l.amount))
              : sum,
          0
        )
      : round2(parseAmt(line.amount) || defaults.amount);

    setNewJobModalState({
      lineIdx,
      initialDraft: existingDraft,
      inv: {
        ...parentInv,
        amount: modalAmt,
        job: existingDraft?.jobName ?? defaults.jobName,
        projectCode: existingDraft?.projectCode ?? defaults.projectCode,
        vatAmount: defaults.vatAmount,
        detectedRechargedAmount: existingDraft ? Number(existingDraft.ofWhichRechgd || 0) : defaults.detectedRechargedAmount,
        lineItems: [
          {
            description: line.description,
            amountGbp: round2(parseAmt(line.amount)),
            isRecharged: line.isRecharged,
            accountCode: line.accountCode,
            accountName: line.accountName,
          },
        ],
      },
    });
  };

  // Compute aggregated allocations for display and submit validation
  const aggregatedSummary = useMemo(() => {
    const byJobKey = new Map();
    let hasInvalidAmount = false;
    let activeLinesCount = 0;

    for (const line of linesState) {
      if (alreadyPlacedLineIndices.has(line.rawIndex)) continue;
      if (!line.enabled || !line.jobKey) continue;
      const cfg = jobConfigsByKey[line.jobKey];
      if (!cfg) continue;

      const amt = round2(parseAmt(line.amount));
      const validAmt = isCreditNote ? amt < -0.005 : amt > 0.005;
      if (!Number.isFinite(amt) || !validAmt) {
        hasInvalidAmount = true;
        continue;
      }

      activeLinesCount++;
      if (!byJobKey.has(line.jobKey)) {
        byJobKey.set(line.jobKey, {
          jobKey: line.jobKey,
          cfg,
          amount: 0,
          rechargedLineSum: 0,
          lineIndices: [],
          lineDescriptions: [],
        });
      }
      const entry = byJobKey.get(line.jobKey);
      entry.amount = round2(entry.amount + amt);
      if (line.isRecharged) {
        entry.rechargedLineSum = round2(entry.rechargedLineSum + amt);
      }
      entry.lineIndices.push(line.rawIndex);
      if (line.description) entry.lineDescriptions.push(line.description);
    }

    const splitAllocations = [];
    const pipelinePromotions = [];
    const newJobAllocations = [];
    let selectedTotal = 0;

    for (const entry of byJobKey.values()) {
      const { cfg, amount, rechargedLineSum, lineIndices, lineDescriptions } = entry;
      selectedTotal = round2(selectedTotal + amount);

      if (cfg.kind === "existing_job") {
        const cc = cfg.confirmConfig || null;
        let rech = 0;
        if (cc && cc.ofWhichRechgd !== undefined && cc.ofWhichRechgd !== "") {
          rech = parseAmt(cc.ofWhichRechgd);
        } else if (rechargedLineSum !== 0) {
          rech = rechargedLineSum;
        } else if (cfg.initialAllocRecharged > 0 && lineIndices.length === cfg.initialLineCount) {
          rech = cfg.initialAllocRecharged;
        }
        if (isCreditNote) {
          if (rech > 0) rech = -Math.abs(rech);
          if (Math.abs(rech) > Math.abs(amount)) rech = amount;
        } else {
          rech = Math.min(amount, Math.max(0, round2(rech)));
        }
        const adjustedNewRev =
          cc && cc.updateJobRevenue && cc.newJobRevenue !== undefined
            ? (!isCreditNote && Number.isFinite(Number(cc.stagedAllocAmount)) && Math.abs(amount - Number(cc.stagedAllocAmount)) > 0.005
                ? Math.max(0, round2(Number(cc.newJobRevenue) + (amount - Number(cc.stagedAllocAmount))))
                : cc.newJobRevenue)
            : undefined;
        let autoRevUpdate = false;
        let autoNewRev = undefined;
        let autoKeepRev = false;
        if (!cc && !cfg.isFixedRetainer && !isCreditNote && cfg.jobRevenue > 0.005) {
          const baseInvoiced =
            cfg.totalRealInvoiced !== null && cfg.totalRealInvoiced !== undefined
              ? cfg.totalRealInvoiced
              : Math.max(0, round2((cfg.jobRevenue || 0) - (cfg.uninvoicedRevenue || 0)));
          const projectedOnJob = round2(baseInvoiced + amount);
          const exceedsBudget = projectedOnJob > cfg.jobRevenue + 0.01;
          const varRetDiffers = Boolean(cfg.isVariableRetainer && Math.abs(projectedOnJob - cfg.jobRevenue) > 0.01);
          if (exceedsBudget || varRetDiffers) {
            if (cfg.autoOverrunChoice === "keep_unchanged") {
              autoKeepRev = true;
            } else {
              autoRevUpdate = true;
              autoNewRev = projectedOnJob;
            }
          }
        }
        splitAllocations.push({
          ...(cfg.jobUuid ? { jobUuid: cfg.jobUuid } : {}),
          ...(cfg.jobRow ? { jobRow: cfg.jobRow } : {}),
          clientName: cfg.clientName || invoiceClient || targetClientName,
          jobName: cfg.jobName || "",
          projectCode: cfg.projectCode || "",
          ...(cfg.targetRowNum ? { targetRowNum: cfg.targetRowNum } : {}),
          slotNum: cfg.slotNum || 1,
          slotLabel: cfg.slotLabel || `Invoice ${cfg.slotNum || 1}`,
          createNewRow: Boolean(cfg.createNewRow),
          amount,
          ofWhichRechgd: round2(rech),
          costMonth: cc?.costMonth || "",
          updateClientName: cc?.updateClientName !== undefined ? Boolean(cc.updateClientName) : Boolean(cfg.updateClientName),
          newClientName: cc?.newClientName || cfg.newClientName || invoiceClient || "",
          updateJobRevenue: cc ? Boolean(cc.updateJobRevenue) : autoRevUpdate,
          ...(adjustedNewRev !== undefined
            ? { newJobRevenue: adjustedNewRev }
            : autoNewRev !== undefined
              ? { newJobRevenue: autoNewRev }
              : {}),
          keepJobRevenue: cc ? Boolean(cc.keepJobRevenue) : autoKeepRev,
          unlinkExternalRevenue: Boolean(cc?.unlinkExternalRevenue),
          updateJobRecharged: Boolean(cc?.updateJobRecharged),
          ...(cc?.newJobRecharged !== undefined ? { newJobRecharged: cc.newJobRecharged } : {}),
          ...(() => {
            if (cc?.retainerFeeMode) {
              return {
                retainerFeeMode: cc.retainerFeeMode,
                ...(cc.newPeriodRevenue !== undefined ? { newPeriodRevenue: cc.newPeriodRevenue } : {}),
                ...(cc.newRetainerMonthlyFee !== undefined ? { newRetainerMonthlyFee: cc.newRetainerMonthlyFee } : {}),
                ...(cc.retainerPeriodIndex !== undefined ? { retainerPeriodIndex: cc.retainerPeriodIndex } : {}),
                ...(cc.retainerRowOffset !== undefined ? { retainerRowOffset: cc.retainerRowOffset } : {}),
                ...(cc.retainerPeriodYm ? { retainerPeriodYm: cc.retainerPeriodYm } : {}),
                ...(cc.retainerPeriodId ? { retainerPeriodId: cc.retainerPeriodId } : {}),
              };
            }
            const netAllocFee = round2(amount - rech);
            if (cfg.isFixedRetainer && cfg.expectedSlotFee > 0.005 && Math.abs(netAllocFee - cfg.expectedSlotFee) > 0.01) {
              return {
                retainerFeeMode: "this_month_only",
                newPeriodRevenue: Math.max(0, netAllocFee),
              };
            }
            return {};
          })(),
          lineIndices,
          lineDescriptions,
        });
      } else if (cfg.kind === "promote_pipeline") {
        const cc = cfg.confirmConfig || null;
        let rech = cc?.ofWhichRechgd !== undefined && cc?.ofWhichRechgd !== "" ? parseAmt(cc.ofWhichRechgd) : rechargedLineSum;
        if (isCreditNote) {
          if (rech > 0) rech = -Math.abs(rech);
          if (Math.abs(rech) > Math.abs(amount)) rech = amount;
        } else {
          rech = Math.min(amount, Math.max(0, round2(rech)));
        }
        const promoAdjustedNewRev =
          cc && cc.updateJobRevenue && cc.newJobRevenue !== undefined
            ? (!isCreditNote && Number.isFinite(Number(cc.stagedAllocAmount)) && Math.abs(amount - Number(cc.stagedAllocAmount)) > 0.005
                ? Math.max(0, round2(Number(cc.newJobRevenue) + (amount - Number(cc.stagedAllocAmount))))
                : cc.newJobRevenue)
            : undefined;
        pipelinePromotions.push({
          ...(cfg.jobUuid ? { jobUuid: cfg.jobUuid } : {}),
          ...(cfg.pipelineRow ? { pipelineRow: cfg.pipelineRow } : {}),
          clientName: cfg.clientName || invoiceClient || targetClientName,
          jobName: cfg.jobName || "",
          projectCode: cfg.projectCode || "",
          crmOverride: Boolean(cfg.crmOverride),
          crmOverrideNote: String(cfg.crmOverrideNote || "").trim(),
          amount,
          ofWhichRechgd: round2(rech),
          costMonth: cc?.costMonth || "",
          updateClientName: Boolean(cc?.updateClientName),
          newClientName: cc?.newClientName || invoiceClient || "",
          updateJobRevenue: Boolean(cc?.updateJobRevenue),
          ...(promoAdjustedNewRev !== undefined ? { newJobRevenue: promoAdjustedNewRev } : {}),
          keepJobRevenue: Boolean(cc?.keepJobRevenue),
          unlinkExternalRevenue: Boolean(cc?.unlinkExternalRevenue),
          updateJobRecharged: Boolean(cc?.updateJobRecharged),
          ...(cc?.newJobRecharged !== undefined ? { newJobRecharged: cc.newJobRecharged } : {}),
          ...(() => {
            if (cc?.retainerFeeMode) {
              return {
                retainerFeeMode: cc.retainerFeeMode,
                ...(cc.newPeriodRevenue !== undefined ? { newPeriodRevenue: cc.newPeriodRevenue } : {}),
                ...(cc.newRetainerMonthlyFee !== undefined ? { newRetainerMonthlyFee: cc.newRetainerMonthlyFee } : {}),
                ...(cc.retainerPeriodIndex !== undefined ? { retainerPeriodIndex: cc.retainerPeriodIndex } : {}),
                ...(cc.retainerRowOffset !== undefined ? { retainerRowOffset: cc.retainerRowOffset } : {}),
                ...(cc.retainerPeriodYm ? { retainerPeriodYm: cc.retainerPeriodYm } : {}),
                ...(cc.retainerPeriodId ? { retainerPeriodId: cc.retainerPeriodId } : {}),
              };
            }
            const netAllocFee = round2(amount - rech);
            if (cfg.isFixedRetainer && cfg.expectedSlotFee > 0.005 && Math.abs(netAllocFee - cfg.expectedSlotFee) > 0.01) {
              return {
                retainerFeeMode: "this_month_only",
                newPeriodRevenue: Math.max(0, netAllocFee),
              };
            }
            return {};
          })(),
          lineIndices,
          lineDescriptions,
        });
      } else if (cfg.kind === "new_job" && cfg.draft) {
        const d = cfg.draft;
        let rech = d.hasRechargedExpenses ? parseAmt(d.ofWhichRechgd || rechargedLineSum) : 0;
        if (isCreditNote) {
          if (rech > 0) rech = -Math.abs(rech);
          if (Math.abs(rech) > Math.abs(amount)) rech = amount;
        } else {
          rech = Math.min(amount, Math.max(0, round2(rech)));
        }
        const computedRev = d.revenueManuallyEdited
          ? round2(parseAmt(d.revenue))
          : (isCreditNote ? 0 : Math.max(0, round2(amount - rech)));
        newJobAllocations.push({
          stagedId: d.stagedId,
          client: d.client || invoiceClient || targetClientName,
          jobName: d.jobName,
          projectCode: d.projectCode || "",
          revenue: computedRev,
          directCosts: round2(parseAmt(d.directCosts)),
          rechargedExpenses: round2(rech),
          ofWhichRechgd: round2(rech),
          costMonth: Math.abs(rech) > 0.005 ? String(d.costMonth || "").trim() : "",
          vatYesNo: d.vatYesNo || (Math.abs(vatIncluded) > 0.005 ? "Yes" : "No"),
          projectType: d.projectType || "Project",
          startDate: d.startDate || "",
          endDate: d.endDate || "",
          noEndDate: Boolean(d.noEndDate),
          daysToPay: d.daysToPay,
          amount,
          lineIndices,
          lineDescriptions,
        });
      }
    }

    const targetCount = splitAllocations.length + pipelinePromotions.length + newJobAllocations.length;
    const remainingCap = Math.abs(invoiceTotalNum) > 0.005
      ? Math.max(0, round2(Math.abs(invoiceTotalNum) - Math.abs(alreadyPlacedTotal)))
      : Infinity;
    const exceedsTotal =
      Math.abs(invoiceTotalNum) > 0.005 &&
      Math.abs(selectedTotal) > remainingCap + 0.05;
    const remainingOpenLines = linesState.filter((l) => !alreadyPlacedLineIndices.has(l.rawIndex)).length;
    const isFullSplit =
      !hasInvalidAmount &&
      !exceedsTotal &&
      activeLinesCount > 0 &&
      activeLinesCount === remainingOpenLines &&
      (Math.abs(invoiceTotalNum) <= 0.005 || Math.abs(Math.abs(selectedTotal) - remainingCap) <= 0.05);

    return {
      splitAllocations,
      pipelinePromotions,
      newJobAllocations,
      selectedTotal,
      targetCount,
      hasInvalidAmount,
      exceedsTotal,
      exceedsMaxTargets: targetCount > 25,
      isFullSplit,
      activeLinesCount,
    };
  }, [linesState, jobConfigsByKey, alreadyPlacedLineIndices, alreadyPlacedTotal, invoiceTotalNum, isCreditNote, invoiceClient, targetClientName, vatIncluded]);

  const handleSubmit = async () => {
    if (isReadOnly) return;
    if (aggregatedSummary.targetCount === 0 || aggregatedSummary.hasInvalidAmount || aggregatedSummary.exceedsTotal || aggregatedSummary.exceedsMaxTargets) {
      return;
    }
    setCardError("");
    const payloadOption = {
      ...(splitOption || {}),
      matchType: "split_invoice",
      invoiceTotal: invoiceTotalNum,
      sentDate,
      daysToPay: splitOption?.daysToPay || 30,
      invoiceStatus,
      splitAllocations: aggregatedSummary.splitAllocations,
      pipelinePromotions: aggregatedSummary.pipelinePromotions,
      newJobAllocations: aggregatedSummary.newJobAllocations,
      ...(rememberMapping ? { rememberMapping: true } : {}),
    };

    const placedNowIndices = new Set();
    for (const a of aggregatedSummary.splitAllocations) {
      (a.lineIndices || []).forEach((idx) => placedNowIndices.add(idx));
    }
    for (const p of aggregatedSummary.pipelinePromotions) {
      (p.lineIndices || []).forEach((idx) => placedNowIndices.add(idx));
    }
    for (const nj of aggregatedSummary.newJobAllocations) {
      (nj.lineIndices || []).forEach((idx) => placedNowIndices.add(idx));
    }

    const res = await onApplySplit?.(payloadOption);
    if (res?.partialSplit) {
      setAlreadyPlacedLineIndices((prev) => {
        const next = new Set(prev);
        placedNowIndices.forEach((idx) => next.add(idx));
        return next;
      });
      setAlreadyPlacedTotal((prev) => round2(prev + aggregatedSummary.selectedTotal));
    }
  };

  const buttonLabel = (() => {
    if (aggregatedSummary.targetCount === 0) return "Select actions to apply";
    const parts = [];
    if (aggregatedSummary.splitAllocations.length > 0) {
      parts.push(`${aggregatedSummary.splitAllocations.length} existing`);
    }
    if (aggregatedSummary.pipelinePromotions.length > 0) {
      parts.push(`${aggregatedSummary.pipelinePromotions.length} from pipeline`);
    }
    if (aggregatedSummary.newJobAllocations.length > 0) {
      parts.push(`${aggregatedSummary.newJobAllocations.length} new`);
    }
    const detail = parts.length > 0 ? ` (${parts.join(", ")})` : "";
    return `Apply ${aggregatedSummary.targetCount} ${aggregatedSummary.targetCount === 1 ? "job allocation" : "job allocations"}${detail}`;
  })();

  const activeExploreLine = exploreState ? linesState[exploreState.lineIdx] : null;
  const exploreAlertItem = useMemo(() => {
    if (!exploreState || !activeExploreLine) return alert;
    const lineAmt = round2(parseAmt(activeExploreLine.amount));
    const lineVat = Math.abs(vatIncluded) > 0.005 ? round2(lineAmt * 0.2) : 0;
    return {
      ...alert,
      summary: {
        ...(alert?.summary || {}),
        invoiceNo: invoiceNo ? `${invoiceNo} (line ${exploreState.lineIdx + 1})` : `Line ${exploreState.lineIdx + 1}`,
        amount: lineAmt,
        vatIncluded: lineVat,
        job: activeExploreLine.description || alert?.summary?.job || "",
        lineItems: [
          {
            description: activeExploreLine.description,
            amountGbp: lineAmt,
            isRecharged: activeExploreLine.isRecharged,
            accountCode: activeExploreLine.accountCode,
            accountName: activeExploreLine.accountName,
          },
        ],
      },
    };
  }, [exploreState, activeExploreLine, alert, invoiceNo, vatIncluded]);

  const cardTitle = splitOption?.title
    ? cleanUserFacingText(splitOption.title)
    : `Split ${docLabel} #${invoiceNo || ""} by line items`.trim();

  const cardExplanation = splitOption?.explanation
    ? cleanUserFacingText(splitOption.explanation)
    : `Assign each line item on ${docLabel} #${invoiceNo || ""} to an existing job, promote a pipeline job, or create a new job.`;

  return (
    <div
      style={{
        background: "#ffffff",
        border: "1.5px solid #bae6fd",
        borderLeft: "4px solid #0284c7",
        borderRadius: "10px",
        padding: "16px",
        marginBottom: "18px",
        boxShadow: "0 1px 3px rgba(0,0,0,0.04)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap", marginBottom: "8px" }}>
        <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: "#0f172a" }}>
          {cardTitle}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "600",
              padding: "3px 9px",
              borderRadius: "12px",
              backgroundColor: aggregatedSummary.isFullSplit ? "#dcfce7" : "#fef3c7",
              color: aggregatedSummary.isFullSplit ? "#166534" : "#92400e",
              border: aggregatedSummary.isFullSplit ? "1px solid #86efac" : "1px solid #fcd34d",
            }}
          >
            {aggregatedSummary.isFullSplit ? "Full split ready" : "Partial split"}
          </span>
          {typeof onCollapse === "function" && (
            <button
              type="button"
              className="triage-btn"
              onClick={onCollapse}
              style={{
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                padding: "4px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#475569",
                cursor: "pointer",
              }}
            >
              Hide line split
            </button>
          )}
        </div>
      </div>

      <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#475569", marginBottom: "12px", lineHeight: "1.5" }}>
        {cardExplanation}
      </div>

      {/* Per-line interactive rows */}
      <div style={{ display: "flex", flexDirection: "column", gap: "10px", marginBottom: "14px" }}>
        {linesState.map((line, lIdx) => {
          const isPlaced = alreadyPlacedLineIndices.has(line.rawIndex);
          const cfg = line.jobKey ? jobConfigsByKey[line.jobKey] : null;
          const isModifiedFromAuto = Boolean(
            line.originalSuggestion && line.jobKey !== line.originalSuggestion.jobKey
          );
          const isResolvingPipe = pipelineResolvingLineIdx === lIdx;

          return (
            <div
              key={`inv-line-${line.rawIndex}-${lIdx}`}
              style={{
                padding: "11px 13px",
                borderRadius: "8px",
                border: isPlaced
                  ? "1px solid #86efac"
                  : line.enabled && cfg
                    ? "1px solid #93c5fd"
                    : "1px solid #e2e8f0",
                backgroundColor: isPlaced
                  ? "#f0fdf4"
                  : line.enabled && cfg
                    ? "#f8fafc"
                    : "#ffffff",
              }}
            >
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
                {/* Left: Checkbox + Line description + assignment badge */}
                <div style={{ display: "flex", alignItems: "flex-start", gap: "10px", flex: "1 1 320px", minWidth: 0 }}>
                  <input
                    type="checkbox"
                    disabled={isPlaced || effectiveDisabled}
                    checked={isPlaced || Boolean(line.enabled && cfg)}
                    onChange={(e) => {
                      if (isPlaced) return;
                      if (!cfg || line.mode === "unassigned") {
                        setExploreState({
                          lineIdx: lIdx,
                          initialTab: "Confirmed",
                          initialSearchQuery: "",
                        });
                        return;
                      }
                      const nextEnabled = e.target.checked;
                      const nextLines = linesState.map((item, idx) =>
                        idx === lIdx ? { ...item, enabled: nextEnabled } : item
                      );
                      setLinesState(nextLines);
                      setJobConfigsByKey((prev) => syncUneditedNewJobRevenue(nextLines, prev));
                    }}
                    style={{ marginTop: "3px", cursor: isPlaced ? "default" : "pointer", accentColor: "#0284c7" }}
                  />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#0f172a", wordBreak: "break-word", whiteSpace: "pre-line" }}>
                      {line.description || `Line ${lIdx + 1}`}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", marginTop: "4px" }}>
                      {line.isRecharged && (
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "1px 7px", borderRadius: "10px", background: "#dbeafe", color: "#1d4ed8" }}>
                          Recharged expense
                        </span>
                      )}
                      {(line.accountCode || line.accountName) && (
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                          {line.accountCode ? `${line.accountCode} · ` : ""}{line.accountName}
                        </span>
                      )}
                      {isPlaced && (
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "1px 7px", borderRadius: "10px", background: "#dcfce7", color: "#166534" }}>
                          Placed
                        </span>
                      )}
                    </div>

                    {/* Current staged target summary */}
                    {!isPlaced && cfg && (
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", marginTop: "8px" }}>
                        {cfg.kind === "existing_job" && (
                          <>
                            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700", color: "#0369a1", background: "#e0f2fe", padding: "2px 8px", borderRadius: "6px" }}>
                              {cleanUserFacingText(cfg.jobName || "Confirmed job")}
                            </span>
                            {cfg.projectCode && (
                              <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "1px 6px", borderRadius: "4px", background: "#f1f5f9", color: "#334155" }}>
                                {cfg.projectCode}
                              </span>
                            )}
                            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: line.isAutoSuggestion ? "#0284c7" : "#475569" }}>
                              {line.isAutoSuggestion ? "Suggested match" : "Selected job"}
                            </span>
                            {isAdmin && cfg.jobRow && (
                              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                                Row {cfg.jobRow}
                              </span>
                            )}
                            {cfg.isFixedRetainer && !cfg.confirmConfig && cfg.expectedSlotFee > 0.005 && (() => {
                              const netFee = round2(parseAmt(line.amount) - (line.isRecharged ? parseAmt(line.amount) : 0));
                              if (Math.abs(netFee - cfg.expectedSlotFee) <= 0.01) return null;
                              return (
                                <div style={{ width: "100%", marginTop: "4px", padding: "5px 8px", borderRadius: "5px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1e40af", fontSize: "var(--pma-text-xs, 11px)" }}>
                                  {`Differs from expected period fee (${formatSignedGbp(cfg.expectedSlotFee, { useCommas: true })}) — click Configure to choose how to handle the difference, or Apply to update this period only.`}
                                </div>
                              );
                            })()}
                            {!cfg.isFixedRetainer && !cfg.confirmConfig && !isCreditNote && cfg.jobRevenue > 0.005 && (() => {
                              const groupedJobAmt = linesState.reduce(
                                (sum, l) => (!alreadyPlacedLineIndices.has(l.rawIndex) && l.enabled && l.jobKey === line.jobKey ? round2(sum + parseAmt(l.amount)) : sum),
                                0
                              );
                              const baseInvoiced =
                                cfg.totalRealInvoiced !== null && cfg.totalRealInvoiced !== undefined
                                  ? cfg.totalRealInvoiced
                                  : Math.max(0, round2((cfg.jobRevenue || 0) - (cfg.uninvoicedRevenue || 0)));
                              const projectedOnJob = round2(baseInvoiced + groupedJobAmt);
                              const showNotice = projectedOnJob > cfg.jobRevenue + 0.01 || (cfg.isVariableRetainer && Math.abs(projectedOnJob - cfg.jobRevenue) > 0.01);
                              if (!showNotice) return null;
                              const choice = cfg.autoOverrunChoice || "increase_revenue";
                              return (
                                <div style={{ width: "100%", marginTop: "4px", padding: "6px 9px", borderRadius: "5px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1e3a8a", fontSize: "var(--pma-text-xs, 11px)", display: "flex", flexDirection: "column", gap: "4px" }}>
                                  <div style={{ fontWeight: 600 }}>
                                    {`Projected total invoiced (${formatSignedGbp(projectedOnJob, { useCommas: true })}) exceeds job revenue (${formatSignedGbp(cfg.jobRevenue, { useCommas: true })})`}
                                  </div>
                                  <div style={{ display: "flex", gap: "12px", flexWrap: "wrap" }}>
                                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                                      <input
                                        type="radio"
                                        name={`split_auto_rev_${line.jobKey}`}
                                        checked={choice !== "keep_unchanged"}
                                        onChange={() =>
                                          setJobConfigsByKey((prev) => ({
                                            ...prev,
                                            [line.jobKey]: { ...(prev[line.jobKey] || cfg), autoOverrunChoice: "increase_revenue" },
                                          }))
                                        }
                                        style={{ accentColor: "#2563eb" }}
                                      />
                                      <span>{`Increase revenue to ${formatSignedGbp(projectedOnJob, { useCommas: true })}`}</span>
                                    </label>
                                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer", color: "#475569" }}>
                                      <input
                                        type="radio"
                                        name={`split_auto_rev_${line.jobKey}`}
                                        checked={choice === "keep_unchanged"}
                                        onChange={() =>
                                          setJobConfigsByKey((prev) => ({
                                            ...prev,
                                            [line.jobKey]: { ...(prev[line.jobKey] || cfg), autoOverrunChoice: "keep_unchanged" },
                                          }))
                                        }
                                        style={{ accentColor: "#2563eb" }}
                                      />
                                      <span>{`Keep at ${formatSignedGbp(cfg.jobRevenue, { useCommas: true })}`}</span>
                                    </label>
                                  </div>
                                </div>
                              );
                            })()}
                          </>
                        )}
                        {cfg.kind === "promote_pipeline" && (
                          <>
                            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700", color: "#92400e", background: "#fef3c7", border: "1px solid #fcd34d", padding: "2px 8px", borderRadius: "6px" }}>
                              Confirm from pipeline: {cleanUserFacingText(cfg.jobName)}
                            </span>
                            {cfg.projectCode && (
                              <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "1px 6px", borderRadius: "4px", background: "#f1f5f9", color: "#334155" }}>
                                {cfg.projectCode}
                              </span>
                            )}
                            {cfg.crmOverride && (
                              <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "1px 6px", borderRadius: "10px", background: "#fee2e2", color: "#991b1b" }}>
                                CRM override
                              </span>
                            )}
                          </>
                        )}
                        {cfg.kind === "new_job" && cfg.draft && (
                          <>
                            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700", color: "#1d4ed8", background: "#dbeafe", padding: "2px 8px", borderRadius: "6px" }}>
                              New job: {cfg.draft.jobName}
                            </span>
                            {cfg.draft.projectCode && (
                              <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "1px 6px", borderRadius: "4px", background: "#f1f5f9", color: "#334155" }}>
                                {cfg.draft.projectCode}
                              </span>
                            )}
                            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
                              {cfg.draft.projectType || "Project"}
                            </span>
                          </>
                        )}
                      </div>
                    )}

                    {/* Pipeline hint when unassigned */}
                    {!isPlaced && !cfg && (line.pipelineHint || line.pipelineJob) && (
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginTop: "8px" }}>
                        <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", padding: "2px 8px", borderRadius: "6px", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                          {line.pipelineJob?.jobName
                            ? `In pipeline: ${cleanUserFacingText(line.pipelineJob.jobName)}`
                            : cleanUserFacingText(line.pipelineHint)}
                        </span>
                      </div>
                    )}

                    {/* Per-line action buttons */}
                    {!isPlaced && (
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", marginTop: "8px" }}>
                        {!cfg ? (
                          <>
                            {(line.pipelineJob || line.pipelineHint) && (
                              <button
                                type="button"
                                className="triage-btn"
                                disabled={isAccepting || isResolvingPipe}
                                onClick={() => handlePipelineQuickAssignClick(lIdx)}
                                style={{
                                  fontSize: "var(--pma-text-sm, 12px)",
                                  fontWeight: "600",
                                  padding: "4px 10px",
                                  borderRadius: "6px",
                                  border: "1px solid #f59e0b",
                                  background: "#fffbeb",
                                  color: "#92400e",
                                  cursor: isAccepting || isResolvingPipe ? "default" : "pointer",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "5px",
                                }}
                              >
                                {isResolvingPipe ? <><Spinner size={10} color="#92400e" /> Loading...</> : "Confirm pipeline job & assign"}
                              </button>
                            )}
                            <button
                              type="button"
                              className="triage-btn"
                              disabled={isAccepting}
                              onClick={() => setExploreState({ lineIdx: lIdx, initialTab: "Confirmed", initialSearchQuery: "" })}
                              style={{
                                fontSize: "var(--pma-text-sm, 12px)",
                                fontWeight: "600",
                                padding: "4px 10px",
                                borderRadius: "6px",
                                border: "1px solid #fdba74",
                                background: "#fff7ed",
                                color: "#c2410c",
                                cursor: isAccepting ? "default" : "pointer",
                              }}
                            >
                              Select job
                            </button>
                            <button
                              type="button"
                              className="triage-btn"
                              disabled={isAccepting}
                              onClick={() => openNewJobModalForLine(lIdx)}
                              style={{
                                fontSize: "var(--pma-text-sm, 12px)",
                                fontWeight: "600",
                                padding: "4px 10px",
                                borderRadius: "6px",
                                border: "1px solid #93c5fd",
                                background: "#eff6ff",
                                color: "#1d4ed8",
                                cursor: isAccepting ? "default" : "pointer",
                              }}
                            >
                              Create new job
                            </button>
                          </>
                        ) : (
                          <>
                            {(cfg.kind === "existing_job" || cfg.kind === "promote_pipeline") && (
                              <button
                                type="button"
                                className="triage-btn"
                                disabled={isAccepting || configuringLineIdx === lIdx}
                                onClick={() => handleConfigureExistingOrPipelineLine(lIdx)}
                                style={{
                                  fontSize: "var(--pma-text-xs, 11.5px)",
                                  fontWeight: "600",
                                  padding: "4px 9px",
                                  borderRadius: "6px",
                                  border: "1px solid #93c5fd",
                                  background: "#eff6ff",
                                  color: "#1d4ed8",
                                  cursor: isAccepting || configuringLineIdx === lIdx ? "default" : "pointer",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "4px",
                                }}
                              >
                                {configuringLineIdx === lIdx ? <><Spinner size={10} color="#1d4ed8" /> Loading...</> : "Configure"}
                              </button>
                            )}
                            {(cfg.kind === "existing_job" || cfg.kind === "promote_pipeline") && typeof onViewJob === "function" && (
                              <button
                                type="button"
                                className="triage-btn"
                                onClick={() =>
                                  onViewJob({
                                    ...(targetClientId ? { clientId: targetClientId } : {}),
                                    clientName: targetClientName || selectedClient?.clientName || "",
                                    endClientName: cfg.clientName || "",
                                    jobName: cfg.jobName,
                                    projectCode: cfg.projectCode || "",
                                    rowNum: cfg.kind === "promote_pipeline" ? cfg.pipelineRow : cfg.jobRow,
                                    ...(cfg.jobUuid ? { jobUuid: cfg.jobUuid } : {}),
                                    tabName: cfg.kind === "promote_pipeline" ? "Pipeline" : "Confirmed",
                                  })
                                }
                                style={{
                                  fontSize: "var(--pma-text-xs, 11.5px)",
                                  fontWeight: "600",
                                  padding: "4px 9px",
                                  borderRadius: "6px",
                                  border: "1px solid #cbd5e1",
                                  background: "#ffffff",
                                  color: "#334155",
                                  cursor: "pointer",
                                }}
                              >
                                View job
                              </button>
                            )}
                            {cfg.kind === "new_job" ? (
                              <button
                                type="button"
                                className="triage-btn"
                                disabled={effectiveDisabled}
                                onClick={() => openNewJobModalForLine(lIdx, line.jobKey)}
                                style={{
                                  fontSize: "var(--pma-text-xs, 11.5px)",
                                  fontWeight: "600",
                                  padding: "4px 9px",
                                  borderRadius: "6px",
                                  border: "1px solid #93c5fd",
                                  background: "#eff6ff",
                                  color: "#1d4ed8",
                                  cursor: isAccepting ? "default" : "pointer",
                                }}
                              >
                                Edit new job
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="triage-btn"
                                disabled={effectiveDisabled}
                                onClick={() => openNewJobModalForLine(lIdx)}
                                style={{
                                  fontSize: "var(--pma-text-xs, 11.5px)",
                                  fontWeight: "600",
                                  padding: "4px 9px",
                                  borderRadius: "6px",
                                  border: "1px solid #93c5fd",
                                  background: "#eff6ff",
                                  color: "#1d4ed8",
                                  cursor: isAccepting ? "default" : "pointer",
                                }}
                              >
                                Create new job
                              </button>
                            )}
                            <button
                              type="button"
                              className="triage-btn"
                              disabled={isAccepting}
                              onClick={() => setExploreState({ lineIdx: lIdx, initialTab: "Confirmed", initialSearchQuery: "" })}
                              style={{
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontWeight: "600",
                                padding: "4px 9px",
                                borderRadius: "6px",
                                border: "1px solid #fdba74",
                                background: "#fff7ed",
                                color: "#c2410c",
                                cursor: isAccepting ? "default" : "pointer",
                              }}
                            >
                              {cfg.kind === "new_job" ? "Select existing job" : "Change job"}
                            </button>
                            {isModifiedFromAuto && (
                              <button
                                type="button"
                                className="triage-btn"
                                disabled={isAccepting}
                                onClick={() => {
                                  const orig = line.originalSuggestion;
                                  if (!orig) return;
                                  setJobConfigsByKey((prev) => ({
                                    ...prev,
                                    [orig.jobKey]: prev[orig.jobKey] || { ...orig.config },
                                  }));
                                  updateLineAt(lIdx, {
                                    mode: "existing_job",
                                    enabled: true,
                                    jobKey: orig.jobKey,
                                    amount: orig.amount,
                                    isAutoSuggestion: true,
                                  });
                                }}
                                style={{
                                  fontSize: "var(--pma-text-xs, 11.5px)",
                                  fontWeight: "600",
                                  padding: "4px 9px",
                                  borderRadius: "6px",
                                  border: "1px solid #bae6fd",
                                  background: "#f0f9ff",
                                  color: "#0369a1",
                                  cursor: isAccepting ? "default" : "pointer",
                                }}
                              >
                                Reset to suggestion
                              </button>
                            )}
                            <button
                              type="button"
                              className="triage-btn"
                              disabled={isAccepting}
                              onClick={() => {
                                const nextLines = linesState.map((item, idx) =>
                                  idx === lIdx
                                    ? {
                                        ...item,
                                        mode: "unassigned",
                                        enabled: false,
                                        jobKey: null,
                                        isAutoSuggestion: false,
                                      }
                                    : item
                                );
                                setLinesState(nextLines);
                                setJobConfigsByKey((prev) => syncUneditedNewJobRevenue(nextLines, prev));
                              }}
                              style={{
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontWeight: "600",
                                padding: "4px 9px",
                                borderRadius: "6px",
                                border: "1px solid #cbd5e1",
                                background: "#ffffff",
                                color: "#64748b",
                                cursor: isAccepting ? "default" : "pointer",
                              }}
                            >
                              Clear
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Right: Editable £ amount */}
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      background: isPlaced ? "#f1f5f9" : "#ffffff",
                      padding: "4px 8px",
                    }}
                  >
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginRight: "4px" }}>£</span>
                    <input
                      type="number"
                      step="0.01"
                      disabled={isPlaced || effectiveDisabled}
                      value={line.amount}
                      onChange={(e) => {
                        const val = e.target.value;
                        const nextLines = linesState.map((item, idx) =>
                          idx === lIdx ? { ...item, amount: val } : item
                        );
                        setLinesState(nextLines);
                        setJobConfigsByKey((prev) => syncUneditedNewJobRevenue(nextLines, prev));
                      }}
                      style={{
                        width: "88px",
                        border: "none",
                        outline: "none",
                        fontSize: "var(--pma-text-input, 13px)",
                        fontWeight: "600",
                        color: "#0f172a",
                        background: "transparent",
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {cardError && (
        <div style={{ marginBottom: "12px", padding: "8px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12.5px)" }}>
          {cardError}
        </div>
      )}

      {aggregatedSummary.exceedsMaxTargets && (
        <div style={{ marginBottom: "12px", padding: "8px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12.5px)" }}>
          Split invoice placement is limited to 25 job allocations per request. Please split into two batches.
        </div>
      )}

      {/* Footer summary & submit */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap", paddingTop: "10px", borderTop: "1px solid #e2e8f0" }}>
        <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: aggregatedSummary.exceedsTotal ? "#b91c1c" : "#334155" }}>
          Selected total: {formatSignedGbp(aggregatedSummary.selectedTotal, { useCommas: false })}
          {Math.abs(invoiceTotalNum) > 0.005 ? ` of ${formatSignedGbp(invoiceTotalNum, { useCommas: false })}` : ""}
          {Math.abs(alreadyPlacedTotal) > 0.005 ? ` (${formatSignedGbp(alreadyPlacedTotal, { useCommas: false })} already placed)` : ""}
          {aggregatedSummary.exceedsTotal ? ` (exceeds ${docLabel} total)` : ""}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
        {smartMatchingEnabled !== false && !isReadOnly && (
          <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569", cursor: "pointer" }}>
            <input type="checkbox" checked={rememberMapping} onChange={(e) => setRememberMapping(e.target.checked)} />
            Remember this mapping for future matches
          </label>
        )}
        <button
          type="button"
          className="triage-btn no-click-spinner"
          disabled={
            effectiveDisabled ||
            aggregatedSummary.targetCount === 0 ||
            aggregatedSummary.hasInvalidAmount ||
            aggregatedSummary.exceedsTotal ||
            aggregatedSummary.exceedsMaxTargets
          }
          onClick={handleSubmit}
          style={{
            padding: "9px 16px",
            borderRadius: "6px",
            fontSize: "var(--pma-text-base, 13px)",
            fontWeight: "600",
            border: "1px solid #0369a1",
            backgroundColor: "#0284c7",
            color: "#ffffff",
            cursor:
              isAccepting ||
              aggregatedSummary.targetCount === 0 ||
              aggregatedSummary.hasInvalidAmount ||
              aggregatedSummary.exceedsTotal ||
              aggregatedSummary.exceedsMaxTargets
                ? "not-allowed"
                : "pointer",
            opacity:
              isAccepting ||
              aggregatedSummary.targetCount === 0 ||
              aggregatedSummary.hasInvalidAmount ||
              aggregatedSummary.exceedsTotal ||
              aggregatedSummary.exceedsMaxTargets
                ? 0.6
                : 1,
            display: "inline-flex",
            alignItems: "center",
            gap: "8px",
          }}
        >
          {isAccepting ? (
            <>
              <Spinner color="white" />
              Saving...
            </>
          ) : (
            buttonLabel
          )}
        </button>
        </div>
      </div>

      {/* Explore Confirmed / Pipeline Jobs + Staged New Jobs Modal */}
      {exploreState && (
        <ExploreJobsModal
          isOpen={true}
          onClose={() => setExploreState(null)}
          clientId={targetClientId}
          clientName={selectedClient?.clientName || targetClientName}
          mode="invoice"
          alertItem={exploreAlertItem}
          isAdmin={isAdmin}
          allowPipelinePromotion={true}
          initialTab={exploreState.initialTab || "Confirmed"}
          initialSearchQuery={exploreState.initialSearchQuery || ""}
          stagedNewJobs={stagedNewJobsList}
          onSelectStagedNewJob={(snj) => {
            const lineIdx = exploreState.lineIdx;
            const jobKey = snj.jobKey;
            const nextLines = linesState.map((item, idx) =>
              idx === lineIdx
                ? {
                    ...item,
                    mode: "new_job",
                    enabled: true,
                    jobKey,
                    isAutoSuggestion: false,
                  }
                : item
            );
            setLinesState(nextLines);
            setJobConfigsByKey((prev) => syncUneditedNewJobRevenue(nextLines, prev));
            setExploreState(null);
          }}
          onSelectSlot={(jobRow, slotNum, slot, rowNum, createNewRow, customLabel) => {
            const lineIdx = exploreState.lineIdx;
            setExploreState(null);
            openPlaceModalForExistingJob(lineIdx, jobRow, slotNum, slot, rowNum, createNewRow, customLabel);
          }}
          onSelectPipelineJob={(pipeJob, crmMeta) => {
            const lineIdx = exploreState.lineIdx;
            setExploreState(null);
            openPlaceModalForPipelineJob(lineIdx, pipeJob, crmMeta);
          }}
          onViewJob={(job) => {
            onViewJob?.({
              ...(targetClientId ? { clientId: targetClientId } : {}),
              clientName: targetClientName || selectedClient?.clientName || "",
              endClientName: job.endClientName || job.client || "",
              jobName: job.jobName,
              projectCode: job.projectCode || "",
              rowNum: job.rowNum,
              ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
              tabName: job.tabName || "Confirmed",
            });
          }}
        />
      )}

      {/* Stage Placement Details Modal (Confirmed or Pipeline Promotion) */}
      {placeModalState && (
        <PlaceInvoiceModal
          isOpen={true}
          onClose={() => setPlaceModalState(null)}
          stageOnly={true}
          pipelinePromotion={placeModalState.pipelinePromotion}
          job={placeModalState.job}
          invoice={placeModalState.invoice}
          targetRowNum={placeModalState.targetRowNum}
          targetSlotNum={placeModalState.targetSlotNum}
          slot={placeModalState.slot}
          slotLabel={placeModalState.slotLabel}
          isRetainer={placeModalState.isRetainer}
          createNewRow={placeModalState.createNewRow}
          isAdmin={isAdmin}
          allowJobNameEdit={false}
          onConfirm={(confirmResult) => {
            const { mode, lineIdx, jobKey, job, targetRowNum, targetSlotNum, slotLabel, createNewRow } = placeModalState;
            const enrichedConfirm = {
              ...(confirmResult || {}),
              stagedAllocAmount: round2(parseAmt(placeModalState.invoice?.amount)),
            };
            const newConfig =
              mode === "promote_pipeline"
                ? {
                    kind: "promote_pipeline",
                    jobUuid: job?.jobUuid || null,
                    pipelineRow: job?.rows?.[0]?.rowNum || job?.rowNum || null,
                    clientName: job?.client || invoiceClient || targetClientName,
                    jobName: job?.jobName || "",
                    projectCode: job?.projectCode || "",
                    crmOverride: Boolean(enrichedConfirm?.crmOverride),
                    crmOverrideNote: String(enrichedConfirm?.crmOverrideNote || "").trim(),
                    confirmConfig: enrichedConfirm,
                    jobObj: job,
                  }
                : {
                    kind: "existing_job",
                    jobUuid: job?.jobUuid || null,
                    jobRow: job?.rows?.[0]?.rowNum || job?.rowNum || targetRowNum || null,
                    clientName: job?.client || invoiceClient || targetClientName,
                    jobName: job?.jobName || "",
                    projectCode: job?.projectCode || "",
                    targetRowNum: targetRowNum || job?.rows?.[0]?.rowNum || job?.rowNum || null,
                    slotNum: targetSlotNum || 1,
                    slotLabel: slotLabel || `Invoice ${targetSlotNum || 1}`,
                    createNewRow: Boolean(createNewRow),
                    updateClientName: Boolean(enrichedConfirm?.updateClientName),
                    newClientName: enrichedConfirm?.newClientName || invoiceClient || "",
                    confirmConfig: enrichedConfirm,
                    jobObj: job,
                  };

            const nextConfigs = {
              ...jobConfigsByKey,
              [jobKey]: newConfig,
            };
            const nextLines = linesState.map((item, idx) =>
              idx === lineIdx
                ? {
                    ...item,
                    mode: mode === "promote_pipeline" ? "promote_pipeline" : "existing_job",
                    enabled: true,
                    jobKey,
                    isAutoSuggestion: false,
                  }
                : item
            );
            setLinesState(nextLines);
            setJobConfigsByKey(syncUneditedNewJobRevenue(nextLines, nextConfigs));
            setPlaceModalState(null);
          }}
        />
      )}

      {/* Stage New Job Modal */}
      {newJobModalState && (
        <InvoicesNewJobModal
          stageOnly={true}
          initialDraft={newJobModalState.initialDraft}
          newJobData={{ inv: newJobModalState.inv }}
          invoicesClient={{
            clientId: targetClientId,
            clientName: selectedClient?.clientName || clientInfo?.clientName || targetClientName,
            defaultDaysToPay: clientInfo?.defaultDaysToPay || selectedClient?.defaultDaysToPay || undefined,
          }}
          onClose={() => setNewJobModalState(null)}
          onMarkPullPending={() => {}}
          onStage={(stagedDraft) => {
            const jobKey = `new:${stagedDraft.stagedId}`;
            const lineIdx = newJobModalState.lineIdx;
            setJobConfigsByKey((prev) => ({
              ...prev,
              [jobKey]: {
                kind: "new_job",
                draft: stagedDraft,
              },
            }));
            updateLineAt(lineIdx, {
              mode: "new_job",
              enabled: true,
              jobKey,
              isAutoSuggestion: false,
            });
            setNewJobModalState(null);
          }}
        />
      )}
    </div>
  );
}
