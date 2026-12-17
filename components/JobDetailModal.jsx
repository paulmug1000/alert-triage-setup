import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import Spinner from "./Spinner";
import Skeleton from "./Skeleton";
import UnevenSplitModal from "./UnevenSplitModal";
import InvoicesEditModal from "./InvoicesEditModal";
import DirectCostsEditModal from "./DirectCostsEditModal";
import AssignAccountingItemsModal from "./AssignAccountingItemsModal";
import InvoiceDetailsModal from "./InvoiceDetailsModal";
import RetainerChangeSendDatesModal from "./RetainerChangeSendDatesModal";
import ConvertVariableRetainerModal from "./ConvertVariableRetainerModal";
import InvoiceCostMonthControl from "./InvoiceCostMonthControl";
import FormulaOverrideConfirmModal from "./FormulaOverrideConfirmModal";
import CrmOverrideUnlockModal from "./CrmOverrideUnlockModal";
import JobCommissionsModal from "./JobCommissionsModal";
import { useClientCommissions } from "../hooks/useClientCommissions";
import {
  canUserOverrideCrm,
  isCrmJobFieldLocked,
  normalizeOverrideProjectCode,
} from "../utils/crmSyncPermissions";
import { extractSplitMonths } from "../services/splitHelper";
import CellNoteModal from "./CellNoteModal";
import NoteIndicatorButton from "./NoteIndicatorButton";
import PmaClientNoteBadge from "./PmaClientNoteBadge";
import { buildJobNoteKey, buildJobNoteLabel } from "../utils/pulseNotesKeys";
import PlaceholderPill, { isAutoPlaceholder, generatePlaceholderInvoiceRef } from "./PlaceholderPill";
import {
  JobDateInput,
  parseSheetDate,
  addMonths,
  toSheetDateFormat,
  formatCurrency,
  parseLikelihoodValue,
  getJobFinancialMetrics
} from "./JobsView";
import {
  isPlaceholderInvoice,
  isDraftInvoice,
  isPlaceholderExpense,
  getRetainerRowMonthLabel,
  hasActiveAccountingIntegration,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
  isCrmDeal,
  getCrmDisplayName,
  calculatePaymentDate,
  groupSlotItemsForDisplay,
  parseVariableRetainerTag,
  NO_END_DATE_SHEET_VALUE,
  isNoEndDateSentinel,
  stripCurrency,
  INVOICE_STATUS_OPTIONS,
  canonicalizeInvoiceStatus,
  sanitizeSpreadsheetTerms,
  formatLikelihood,
  normalizeLikelihoodInput,
  validateDateRange,
  evaluateVariableRetainerConversionEligibility,
  extractJobRawSlotsForEligibility
} from "../utils/helpers";
import {
  computeMatchInvoicedRevenueTarget,
  computeJobCostingContractorFromBills,
  computeMatchBilledDirectCostsTarget,
  computeMatchBilledContractorCostsTarget,
} from "../utils/jobItemsHelpers";
import CrmSyncBadge, { CrmSyncIcon } from "./CrmSyncBadge";
import ExternalSheetLinkModal, { ExternalSheetSyncIcon } from "./ExternalSheetLinkModal";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useAuth } from "../hooks/useAuth";

function matchTargetJob(jobs, target) {
  if (!Array.isArray(jobs) || !target) return null;
  const rawCode = String(target?.projectCode || "").trim().toLowerCase();
  const targetProjectCode = ["-", "n/a", "none"].includes(rawCode) ? "" : rawCode;
  const targetJobName = String(target?.jobName || "").trim().toLowerCase();
  const targetEndClient = String(target?.endClientName || (target?.client && typeof target.client === "string" ? target.client : "")).trim().toLowerCase();
  const targetRow = target?.rowNum ? Number(target.rowNum) : null;
  const targetTab = String(target?.tabName || "").trim().toLowerCase();
  const targetJobUuid = String(target?.jobUuid || "").trim();
  const targetRetainerSeriesId = String(target?.retainerSeriesId || "").trim();

  let found = null;
  const tabMatches = (j) => !targetTab || String(j.tabName || "").toLowerCase() === targetTab;

  // 0. Match by authoritative Job UUID when present
  if (targetJobUuid) {
    const matchesUuid = (j) =>
      j.jobUuid === targetJobUuid || (j.rows || []).some((r) => r.jobUuid === targetJobUuid);
    found = jobs.find((j) => tabMatches(j) && matchesUuid(j)) || jobs.find(matchesUuid) || null;
    if (found) return found;
  }

  // 0b. Match by authoritative Retainer Series ID when present (e.g. retainer commission alerts)
  if (targetRetainerSeriesId) {
    const matchesSeries = (j) =>
      j.retainerSeriesId === targetRetainerSeriesId ||
      (j.rows || []).some((r) => r.retainerSeriesId === targetRetainerSeriesId);
    found = jobs.find((j) => tabMatches(j) && matchesSeries(j)) || jobs.find(matchesSeries) || null;
    if (found) return found;
  }

  // 1. Match by Project Code (disambiguated when shared across variable-rate retainer months)
  if (targetProjectCode) {
    let codeMatches = jobs.filter(
      (j) => tabMatches(j) && String(j.projectCode || j.rows?.[0]?.projectCode || "").trim().toLowerCase() === targetProjectCode
    );
    if (codeMatches.length === 0) {
      codeMatches = jobs.filter(
        (j) => String(j.projectCode || j.rows?.[0]?.projectCode || "").trim().toLowerCase() === targetProjectCode
      );
    }
    if (codeMatches.length === 1) {
      found = codeMatches[0];
    } else if (codeMatches.length > 1) {
      const disambiguate = (list) => {
        if (list.length === 1) return list[0];
        if (list.length > 1 && targetRow) {
          return list.find((j) => (j.rows || []).some((r) => Number(r.rowNum) === targetRow)) || list[0];
        }
        return list[0] || null;
      };
      if (targetEndClient && targetJobName) {
        const byClientAndJob = codeMatches.filter((j) => {
          const jClient = String(j.client || j.rows?.[0]?.client || "").trim().toLowerCase();
          const jJob = String(j.jobName || j.rows?.[0]?.jobName || "").trim().toLowerCase();
          return jClient === targetEndClient && jJob === targetJobName;
        });
        if (byClientAndJob.length > 0) found = disambiguate(byClientAndJob);
      }
      if (!found && targetJobName) {
        const byJobName = codeMatches.filter((j) => {
          const jJob = String(j.jobName || j.rows?.[0]?.jobName || "").trim().toLowerCase();
          return jJob === targetJobName;
        });
        if (byJobName.length > 0) found = disambiguate(byJobName);
      }
      if (!found && targetRow) {
        found = codeMatches.find((j) => (j.rows || []).some((r) => Number(r.rowNum) === targetRow)) || null;
      }
      if (!found) {
        found = codeMatches[0];
      }
    }
  }

  // 2. Match by End Client Name + Job Name (Exact normalized)
  if (!found && targetJobName && targetEndClient) {
    const matches = jobs.filter((j) => {
      if (!tabMatches(j)) return false;
      const jClient = String(j.client || j.rows?.[0]?.client || "").trim().toLowerCase();
      const jJob = String(j.jobName || j.rows?.[0]?.jobName || "").trim().toLowerCase();
      return jClient === targetEndClient && jJob === targetJobName;
    });

    if (matches.length === 1) {
      found = matches[0];
    } else if (matches.length > 1) {
      if (targetRow) {
        found = matches.find((j) => (j.rows || []).some((r) => Number(r.rowNum) === targetRow)) || matches[0];
      } else {
        found = matches[0];
      }
    } else {
      const anyTabMatches = jobs.filter((j) => {
        const jClient = String(j.client || j.rows?.[0]?.client || "").trim().toLowerCase();
        const jJob = String(j.jobName || j.rows?.[0]?.jobName || "").trim().toLowerCase();
        return jClient === targetEndClient && jJob === targetJobName;
      });
      if (anyTabMatches.length === 1) {
        found = anyTabMatches[0];
      } else if (anyTabMatches.length > 1 && targetRow) {
        found = anyTabMatches.find((j) => (j.rows || []).some((r) => Number(r.rowNum) === targetRow)) || anyTabMatches[0];
      }
    }
  }

  // 3. Match by End Client Name + Job Name (Flexible contains / trimmed)
  if (!found && targetJobName && targetEndClient) {
    const flexMatches = jobs.filter((j) => {
      if (!tabMatches(j)) return false;
      const jClient = String(j.client || j.rows?.[0]?.client || "").trim().toLowerCase();
      const jJob = String(j.jobName || j.rows?.[0]?.jobName || "").trim().toLowerCase();
      const clientMatch = jClient === targetEndClient || jClient.includes(targetEndClient) || targetEndClient.includes(jClient);
      const jobMatch = jJob === targetJobName || jJob.includes(targetJobName) || targetJobName.includes(jJob);
      return clientMatch && jobMatch;
    });
    if (flexMatches.length === 1) {
      found = flexMatches[0];
    } else if (flexMatches.length > 1 && targetRow) {
      found = flexMatches.find((j) => (j.rows || []).some((r) => Number(r.rowNum) === targetRow)) || flexMatches[0];
    }
  }

  // 4. Match by Job Name alone (if unique)
  if (!found && targetJobName) {
    const jobOnlyMatches = jobs.filter((j) => {
      if (!tabMatches(j)) return false;
      const jJob = String(j.jobName || j.rows?.[0]?.jobName || "").trim().toLowerCase();
      return jJob === targetJobName || jJob.includes(targetJobName) || targetJobName.includes(jJob);
    });
    if (jobOnlyMatches.length === 1) {
      found = jobOnlyMatches[0];
    } else if (jobOnlyMatches.length > 1 && targetRow) {
      found = jobOnlyMatches.find((j) => (j.rows || []).some((r) => Number(r.rowNum) === targetRow));
    }
  }

  // 5. Match by row number as LAST RESORT (Fragile fallback only)
  if (!found && targetRow) {
    if (targetTab) {
      found = jobs.find(
        (j) =>
          String(j.tabName || "").toLowerCase() === targetTab &&
          (j.rows || []).some((r) => Number(r.rowNum) === targetRow)
      );
    }
    if (!found) {
      found = jobs.find((j) => (j.rows || []).some((r) => Number(r.rowNum) === targetRow));
    }
  }

  return found;
}

export default function JobDetailModal({
  isOpen,
  target,
  onClose,
  onMarkPullPending,
  isAdmin: propIsAdmin,
  onJobSaved,
  onSaved
}) {
  const hasSavedChangesRef = useRef(false);
  const handleCloseModal = useCallback(() => {
    if (typeof onClose === "function") {
      onClose(hasSavedChangesRef.current);
    }
  }, [onClose]);
  const { allClientsMap } = useAppGlobals();
  const [internalClientsMap, setInternalClientsMap] = useState(null);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [job, setJob] = useState(null);
  const jobRef = useRef(null);
  jobRef.current = job;
  const loadedTargetKeyRef = useRef("");
  const [productLines, setProductLines] = useState([]);
  const [leadSources, setLeadSources] = useState([]);
  const [draftEdits, setDraftEdits] = useState({});
  const [saving, setSaving] = useState(false);
  const [recentlySaved, setRecentlySaved] = useState(false);
  const mobileViewport = useMobileVisualViewport(isOpen);
  const bodyRef = useRef(null);
  const [allJobs, setAllJobs] = useState([]);
  const auth = useAuth();
  const user = auth?.user;
  const isAdmin = propIsAdmin !== undefined
    ? Boolean(propIsAdmin)
    : Boolean(!user?.isReadOnly && (user?.isAdmin || user?.role === "Admin"));
  const isSysAdmin = Boolean(
    !user?.isReadOnly &&
    (user?.isAdmin || user?.role === "Admin") &&
    (propIsAdmin === undefined || Boolean(propIsAdmin))
  );
  const [crmOverrideUnlocked, setCrmOverrideUnlocked] = useState(false);
  const [crmOverrideNote, setCrmOverrideNote] = useState("");
  const [showCrmUnlockModal, setShowCrmUnlockModal] = useState(false);
  const [crmFieldLocks, setCrmFieldLocks] = useState(null);
  const [crmOverridesByCode, setCrmOverridesByCode] = useState({});
  const [resolvingOverride, setResolvingOverride] = useState(false);
  const prevUnlockTargetKeyRef = useRef("");
  const [crmTool, setCrmTool] = useState(() => target?.crmTool || target?.client?.crmTool || null);
  const [crmDrives, setCrmDrives] = useState(() => target?.crmDrives || target?.client?.crmDrives || null);
  const [splitEnabled, setSplitEnabled] = useState(() => Boolean(target?.splitEnabled ?? target?.client?.splitEnabled ?? false));
  const [externalSheetLinkingEnabled, setExternalSheetLinkingEnabled] = useState(false);
  const [extLinkToggle, setExtLinkToggle] = useState(false);
  const [extLinkModalField, setExtLinkModalField] = useState(null);
  const [unlinkingExt, setUnlinkingExt] = useState(false);
  const [noEndDateRetainerMonths, setNoEndDateRetainerMonths] = useState(18);
  const [clientJobCostingMeta, setClientJobCostingMeta] = useState({
    isJobCosting: false,
    standardChargeOutRate: 0,
    contractorDayRate: 0,
    commissionsEnabled: false,
  });
  const [hasAccountingIntegration, setHasAccountingIntegration] = useState(() => {
    return Boolean(
      target?.hasAccountingIntegration ||
      target?.client?.hasAccountingIntegration ||
      hasActiveAccountingIntegration(target?.client?.accountingTool)
    );
  });
  const [reloadTrigger, setReloadTrigger] = useState(0);

  // Sub-modals state
  const [invoicesEditSlot, setInvoicesEditSlot] = useState(null);
  const [directCostsEditSlot, setDirectCostsEditSlot] = useState(null);
  const [assignModalType, setAssignModalType] = useState(null);
  const [viewingInvoiceDetails, setViewingInvoiceDetails] = useState(null);
  const [jobsEditSplit, setJobsEditSplit] = useState(null);
  const [cellNoteModalConfig, setCellNoteModalConfig] = useState(null);
  const [retainerChangeSendDates, setRetainerChangeSendDates] = useState(null);
  const [showConvertVarModal, setShowConvertVarModal] = useState(false);
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);
  const [commissionsModalDeal, setCommissionsModalDeal] = useState(null);
  const [draftInvoices, setDraftInvoices] = useState([]);
  const [invoicesModified, setInvoicesModified] = useState(false);
  const [hasRechargedExpenses, setHasRechargedExpenses] = useState(false);

  // Combine global map and fallback loaded map
  const activeClientsMap = useMemo(() => {
    return { ...(allClientsMap || {}), ...(internalClientsMap || {}) };
  }, [allClientsMap, internalClientsMap]);

  // Helper to find clientId and client object across target properties and activeClientsMap
  const resolvedClientInfo = useMemo(() => {
    let client = (target?.client && typeof target.client === "object") ? { ...target.client } : {};
    let clientId =
      target?.clientId ||
      client?.clientId ||
      null;

    const candidateNames = [
      target?.clientName,
      client?.clientName,
      client?.name,
      target?.endClientName
    ].filter(Boolean);

    let matched = null;
    let matchedKeyName = "";
    if (activeClientsMap && Object.keys(activeClientsMap).length > 0) {
      for (const name of candidateNames) {
        const trimmed = String(name).trim();
        const trimmedLower = trimmed.toLowerCase();
        if (activeClientsMap[trimmed]) {
          matched = activeClientsMap[trimmed];
          matchedKeyName = matched.clientName || trimmed;
          break;
        }
        for (const [k, v] of Object.entries(activeClientsMap)) {
          if (!v || typeof v !== "object") continue;
          const vNameLower = String(v.clientName || k || "").trim().toLowerCase();
          if (vNameLower === trimmedLower || String(k).trim().toLowerCase() === trimmedLower) {
            matched = v;
            matchedKeyName = v.clientName || k;
            break;
          }
        }
        if (matched) break;
      }

      if (!matched && clientId) {
        for (const [k, v] of Object.entries(activeClientsMap)) {
          if (!v || typeof v !== "object") continue;
          if (v.clientId === clientId) {
            matched = v;
            matchedKeyName = v.clientName || k;
            break;
          }
        }
      }

      if (matched) {
        if (!clientId) {
          clientId = matched.clientId || null;
        }
        const cleanClientObj = Object.fromEntries(
          Object.entries(client || {}).filter(([, v]) => v !== undefined && v !== null && v !== "")
        );
        client = {
          ...matched,
          ...cleanClientObj,
          clientId,
          clientName: cleanClientObj.clientName || matchedKeyName || matched.clientName || "",
          splitEnabled: client?.splitEnabled !== undefined ? client.splitEnabled : matched?.splitEnabled,
        };
      }
    }

    if (!matched && clientId) {
      client.clientId = clientId;
      if (!client.clientName && target?.clientName) {
        client.clientName = target.clientName;
      }
    }

    return { client, clientId };
  }, [target, activeClientsMap]);

  const {
    data: commissionsData,
    reload: reloadCommissions,
    getDealCommissionSummary,
    getDealAgreements,
  } = useClientCommissions({
    clientId: resolvedClientInfo?.clientId || "",
    clientName: resolvedClientInfo?.client?.clientName || target?.clientName || "",
    surface: "pma",
    enabled: Boolean(isOpen && resolvedClientInfo?.clientId && clientJobCostingMeta.commissionsEnabled),
  });

  useEffect(() => {
    if (target?.hasAccountingIntegration !== undefined) {
      setHasAccountingIntegration(Boolean(target.hasAccountingIntegration));
    } else if (resolvedClientInfo?.client?.hasAccountingIntegration !== undefined) {
      setHasAccountingIntegration(Boolean(resolvedClientInfo.client.hasAccountingIntegration));
    } else if (resolvedClientInfo?.client?.accountingTool) {
      setHasAccountingIntegration(hasActiveAccountingIntegration(resolvedClientInfo.client.accountingTool));
    }

    if (target?.crmTool !== undefined) {
      setCrmTool(target.crmTool);
    } else if (resolvedClientInfo?.client?.crmTool !== undefined) {
      setCrmTool(resolvedClientInfo.client.crmTool);
    }
    if (target?.crmDrives !== undefined) {
      setCrmDrives(target.crmDrives);
    } else if (resolvedClientInfo?.client?.crmDrives !== undefined) {
      setCrmDrives(resolvedClientInfo.client.crmDrives);
    }
    if (target?.splitEnabled !== undefined) {
      setSplitEnabled(Boolean(target.splitEnabled));
    } else if (resolvedClientInfo?.client?.splitEnabled !== undefined) {
      setSplitEnabled(Boolean(resolvedClientInfo.client.splitEnabled));
    }
  }, [target, resolvedClientInfo]);

  // Fetch job details on-demand when opened
  useEffect(() => {
    if (!isOpen) {
      loadedTargetKeyRef.current = "";
      prevUnlockTargetKeyRef.current = "";
      setCrmOverrideUnlocked(false);
      setCrmOverrideNote("");
      setShowCrmUnlockModal(false);
      setJob(null);
      setDraftEdits({});
      setError(null);
      setLoading(false);
      setClientJobCostingMeta({
        isJobCosting: false,
        standardChargeOutRate: 0,
        contractorDayRate: 0,
        commissionsEnabled: false,
      });
      return;
    }

    let isMounted = true;
    let { clientId } = resolvedClientInfo;
    const initialTargetTab = (target?.tabName === "Confirmed" || target?.tabName === "Pipeline") ? target.tabName : "All";
    const targetKey = JSON.stringify({
      clientId: clientId || "",
      tabName: target?.tabName || "",
      jobUuid: target?.jobUuid || "",
      retainerSeriesId: target?.retainerSeriesId || "",
      rowNum: target?.rowNum || "",
      jobName: target?.jobName || "",
      endClientName: target?.endClientName || (typeof target?.client === "string" ? target.client : "") || "",
      projectCode: target?.projectCode || ""
    });
    if (prevUnlockTargetKeyRef.current !== targetKey) {
      prevUnlockTargetKeyRef.current = targetKey;
      setCrmOverrideUnlocked(false);
      setCrmOverrideNote("");
      setShowCrmUnlockModal(false);
    }
    const isSilentRefresh = Boolean(
      reloadTrigger > 0 &&
      jobRef.current &&
      loadedTargetKeyRef.current &&
      loadedTargetKeyRef.current === targetKey
    );

    const executeFetch = async (resolvedClientId, queryTab = initialTargetTab) => {
      if (!isSilentRefresh) {
        setLoading(true);
        setError(null);
        setJob(null);
        setDraftEdits({});
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 35000);

      try {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            action: "get_all_client_jobs",
            clientId: resolvedClientId,
            tabName: queryTab,
            bypassCache: reloadTrigger > 0
          })
        });
        clearTimeout(timeoutId);
        const data = await res.json();
        if (!isMounted) return;

        if (data.success && Array.isArray(data.jobs)) {
          setAllJobs(data.jobs);
          if (data.productLines) setProductLines(data.productLines);
          if (data.leadSources) setLeadSources(data.leadSources);
          if (data.hasAccountingIntegration !== undefined) setHasAccountingIntegration(Boolean(data.hasAccountingIntegration));
          if (data.crmTool) setCrmTool(data.crmTool);
          if (data.crmDrives) setCrmDrives(data.crmDrives);
          if (data.crmFieldLocks !== undefined) setCrmFieldLocks(data.crmFieldLocks || null);
          if (data.crmOverridesByCode !== undefined) setCrmOverridesByCode(data.crmOverridesByCode || {});
          if (data.splitEnabled !== undefined) setSplitEnabled(Boolean(data.splitEnabled));
          if (data.externalSheetLinkingEnabled !== undefined) setExternalSheetLinkingEnabled(Boolean(data.externalSheetLinkingEnabled));
          if (typeof data.noEndDateRetainerMonths === "number") setNoEndDateRetainerMonths(data.noEndDateRetainerMonths);
          setClientJobCostingMeta({
            isJobCosting: Boolean(data.isJobCosting),
            standardChargeOutRate: Number(data.standardChargeOutRate) || 0,
            contractorDayRate: Number(data.contractorDayRate) || 0,
            commissionsEnabled: Boolean(data.commissionsEnabled),
          });

          const found = matchTargetJob(data.jobs, target);

          if (found) {
            loadedTargetKeyRef.current = targetKey;
            setJob(found);
          } else if (queryTab !== "All") {
            // Fallback: If not found in the specific target tab, query "All" tabs
            await executeFetch(resolvedClientId, "All");
            return;
          } else {
            if (isSilentRefresh) {
              console.warn("Silent refresh did not match target job; keeping loaded state.");
            } else {
              const rawCode = String(target?.projectCode || "").trim().toLowerCase();
              const targetProjectCode = ["-", "n/a", "none"].includes(rawCode) ? "" : rawCode;
              const targetJobName = String(target?.jobName || "").trim().toLowerCase();
              const targetEndClient = String(target?.endClientName || (target?.client && typeof target.client === "string" ? target.client : "")).trim().toLowerCase();
              const targetRow = target?.rowNum ? Number(target.rowNum) : null;
              const desc = [
                targetProjectCode ? `[${target.projectCode}]` : null,
                targetEndClient ? targetEndClient : null,
                target.jobName ? `"${target.jobName}"` : null,
                isSysAdmin && targetRow ? `(row ${targetRow})` : null
              ].filter(Boolean).join(" ");
              setError(`Job ${desc} could not be found in ${isSysAdmin ? "the client sheet" : "Pulse"}.`);
            }
          }
        } else if (isSilentRefresh) {
          console.warn("Silent refresh returned error; keeping loaded state:", data.error);
        } else {
          const rawErr = data.error || `Failed to load job details from ${isSysAdmin ? "spreadsheet" : "Pulse"}.`;
          setError(isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        }
      } catch (err) {
        clearTimeout(timeoutId);
        if (!isMounted) return;
        if (isSilentRefresh) {
          console.warn("Silent refresh failed/timed out; keeping loaded state:", err?.message || err);
        } else if (err.name === "AbortError") {
          setError(
            isSysAdmin
              ? "Loading timed out. The client spreadsheet is currently undergoing a heavy recalculation in Google Sheets. Please click 'Try again' in a moment."
              : "Loading timed out. Client data is currently updating in the background. Please click 'Try again' in a moment."
          );
        } else {
          const rawErr = err?.message || (isSysAdmin ? "Failed to fetch job details from spreadsheet." : "Failed to fetch job details.");
          setError(isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        }
      } finally {
        if (isMounted && !isSilentRefresh) setLoading(false);
      }
    };

    const resolveAndFetch = async () => {
      if (clientId) {
        await executeFetch(clientId);
        return;
      }

      // If clientId wasn't in activeClientsMap and activeClientsMap is empty, try fetching all clients dynamically
      if (!activeClientsMap || Object.keys(activeClientsMap).length === 0) {
        if (!isSilentRefresh) setLoading(true);
        let dynamicClientId = null;
        try {
          const clientsRes = await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "get_all_clients" })
          });
          const clientsData = await clientsRes.json();
          if (clientsData.success && clientsData.clientsMap) {
            if (isMounted) setInternalClientsMap(clientsData.clientsMap);
            const candidateNames = [
              target?.clientName,
              target?.client?.clientName,
              target?.client?.name,
              target?.endClientName
            ].filter(Boolean);

            for (const name of candidateNames) {
              const trimmed = String(name).trim();
              if (clientsData.clientsMap[trimmed]) {
                const matched = clientsData.clientsMap[trimmed];
                dynamicClientId = matched.clientId || null;
                break;
              }
              const lower = trimmed.toLowerCase();
              const foundKey = Object.keys(clientsData.clientsMap).find((k) => k.toLowerCase() === lower);
              if (foundKey && clientsData.clientsMap[foundKey]) {
                const matched = clientsData.clientsMap[foundKey];
                dynamicClientId = matched.clientId || null;
                break;
              }
            }
          }
        } catch (_) { }

        if (dynamicClientId) {
          await executeFetch(dynamicClientId);
          return;
        }
      }

      // If still no sheet ID found
      if (isMounted && !isSilentRefresh) {
        setLoading(false);
        setJob(null);
        setDraftEdits({});
        const name = target?.clientName || target?.client?.clientName || target?.endClientName || "this client";
        setError(
          isSysAdmin
            ? `Client spreadsheet not found for "${name}". Please ensure the client has a valid Client Sheet URL configured in PMA.`
            : `Client data not found for "${name}".`
        );
      }
    };

    resolveAndFetch();

    return () => {
      isMounted = false;
    };
  }, [isOpen, target, resolvedClientInfo, activeClientsMap, reloadTrigger, isSysAdmin]);

  const isDirty = Object.keys(draftEdits).length > 0 || invoicesModified;

  useModalEscape(Boolean(isOpen), handleCloseModal, {
    isSaving: Boolean(saving || resolvingOverride || unlinkingExt),
    hasUnsavedChanges: Boolean(isDirty),
    unsavedMessage:
      "You have unsaved changes to this job. If you close now, your pending changes will be lost.",
    onDiscard: () => {
      setDraftEdits({});
      setHasRechargedExpenses(false);
      setInvoicesModified(false);
      handleCloseModal();
    },
  });

  // Initialize draft invoices from job.rows whenever job loads
  useEffect(() => {
    setHasRechargedExpenses(false);
    if (!job || !job.rows) {
      setDraftInvoices([]);
      setInvoicesModified(false);
      return;
    }
    const items = [];
    job.rows.forEach((r) => {
      (r.invoiceSlots || []).forEach((s) => {
        const hasRef = Boolean(s.ref && String(s.ref).trim() !== "");
        const hasAmt = Boolean(s.amount && parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) > 0);
        const hasRech = Boolean(s.ofWhichRechgd && parseFloat(String(s.ofWhichRechgd).replace(/[£$€,\s]/g, "")) > 0);
        const hasData = hasRef || hasAmt || hasRech;
        if (hasData) {
          const isAuto = isAutoPlaceholder(s.ref);
          const isPlace = isPlaceholderInvoice(s.ref, s.status);
          const isReal = Boolean(hasRef && !isPlace);
          if (!isAuto) {
            items.push({
              id: `inv_${r.rowNum}_${s.slotNum}`,
              rowNum: r.rowNum,
              slotNum: s.slotNum,
              ref: isReal ? String(s.ref).trim() : "",
              amount: s.amount !== undefined ? String(stripCurrency(s.amount)) : "",
              sentDate: s.sentDate || "",
              daysToPay: s.daysToPay || 30,
              status: s.status || "",
              ofWhichRechgd: s.ofWhichRechgd !== undefined && s.ofWhichRechgd !== "" ? String(stripCurrency(s.ofWhichRechgd)) : "",
              costMonth: s.costMonth || "",
              isReal,
              isManual: !isReal,
              note: s.note || "",
              isDeleted: false
            });
          }
        }
      });
    });
    setDraftInvoices(items);
    setInvoicesModified(false);
  }, [job]);

  // Job helpers
  const parentRow = job?.rows?.[0] || {};
  const tabName = job?.tabName || parentRow.tabName || target?.tabName || "Confirmed";
  const isConfirmed = tabName.toLowerCase() === "confirmed";

  const effectiveCrmTool = crmTool || resolvedClientInfo?.client?.crmTool || user?.crmTool || null;
  const effectiveCrmDrives = crmDrives || resolvedClientInfo?.client?.crmDrives || user?.crmDrives || null;
  const crmDisplayName = useMemo(() => getCrmDisplayName(effectiveCrmTool), [effectiveCrmTool]);

  const isJobFromCrm = useMemo(() => {
    if (!job) return false;
    if (isCrmDeal(job, effectiveCrmTool, effectiveCrmDrives)) return true;
    if (hasActiveCrmIntegration(effectiveCrmTool) && isCrmDrivenTab(tabName, effectiveCrmDrives)) {
      const code = String(job?.projectCode || job?.rows?.[0]?.projectCode || "").trim();
      if (code && !["-", "n/a", "none"].includes(code.toLowerCase())) return true;
      if (String(effectiveCrmDrives || "").trim().toLowerCase() === "pipeandconf") return true;
    }
    return false;
  }, [job, effectiveCrmTool, effectiveCrmDrives, tabName]);

  const isReadOnly = Boolean(target?.isReadOnly || user?.isReadOnly);
  const canUnlockCrm = Boolean(canUserOverrideCrm(user) && !isReadOnly && isJobFromCrm);
  const isCrmUnlocked = Boolean(canUnlockCrm && crmOverrideUnlocked);
  const isJobLocked = Boolean(isReadOnly || (isJobFromCrm && !isCrmUnlocked));
  const isFieldLocked = (fieldKey) => {
    if (isReadOnly) return true;
    if (isCrmUnlocked) return false;
    return isCrmJobFieldLocked(
      { ...(job || {}), tabName },
      fieldKey,
      { crmTool: effectiveCrmTool, crmDrives: effectiveCrmDrives, crmFieldLocks }
    );
  };
  const getFieldLockTooltip = (fieldLocked) => (
    fieldLocked
      ? (isReadOnly ? "Read-only view" : `Locked — syncing with ${crmDisplayName}${canUnlockCrm ? ". Click Unlock to edit." : ""}`)
      : (isJobFromCrm && isCrmUnlocked
        ? `Manual override active (${crmDisplayName}): preserved for 14 days unless changed in ${crmDisplayName}.`
        : undefined)
  );
  const getFieldLockedStyle = (fieldLocked) => (
    fieldLocked
      ? { backgroundColor: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" }
      : {}
  );
  const lockTooltip = getFieldLockTooltip(isJobLocked);
  const lockedInputStyle = getFieldLockedStyle(isJobLocked);

  const jobProjectCodeNorm = normalizeOverrideProjectCode(job?.projectCode || parentRow?.projectCode || "");
  const jobOverride = (isJobFromCrm && jobProjectCodeNorm && crmOverridesByCode?.[jobProjectCodeNorm]) || null;

  if (!isOpen) return null;

  const getJobFieldValue = (fieldKey) => {
    if (draftEdits[fieldKey] !== undefined) return draftEdits[fieldKey];
    const raw = parentRow[fieldKey] !== undefined ? parentRow[fieldKey] : "";
    if ((fieldKey === "revenue" || fieldKey === "directCosts") && raw !== "" && raw !== null && raw !== undefined) {
      return formatCurrency(raw);
    }
    if (fieldKey === "likelihood" && raw !== "" && raw !== null && raw !== undefined) {
      return formatLikelihood(raw);
    }
    return raw;
  };

  const handleDraftFieldChange = (fieldKey, val) => {
    if (isFieldLocked(fieldKey)) return;
    setDraftEdits((prev) => {
      const next = { ...prev, [fieldKey]: val };
      if (fieldKey === "contractorCosts") {
        next.matchContractorToBills = false;
      } else if (fieldKey === "externalCosts") {
        const curMatched =
          prev.matchContractorToBills !== undefined
            ? Boolean(prev.matchContractorToBills)
            : Boolean(job?.matchContractorToBills || parentRow?.matchContractorToBills);
        const curJc = Boolean(job?.isJobCosting || clientJobCostingMeta?.isJobCosting);
        const curRet = String(
          prev.projectRetainer !== undefined ? prev.projectRetainer : (parentRow?.projectRetainer || "")
        ).toLowerCase().includes("retainer");
        if (curMatched && curJc && isConfirmed && !curRet) {
          const curExtNum = Math.max(0, parseFloat(String(stripCurrency(val) ?? "").replace(/[£$€,\s]/g, "")) || 0);
          const curRevNum = parseFloat(String(stripCurrency(prev.revenue !== undefined ? prev.revenue : parentRow?.revenue) ?? "").replace(/[£$€,\s]/g, "")) || 0;
          const rawPct = parseFloat(String((prev.propSuccFeePct !== undefined ? prev.propSuccFeePct : parentRow?.propSuccFeePct) ?? "").replace(/[%,\s]/g, ""));
          const succPct = !isNaN(rawPct) ? (rawPct > 1 ? rawPct / 100 : rawPct) : 0;
          const legacyFee = Math.max(0, curRevNum - curExtNum) * succPct;
          const curRealBills = getJobFinancialMetrics(job, false, true)?.realCostsReceived || 0;
          const lockedVal = computeJobCostingContractorFromBills({
            realAttachedBills: curRealBills,
            externalCosts: curExtNum,
            legacyPropSuccFeeAmt: legacyFee,
          });
          next.contractorCosts = formatCurrency(lockedVal);
        }
      }
      return next;
    });
  };

  const handleDiscardChanges = () => {
    if (isReadOnly) return;
    setDraftEdits({});
    setHasRechargedExpenses(false);
    if (job && job.rows) {
      const items = [];
      job.rows.forEach((r) => {
        (r.invoiceSlots || []).forEach((s) => {
          const hasRef = Boolean(s.ref && String(s.ref).trim() !== "");
          const hasAmt = Boolean(s.amount && parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) > 0);
          const hasRech = Boolean(s.ofWhichRechgd && parseFloat(String(s.ofWhichRechgd).replace(/[£$€,\s]/g, "")) > 0);
          if ((hasRef || hasAmt || hasRech) && !isAutoPlaceholder(s.ref)) {
            const isPlace = isPlaceholderInvoice(s.ref, s.status);
            const isReal = Boolean(hasRef && !isPlace);
            items.push({
              id: `inv_${r.rowNum}_${s.slotNum}`,
              rowNum: r.rowNum,
              slotNum: s.slotNum,
              ref: isReal ? String(s.ref).trim() : "",
              amount: s.amount !== undefined ? String(stripCurrency(s.amount)) : "",
              sentDate: s.sentDate || "",
              daysToPay: s.daysToPay || 30,
              status: s.status || "",
              ofWhichRechgd: s.ofWhichRechgd !== undefined && s.ofWhichRechgd !== "" ? String(stripCurrency(s.ofWhichRechgd)) : "",
              costMonth: s.costMonth || "",
              isReal,
              isManual: !isReal,
              note: s.note || "",
              isDeleted: false
            });
          }
        });
      });
      setDraftInvoices(items);
    }
    setInvoicesModified(false);
  };

  const handleRelockCrmJob = () => {
    const hasLockedDraft = Object.keys(draftEdits).some((k) =>
      isCrmJobFieldLocked({ ...(job || {}), tabName }, k, {
        crmTool: effectiveCrmTool,
        crmDrives: effectiveCrmDrives,
        crmFieldLocks,
      })
    ) || invoicesModified;
    if (hasLockedDraft) {
      if (!window.confirm("Discard unsaved changes and re-lock this job?")) return;
      handleDiscardChanges();
    }
    setCrmOverrideUnlocked(false);
    setCrmOverrideNote("");
  };

  const handleResolveActiveOverride = async (mode) => {
    const clientId = resolvedClientInfo?.clientId || "";
    const clientName = resolvedClientInfo?.client?.clientName || target?.clientName || "";
    if (!clientId || !jobProjectCodeNorm || resolvingOverride) return;
    setResolvingOverride(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resolve_crm_override",
          mode,
          clientId,
          clientName,
          projectCode: job?.projectCode || parentRow?.projectCode || jobProjectCodeNorm,
          includeStage: Boolean(jobOverride?.stageOverride?.forcedStage),
          clearConflict: Boolean(mode === "revert" && jobOverride?.conflictState?.kind),
        }),
      });
      const resData = await resp.json().catch(() => ({}));
      if (!resp.ok || !resData?.success) {
        alert(resData?.error || "Failed to update manual override.");
        return;
      }
      hasSavedChangesRef.current = true;
      setReloadTrigger((t) => t + 1);
      if (typeof onJobSaved === "function") onJobSaved({ rowNum: parentRow?.rowNum, crmOverrideResolved: mode });
      if (typeof onSaved === "function") onSaved({ rowNum: parentRow?.rowNum, crmOverrideResolved: mode });
    } catch (err) {
      alert(err?.message || "Failed to update manual override.");
    } finally {
      setResolvingOverride(false);
    }
  };

  // Active values
  const clientVal = getJobFieldValue("client");
  const jobNameVal = getJobFieldValue("jobName");
  const typeVal = getJobFieldValue("projectRetainer") || "Project";
  const isRetainer = String(typeVal).toLowerCase().includes("retainer");
  const revVal = getJobFieldValue("revenue");
  const rechVal = isConfirmed ? getJobFieldValue("rechargedExpenses") : "";
  const directCostsVal = getJobFieldValue("directCosts");
  const startDateVal = getJobFieldValue("startDate");
  const endDateVal = getJobFieldValue("endDate");
  const likelihoodVal = getJobFieldValue("likelihood");
  const dateConfVal = getJobFieldValue("dateConf");
  const leadSrcVal = getJobFieldValue("leadSrc");
  const prodLineVal = getJobFieldValue("prodLine");
  const vatVal = getJobFieldValue("vat") || "Yes";
  const projectCodeVal = getJobFieldValue("projectCode");
  const unevenSplitVal = getJobFieldValue("unevenSplit") || parentRow.unevenSplit || "";
  const isVarRetainer = Boolean(isRetainer && parseVariableRetainerTag(unevenSplitVal));
  const isFixedRetainer = isRetainer && !isVarRetainer;
  const effectiveIsJobCosting = Boolean(job?.isJobCosting || clientJobCostingMeta.isJobCosting);
  const effectiveCommissionsEnabled = Boolean(clientJobCostingMeta.commissionsEnabled);
  const jcChargeOutRate = Number(clientJobCostingMeta.standardChargeOutRate) || 2750;
  const jcDayRate = Number(clientJobCostingMeta.contractorDayRate) || 2000;

  const persistedMatchContractorToBills = Boolean(job?.matchContractorToBills || parentRow?.matchContractorToBills);
  const effectiveMatchContractorToBills = draftEdits.matchContractorToBills !== undefined
    ? Boolean(draftEdits.matchContractorToBills)
    : persistedMatchContractorToBills;

  const initialContractorOverride = (() => {
    const raw = String(parentRow?.contractorCosts ?? "").trim();
    if (!raw || raw === "—" || raw === "-") return "";
    const kNum = parseFloat(String(stripCurrency(raw) ?? "").replace(/[£$€,\s]/g, ""));
    const iNum = parseFloat(String(stripCurrency(parentRow?.jobRevenue || parentRow?.revenue) ?? "").replace(/[£$€,\s]/g, ""));
    if (!persistedMatchContractorToBills && !Number.isNaN(kNum) && !Number.isNaN(iNum) && iNum > 0 && jcChargeOutRate > 0) {
      const autoVal = (iNum / jcChargeOutRate) * jcDayRate;
      if (Math.abs(kNum - autoVal) <= 0.05) return "";
    }
    return formatCurrency(raw);
  })();

  const fixedVariableVal = draftEdits.fixedVariable !== undefined ? draftEdits.fixedVariable : (parentRow.fixedVariable || "Fixed");
  const contractorCostsVal = draftEdits.contractorCosts !== undefined ? draftEdits.contractorCosts : initialContractorOverride;
  const externalCostsVal = draftEdits.externalCosts !== undefined
    ? draftEdits.externalCosts
    : (parentRow.externalCosts !== undefined && parentRow.externalCosts !== "" ? formatCurrency(parentRow.externalCosts) : "");
  const propSuccFeePctVal = draftEdits.propSuccFeePct !== undefined ? draftEdits.propSuccFeePct : (parentRow.propSuccFeePct || "");
  const propSuccFeeRecVal = draftEdits.propSuccFeeRec !== undefined ? draftEdits.propSuccFeeRec : (parentRow.propSuccFeeRec || "");

  const jcTotals = (() => {
    const jobRevNum = parseFloat(String(stripCurrency(revVal) ?? "").replace(/[£$€,\s]/g, "")) || 0;
    const rawContractor = String(contractorCostsVal ?? "").trim();
    const hasManualContractor = rawContractor !== "";
    const manualContractorNum = hasManualContractor
      ? (parseFloat(String(stripCurrency(rawContractor) ?? "").replace(/[£$€,\s]/g, "")) || 0)
      : 0;
    const equivDays = hasManualContractor
      ? (jcDayRate > 0 ? manualContractorNum / jcDayRate : 0)
      : (jcChargeOutRate > 0 ? jobRevNum / jcChargeOutRate : 0);
    const equivContractorCosts = equivDays * jcDayRate;
    const extCostsNum = parseFloat(String(stripCurrency(externalCostsVal) ?? "").replace(/[£$€,\s]/g, "")) || 0;
    const succPctRaw = parseFloat(String(propSuccFeePctVal ?? "").replace(/[%,\s]/g, ""));
    const succPct = !isNaN(succPctRaw) ? (succPctRaw > 1 ? succPctRaw / 100 : succPctRaw) : 0;
    const propSuccFeeAmt = Math.max(0, jobRevNum - extCostsNum) * succPct;
    const totalDcNum = equivContractorCosts + extCostsNum + propSuccFeeAmt;
    return {
      equivDays,
      equivContractorCosts,
      extCostsNum,
      propSuccFeeAmt,
      totalDcNum,
      equivContractorFormatted: formatCurrency(equivContractorCosts),
      propSuccFeeAmtFormatted: formatCurrency(propSuccFeeAmt),
      totalDcFormatted: formatCurrency(totalDcNum),
    };
  })();

  // Distinct options
  const plOptions = Array.from(new Set([...(productLines || []), prodLineVal].filter(Boolean))).sort();
  const lsOptions = Array.from(new Set([...(leadSources || []), leadSrcVal].filter(Boolean))).sort();

  // Financial metrics (matches JobsView)
  const effectiveDirectCostsForDisplay = effectiveIsJobCosting ? jcTotals.totalDcFormatted : directCostsVal;
  const metrics = getJobFinancialMetrics(
    job,
    isRetainer,
    isConfirmed,
    revVal,
    effectiveDirectCostsForDisplay,
    noEndDateRetainerMonths,
    endDateVal,
    rechVal
  );
  const persistedMetrics = getJobFinancialMetrics(
    job,
    isRetainer,
    isConfirmed,
    undefined,
    undefined,
    noEndDateRetainerMonths
  );

  // Active draft invoices (excluding deleted items)
  const activeDraftInvoices = (draftInvoices || []).filter((inv) => !inv.isDeleted);

  // Active fee revenue, recharged expenses & total billable
  const activeRevenueNum = Math.max(0, parseFloat(stripCurrency(revVal)) || 0);
  const activeRechargedNum = isConfirmed ? Math.max(0, Math.round((parseFloat(stripCurrency(rechVal)) || 0) * 100) / 100) : 0;
  const activeBillableNum = Math.round((activeRevenueNum + activeRechargedNum) * 100) / 100;

  const modalRealInvoiced = invoicesModified
    ? activeDraftInvoices.reduce((acc, inv) => {
        const amt = parseFloat(stripCurrency(inv.amount)) || 0;
        const ref = String(inv.ref || "").trim();
        if (amt > 0 && ref && !isPlaceholderInvoice(ref, inv.status) && !isDraftInvoice(ref, inv.status)) {
          return acc + amt;
        }
        return acc;
      }, 0)
    : metrics.realInvoiced;
  const modalLiveLeftToInvoice = isConfirmed && !isRetainer && activeBillableNum > 0
    ? Math.max(0, Math.round((activeBillableNum - modalRealInvoiced) * 100) / 100)
    : metrics.leftToInvoice;

  // Sum of invoiced amounts in draft (for project jobs)
  const draftInvoicedSum = activeDraftInvoices.reduce((acc, inv) => {
    return acc + (parseFloat(stripCurrency(inv.amount)) || 0);
  }, 0);

  // Left to invoice amount based on current draft state (total billable - invoiced)
  const leftToInvoiceAmount = Math.max(0, Math.round((activeBillableNum - draftInvoicedSum) * 100) / 100);
  const draftRechargedSum = Math.round(activeDraftInvoices.reduce((acc, inv) => {
    return acc + (parseFloat(stripCurrency(inv.ofWhichRechgd)) || 0);
  }, 0) * 100) / 100;
  const hasAutoPlaceholderPreview = !isFixedRetainer && leftToInvoiceAmount > 0.01 && activeBillableNum > 0;
  const autoPlaceholderRechgd = (isConfirmed && hasAutoPlaceholderPreview)
    ? Math.max(0, Math.min(leftToInvoiceAmount, Math.round((activeRechargedNum - draftRechargedSum) * 100) / 100))
    : 0;
  const showRechargedControls = isConfirmed && (hasRechargedExpenses || activeRechargedNum > 0 || draftRechargedSum > 0);

  const applySmartRechargedToDraftInvoices = (nextRechStr) => {
    if (!isConfirmed || isFixedRetainer) return;
    const parseMoney = (v) => parseFloat(String(stripCurrency(v) ?? "").replace(/[£$€,\s]/g, "")) || 0;
    const targetRech = Math.max(0, Math.round(parseMoney(nextRechStr) * 100) / 100);
    const activeEntries = (draftInvoices || []).filter((inv) => !inv.isDeleted);
    if (activeEntries.length === 0) return;

    const currentSum = Math.round(activeEntries.reduce((s, inv) => s + parseMoney(inv.ofWhichRechgd), 0) * 100) / 100;
    const delta = Math.round((targetRech - currentSum) * 100) / 100;
    if (Math.abs(delta) < 0.01) return;

    const hasEditableManual = activeEntries.some((inv) => !inv.isReal && !["sent", "paid"].includes(String(inv.status || "").trim().toLowerCase()));
    const newBillable = Math.round((activeRevenueNum + targetRech) * 100) / 100;
    const newRemaining = Math.max(0, Math.round((newBillable - draftInvoicedSum) * 100) / 100);
    // If all draft invoices are synced/sent/paid and remaining uninvoiced covers a positive addition, leave existing invoices untouched so the automatic placeholder absorbs it
    if (!hasEditableManual && delta > 0 && newRemaining >= delta - 0.01) {
      return;
    }

    const oldBillable = Math.round((activeRevenueNum + currentSum) * 100) / 100;
    const working = (draftInvoices || []).map((inv) => ({ ...inv }));
    if (delta > 0) {
      let targetArrIdx = -1;
      for (let i = working.length - 1; i >= 0; i--) {
        const inv = working[i];
        if (!inv.isDeleted && !inv.isReal && !["sent", "paid"].includes(String(inv.status || "").trim().toLowerCase())) {
          targetArrIdx = i;
          break;
        }
      }
      if (targetArrIdx === -1) {
        for (let i = working.length - 1; i >= 0; i--) {
          if (!working[i].isDeleted) { targetArrIdx = i; break; }
        }
      }
      if (targetArrIdx === -1) return;
      const targetInv = working[targetArrIdx];
      const oldRech = parseMoney(targetInv.ofWhichRechgd);
      const nextInvRech = Math.round((oldRech + delta) * 100) / 100;
      let nextAmtStr = targetInv.amount;
      if (!targetInv.isReal && !isJobLocked && !["sent", "paid"].includes(String(targetInv.status || "").trim().toLowerCase())) {
        const prevOtherGross = working.reduce((s, inv, idx) => (inv.isDeleted || idx === targetArrIdx ? s : s + parseMoney(inv.amount)), 0);
        const oldTargetAmt = parseMoney(targetInv.amount);
        const trackedBillable = Math.abs((prevOtherGross + oldTargetAmt) - oldBillable) <= 0.05;
        if (trackedBillable) {
          const fill = Math.max(0, Math.round((newBillable - prevOtherGross) * 100) / 100);
          nextAmtStr = fill > 0 ? String(fill) : "";
        } else {
          const nextGross = Math.max(0, Math.round((oldTargetAmt + delta) * 100) / 100);
          nextAmtStr = nextGross > 0 ? String(nextGross) : "";
        }
      }
      working[targetArrIdx] = {
        ...targetInv,
        amount: nextAmtStr,
        ofWhichRechgd: nextInvRech > 0 ? String(nextInvRech) : "",
        costMonth: nextInvRech > 0 ? (targetInv.costMonth || "") : ""
      };
    } else {
      let toRemove = Math.abs(delta);
      const passes = [
        (inv) => !inv.isDeleted && !inv.isReal && !["sent", "paid"].includes(String(inv.status || "").trim().toLowerCase()),
        (inv) => !inv.isDeleted
      ];
      for (const pred of passes) {
        for (let i = working.length - 1; i >= 0 && toRemove >= 0.01; i--) {
          const inv = working[i];
          if (!pred(inv)) continue;
          const oldRech = parseMoney(inv.ofWhichRechgd);
          if (oldRech <= 0) continue;
          const take = Math.min(oldRech, toRemove);
          const nextInvRech = Math.max(0, Math.round((oldRech - take) * 100) / 100);
          let nextAmtStr = inv.amount;
          if (!inv.isReal && !isJobLocked && !["sent", "paid"].includes(String(inv.status || "").trim().toLowerCase())) {
            const nextGross = Math.max(0, Math.round((parseMoney(inv.amount) - take) * 100) / 100);
            nextAmtStr = nextGross > 0 ? String(nextGross) : "";
          }
          working[i] = {
            ...inv,
            amount: nextAmtStr,
            ofWhichRechgd: nextInvRech > 0 ? String(nextInvRech) : "",
            costMonth: nextInvRech > 0 ? (inv.costMonth || "") : ""
          };
          toRemove = Math.round((toRemove - take) * 100) / 100;
        }
      }
    }
    setDraftInvoices(working);
    setInvoicesModified(true);
  };

  const handleAddDraftInvoice = (initialData = {}) => {
    if (isJobLocked) return;
    const defaultSent = initialData.sentDate || startDateVal || toSheetDateFormat(new Date().toISOString().slice(0, 10));
    const newInv = {
      id: `draft_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      ref: initialData.ref || "", // Manual invoices leave reference blank
      amount: initialData.amount !== undefined ? String(initialData.amount) : (leftToInvoiceAmount > 0 ? String(leftToInvoiceAmount) : ""),
      sentDate: defaultSent,
      daysToPay: initialData.daysToPay || 30,
      status: initialData.status || "",
      ofWhichRechgd: initialData.ofWhichRechgd !== undefined ? String(initialData.ofWhichRechgd) : "",
      costMonth: initialData.costMonth || "",
      isReal: false,
      isManual: true,
      note: initialData.note || "",
      isDeleted: false,
      isNew: true
    };
    setDraftInvoices((prev) => [...prev, newInv]);
    setInvoicesModified(true);
  };

  const handleUpdateDraftInvoice = (id, field, val) => {
    if (isJobLocked && !(isConfirmed && !isReadOnly && (field === "ofWhichRechgd" || field === "costMonth"))) return;
    setDraftInvoices((prev) =>
      prev.map((inv) => {
        if (inv.id !== id) return inv;
        const nextInv = { ...inv, [field]: val };
        if (field === "ofWhichRechgd" && (parseFloat(stripCurrency(val)) || 0) <= 0) {
          nextInv.costMonth = "";
        }
        return nextInv;
      })
    );
    setInvoicesModified(true);
  };

  const handleRemoveDraftInvoice = (id) => {
    if (isJobLocked) return;
    setDraftInvoices((prev) =>
      prev
        .map((inv) => {
          if (inv.id !== id) return inv;
          if (inv.isNew) return null; // unsaved new draft, remove immediately
          return { ...inv, isDeleted: true };
        })
        .filter(Boolean)
    );
    setInvoicesModified(true);
  };

  // Gather invoice slots
  const getJobInvoiceItems = () => {
    if (!job || !job.rows || job.rows.length === 0) return [];
    const items = [];
    if (isRetainer) {
      job.rows.forEach((r, rIdx) => {
        const monthLabel = getRetainerRowMonthLabel(r, rIdx, job);
        const slots = r.invoiceSlots || [];
        slots.forEach((s) => {
          const hasRef = Boolean(s.ref && String(s.ref).trim() !== "");
          const hasAmt = Boolean(s.amount && parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) > 0);
          const hasData = hasRef || hasAmt;
          if (hasData) {
            const isPartPaid = String(s.status || "").toLowerCase().includes("part");
            const isPlace = isPlaceholderInvoice(s.ref, s.status);
            const extraRef = s.ref && String(s.ref).trim() !== ""
              ? `#${String(s.ref).trim()}`
              : (isPlace ? "Placeholder" : (isPartPaid ? "Part payment" : monthLabel));
            items.push({
              id: `ret_inv_${r.rowNum}_${s.slotNum}`,
              rowNum: r.rowNum,
              slotNum: s.slotNum,
              slot: s,
              row: r,
              label: extraRef,
              subLabel: s.sentDate ? `${s.sentDate}` : ""
            });
          }
        });
      });
    } else {
      job.rows.forEach((r) => {
        const slots = r.invoiceSlots || [];
        slots.forEach((s) => {
          const hasRef = Boolean(s.ref && String(s.ref).trim() !== "");
          const hasAmt = Boolean(s.amount && parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) > 0);
          const hasData = hasRef || hasAmt;
          if (hasData) {
            const isPlace = isPlaceholderInvoice(s.ref, s.status);
            const refStr = s.ref && String(s.ref).trim() !== ""
              ? `#${String(s.ref).trim()}`
              : (isPlace ? "Placeholder" : "Invoice");
            items.push({
              id: `proj_inv_${r.rowNum}_${s.slotNum}`,
              rowNum: r.rowNum,
              slotNum: s.slotNum,
              slot: s,
              row: r,
              label: refStr,
              subLabel: ""
            });
          }
        });
      });
    }
    return items;
  };

  // Gather direct cost slots
  const getJobExpenseItems = () => {
    if (!job || !job.rows || job.rows.length === 0) return [];
    const items = [];
    if (isRetainer) {
      job.rows.forEach((r, rIdx) => {
        const monthLabel = getRetainerRowMonthLabel(r, rIdx, job);
        const slots = r.expenseSlots || [];
        slots.forEach((s) => {
          const hasDesc = Boolean(s.description && String(s.description).trim() !== "");
          const hasAmt = Boolean(s.amount && parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) > 0);
          const hasTx = Boolean(s.transactionId && String(s.transactionId).trim() !== "");
          const hasData = hasDesc || hasAmt || hasTx;
          if (hasData) {
            const expLabel = s.description && String(s.description).trim() !== ""
              ? String(s.description).trim()
              : (s.transactionId && String(s.transactionId).trim() !== ""
                ? `#${String(s.transactionId).trim()}`
                : (isPlaceholderExpense(s) ? "Placeholder" : `${monthLabel} direct cost`));
            items.push({
              id: `ret_exp_${r.rowNum}_${s.slotNum}`,
              rowNum: r.rowNum,
              slotNum: s.slotNum,
              slot: s,
              row: r,
              label: expLabel,
              subLabel: ""
            });
          }
        });
      });
    } else {
      job.rows.forEach((r) => {
        const slots = r.expenseSlots || [];
        slots.forEach((s) => {
          const hasDesc = Boolean(s.description && String(s.description).trim() !== "");
          const hasAmt = Boolean(s.amount && parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) > 0);
          const hasTx = Boolean(s.transactionId && String(s.transactionId).trim() !== "");
          const hasData = hasDesc || hasAmt || hasTx;
          if (hasData) {
            const expLabel = s.description && String(s.description).trim() !== ""
              ? String(s.description).trim()
              : (s.transactionId && String(s.transactionId).trim() !== ""
                ? `#${String(s.transactionId).trim()}`
                : (isPlaceholderExpense(s) ? "Placeholder" : "Direct cost"));
            items.push({
              id: `proj_exp_${r.rowNum}_${s.slotNum}`,
              rowNum: r.rowNum,
              slotNum: s.slotNum,
              slot: s,
              row: r,
              label: expLabel,
              subLabel: ""
            });
          }
        });
      });
    }
    return items;
  };

  const handleAddNewInvoicePlaceholder = () => {
    if (!job) return;
    const parentRow = job.rows?.[0] || job;
    let targetRowNum = null;
    let targetSlotNum = null;
    let createNewRow = false;

    for (const r of (job.rows || [])) {
      const slots = r.invoiceSlots || [];
      for (let sNum = 1; sNum <= 3; sNum++) {
        const existing = slots.find((s) => s.slotNum === sNum);
        const isOccupied = existing && Boolean(
          (existing.ref && String(existing.ref).trim() !== "") ||
          (existing.amount && String(existing.amount).trim() !== "") ||
          isPlaceholderInvoice(existing.ref, existing.status)
        );
        if (!isOccupied) {
          targetRowNum = r.rowNum;
          targetSlotNum = sNum;
          break;
        }
      }
      if (targetRowNum) break;
    }

    if (!targetRowNum) {
      const lastRow = job.rows?.[job.rows.length - 1];
      targetRowNum = lastRow ? lastRow.rowNum : (job.rowNum || 2);
      targetSlotNum = 1;
      createNewRow = true;
    }

    const defaultAmt = metrics.leftToInvoice > 0 ? String(metrics.leftToInvoice) : "";
    const defaultRef = "";

    setInvoicesEditSlot({
      rowNum: targetRowNum,
      slotNum: targetSlotNum,
      createNewRow,
      isNewPlaceholder: true,
      slot: {
        ref: defaultRef,
        amount: defaultAmt,
        status: "",
        sentDate: "",
        daysToPay: 30
      },
      jobClient: parentRow.client || job.client,
      jobName: parentRow.jobName || job.jobName,
      slotLabel: "New placeholder",
      tabName,
      job
    });
  };

  const handleAddNewExpensePlaceholder = () => {
    if (!job) return;
    const parentRow = job.rows?.[0] || job;
    let targetRowNum = null;
    let targetSlotNum = null;
    let createNewRow = false;

    for (const r of (job.rows || [])) {
      const slots = r.expenseSlots || [];
      for (let sNum = 1; sNum <= 3; sNum++) {
        const existing = slots.find((s) => s.slotNum === sNum);
        const isOccupied = existing && Boolean(
          (existing.description && String(existing.description).trim() !== "") ||
          (existing.amount && String(existing.amount).trim() !== "") ||
          (existing.transactionId && String(existing.transactionId).trim() !== "") ||
          isPlaceholderExpense(existing)
        );
        if (!isOccupied) {
          targetRowNum = r.rowNum;
          targetSlotNum = sNum;
          break;
        }
      }
      if (targetRowNum) break;
    }

    if (!targetRowNum) {
      const lastRow = job.rows?.[job.rows.length - 1];
      targetRowNum = lastRow ? lastRow.rowNum : (job.rowNum || 2);
      targetSlotNum = 1;
      createNewRow = true;
    }

    const defaultAmt = metrics.costsLeftToReceive > 0 ? String(metrics.costsLeftToReceive) : "";
    const defaultDesc = "Direct cost placeholder";

    setDirectCostsEditSlot({
      rowNum: targetRowNum,
      slotNum: targetSlotNum,
      createNewRow,
      isNewPlaceholder: true,
      slot: {
        description: defaultDesc,
        amount: defaultAmt,
        vat: "Yes",
        date: "",
        daysToPay: 30,
        status: "",
        transactionId: ""
      },
      jobName: parentRow.jobName || job.jobName,
      jobClient: parentRow.client || job.client,
      slotLabel: "New placeholder",
      tabName,
      jobUuid: parentRow.jobUuid || job.jobUuid || null,
      job
    });
  };

  const invoiceItems = groupSlotItemsForDisplay(getJobInvoiceItems(), "invoice");
  const expenseItems = groupSlotItemsForDisplay(getJobExpenseItems(), "expense");

  const getStatusPill = (status) => {
    const s = String(status || "").trim();
    const lower = s.toLowerCase();
    if (lower === "paid") return { backgroundColor: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" };
    if (lower === "draft") return { backgroundColor: "#ffedd5", color: "#9a3412", border: "1px solid #fed7aa" };
    if (lower === "sent" || lower === "received") return { backgroundColor: "#e0f2fe", color: "#0369a1", border: "1px solid #bae6fd" };
    if (lower.includes("part-paid") || lower.includes("part paid") || lower.includes("partpaid")) {
      return { backgroundColor: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" };
    }
    return { backgroundColor: "#f1f5f9", color: "#475569", border: "1px solid #e2e8f0" };
  };

  const openJobNoteModal = () => {
    if (!job) return;
    const currentNote = job.note || parentRow.note || "";
    setCellNoteModalConfig({
      isOpen: true,
      title: "Job note",
      subtitle: `${clientVal || job.client || ""} · ${jobNameVal || job.jobName || ""}${isAdmin ? ` (${tabName} Row ${parentRow.rowNum})` : ""}`,
      initialNote: currentNote,
      tabName,
      sheetRow: parentRow.rowNum,
      colLetter: "A",
      onSaveSuccess: (savedNote) => {
        setJob((prev) => {
          if (!prev) return prev;
          const updatedRows = (prev.rows || []).map((r, rIdx) =>
            rIdx === 0 ? { ...r, note: savedNote } : r
          );
          return { ...prev, note: savedNote, rows: updatedRows };
        });
      }
    });
  };

  const openSlotNoteModal = ({ item, type }) => {
    if (!job) return;
    const rowNum = item.rowNum;
    const slotNum = item.slotNum;
    const currentTab = item.row?.tabName || tabName || "Confirmed";
    const colLetter = type === "invoice"
      ? (slotNum === 1 ? "AP" : slotNum === 2 ? "AW" : "BD")
      : (slotNum === 1 ? "BX" : slotNum === 2 ? "CE" : "CL");
    const currentNote = item.slot?.note || "";

    const invRefDisplay = item.slot?.ref ? `#${item.slot.ref}` : (item.label || "Invoice");
    setCellNoteModalConfig({
      isOpen: true,
      title: type === "invoice" ? `Invoice note (${invRefDisplay})` : `Direct cost note (${item.label})`,
      subtitle: `${clientVal || job.client || ""} · ${jobNameVal || job.jobName || ""}${isAdmin ? ` (${currentTab} Row ${rowNum})` : ""}`,
      initialNote: currentNote,
      tabName: currentTab,
      sheetRow: rowNum,
      colLetter,
      onSaveSuccess: (savedNote) => {
        setJob((prev) => {
          if (!prev) return prev;
          const updatedRows = (prev.rows || []).map((r) => {
            if (r.rowNum === rowNum) {
              if (type === "invoice") {
                const nextInvoiceSlots = (r.invoiceSlots || []).map((s) =>
                  s.slotNum === slotNum ? { ...s, note: savedNote } : s
                );
                return { ...r, invoiceSlots: nextInvoiceSlots };
              } else {
                const nextExpenseSlots = (r.expenseSlots || []).map((s) =>
                  s.slotNum === slotNum ? { ...s, note: savedNote } : s
                );
                return { ...r, expenseSlots: nextExpenseSlots };
              }
            }
            return r;
          });
          return { ...prev, rows: updatedRows };
        });
      }
    });
  };

  const handleSaveCellNote = async (newNote) => {
    if (isReadOnly) return;
    const { clientId, client } = resolvedClientInfo;
    if (!cellNoteModalConfig || !clientId) return;
    const { tabName: noteTab, sheetRow, colLetter, onSaveSuccess } = cellNoteModalConfig;
    const res = await fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "update_cell_note",
        clientId,
        clientName: client?.clientName || target?.clientName || "",
        tab: noteTab,
        sheetRow,
        colLetter,
        note: newNote,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      const rawErr = data?.error || (isAdmin ? "Failed to update cell note" : "Failed to update note");
      throw new Error(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
    }
    if (onSaveSuccess) onSaveSuccess(newNote);
    setRecentlySaved(true);
    setTimeout(() => setRecentlySaved(false), 3000);
  };

  // Save changes handler
  const handleSaveJob = async (confirmFormulaOverride = false) => {
    const isConfirmedOverride = confirmFormulaOverride === true;
    if (isReadOnly) return;
    const { clientId, client } = resolvedClientInfo;
    if (!job || !isDirty || !clientId) return;

    const parentRowNum = parentRow.rowNum;
    if (draftEdits.startDate !== undefined || draftEdits.endDate !== undefined) {
      const effStart = draftEdits.startDate !== undefined ? draftEdits.startDate : (parentRow?.startDate || "");
      const effEnd = draftEdits.endDate !== undefined ? draftEdits.endDate : (parentRow?.endDate || "");
      const isRet = String(
        draftEdits.projectRetainer !== undefined ? draftEdits.projectRetainer : (parentRow?.projectRetainer || "")
      ).toLowerCase().includes("retainer");
      const startIsFormula = typeof effStart === "string" && effStart.trim().startsWith("=");
      const endIsFormula = typeof effEnd === "string" && effEnd.trim().startsWith("=");
      if (!startIsFormula && !endIsFormula) {
        const dateCheck = validateDateRange(effStart, effEnd, {
          allowNoEndDate: isRet && isNoEndDateSentinel(effEnd),
          requireStart: false,
          requireEnd: false,
        });
        if (!dateCheck.valid) {
          alert(dateCheck.error || "End date cannot be earlier than start date.");
          return;
        }
      }
    }
    const FIELD_MAP = {
      client: { colLetter: "A", fieldName: "Client" },
      jobName: { colLetter: "B", fieldName: "Job Name" },
      projectCode: { colLetter: "C", fieldName: "Project Code" },
      dateConf: { colLetter: "D", fieldName: tabName === "Pipeline" ? "Date Added" : "Date Confirmed", isDate: true },
      leadSrc: { colLetter: "E", fieldName: "Lead Source" },
      ...(isConfirmed ? { rechargedExpenses: { colLetter: "R", fieldName: "Recharged Expenses" } } : {}),
      ...(effectiveIsJobCosting ? {
        fixedVariable: { colLetter: "H", fieldName: "Fixed or variable" },
        contractorCosts: { colLetter: "K", fieldName: "Contractor costs" },
        externalCosts: { colLetter: "Q", fieldName: "External costs" },
        propSuccFeePct: { colLetter: "T", fieldName: "Proposal success fee %" },
        propSuccFeeRec: { colLetter: "V", fieldName: "Proposal success fee recipient" },
      } : {}),
      revenue: { colLetter: "AG", fieldName: "Revenue" },
      directCosts: { colLetter: "AH", fieldName: "Direct Costs" },
      vat: { colLetter: "AI", fieldName: "VAT" },
      projectRetainer: { colLetter: "AJ", fieldName: "Type" },
      prodLine: { colLetter: "AK", fieldName: "Product Line" },
      startDate: { colLetter: "AL", fieldName: "Start Date", isDate: true },
      endDate: { colLetter: "AM", fieldName: "End Date", isDate: true },
      likelihood: { colLetter: "AN", fieldName: "Likelihood" }
    };

    const updates = [];
    Object.keys(draftEdits).forEach((f) => {
      if (isFieldLocked(f)) return;
      const meta = FIELD_MAP[f];
      if (!meta) return;
      let val = draftEdits[f];
      if (meta.isDate && val) val = toSheetDateFormat(val);
      if (f === "likelihood" && val !== "" && val !== null && val !== undefined) val = normalizeLikelihoodInput(val);
      updates.push({
        colLetter: meta.colLetter,
        rowNum: parentRowNum,
        cellRef: `${meta.colLetter}${parentRowNum}`,
        fieldName: meta.fieldName,
        value: val
      });

      if ((f === "client" || f === "jobName" || f === "vat") && job.rows && job.rows.length > 1) {
        job.rows.slice(1).forEach((childRow) => {
          updates.push({
            colLetter: meta.colLetter,
            rowNum: childRow.rowNum,
            cellRef: `${meta.colLetter}${childRow.rowNum}`,
            fieldName: meta.fieldName,
            value: val
          });
        });
      }
    });

    if (isConfirmed && !isRetainer) {
      for (const inv of activeDraftInvoices) {
        const gAmt = parseFloat(stripCurrency(inv.amount)) || 0;
        const rAmt = parseFloat(stripCurrency(inv.ofWhichRechgd)) || 0;
        if (rAmt > gAmt + 0.01) {
          alert("Invoice recharged expenses cannot exceed the invoice gross amount.");
          return;
        }
        if (String(inv.costMonth || "").toLowerCase().startsWith("[split]")) {
          const splitObj = extractSplitMonths(inv.costMonth) || {};
          const splitSum = Object.values(splitObj).reduce((s, v) => s + (parseFloat(v) || 0), 0);
          if (Math.abs(splitSum - rAmt) > 0.02) {
            alert("Invoice cost month split must add up to the invoice recharged amount.");
            return;
          }
        }
      }
      const totalCoveredRech = Math.round((draftRechargedSum + autoPlaceholderRechgd) * 100) / 100;
      if (draftRechargedSum > activeRechargedNum + 0.01 || Math.abs(totalCoveredRech - activeRechargedNum) > 0.01) {
        alert(`Invoice recharged amounts (£${totalCoveredRech.toFixed(2)}) must add up to total job recharged expenses (£${activeRechargedNum.toFixed(2)}) before saving.`);
        return;
      }
    }

    const shouldSyncInvoices = Boolean(invoicesModified || (isConfirmed && !isRetainer && draftEdits.rechargedExpenses !== undefined));
    const hasMatchFlag = draftEdits.matchContractorToBills !== undefined;
    if (updates.length === 0 && !shouldSyncInvoices && !hasMatchFlag) return;

    const savedInvoicesModified = shouldSyncInvoices;
    setSaving(true);
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_job_fields",
          clientId,
          clientName: client?.clientName || target?.clientName || "",
          tabName,
          rowNum: parentRowNum,
          ...((parentRow?.jobUuid || job?.jobUuid) ? { jobUuid: parentRow?.jobUuid || job?.jobUuid } : {}),
          endClientName: draftEdits.client || parentRow.client || job.client,
          jobName: draftEdits.jobName || parentRow.jobName || job.jobName,
          isRetainer: isFixedRetainer,
          updates,
          invoices: savedInvoicesModified ? activeDraftInvoices : undefined,
          ...(hasMatchFlag ? { matchContractorToBills: Boolean(draftEdits.matchContractorToBills) } : {}),
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
          ...(isCrmUnlocked ? { crmOverride: true, ...(crmOverrideNote ? { crmOverrideNote } : {}) } : {}),
        })
      });

      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: data.error || "",
        });
        return;
      }
      if (!data.success) throw new Error(data.error || "Failed to update job");

      setInvoicesModified(false);

      // Update local state
      const invUpdatesMap = new Map();
      (data.invoiceSlotUpdates || []).forEach((u) => {
        invUpdatesMap.set(`${u.rowNum}_${u.slotNum}`, {
          ...u,
          amount: u.amount !== "" && u.amount !== undefined && u.amount !== null ? formatCurrency(u.amount) : ""
        });
      });
      const expUpdatesMap = new Map();
      (data.expenseSlotUpdates || []).forEach((u) => {
        expUpdatesMap.set(`${u.rowNum}_${u.slotNum}`, {
          ...u,
          amount: u.amount !== "" && u.amount !== undefined && u.amount !== null ? formatCurrency(u.amount) : ""
        });
      });

      setJob((prev) => {
        if (!prev) return prev;
        const trimmedSet = new Set((data.trimmedRowNums || []).map((n) => Number(n)));
        const filteredRows = prev.rows.filter((r, rIdx) => rIdx === 0 || !trimmedSet.has(Number(r.rowNum)));
        const updatedRows = filteredRows.map((r, rIdx) => {
          const nextRow = { ...r };
          Object.keys(draftEdits).forEach((f) => {
            if (isFieldLocked(f)) return;
            let nextVal = draftEdits[f];
            if (FIELD_MAP[f]?.isDate && nextVal) nextVal = toSheetDateFormat(nextVal);
            if ((f === "revenue" || f === "directCosts" || f === "rechargedExpenses" || f === "contractorCosts" || f === "externalCosts") && nextVal !== "" && nextVal !== null && nextVal !== undefined) {
              nextVal = formatCurrency(nextVal);
            }
            if (f === "likelihood" && nextVal !== "" && nextVal !== null && nextVal !== undefined) {
              nextVal = normalizeLikelihoodInput(nextVal);
            }
            if (rIdx === 0 || f === "client" || f === "jobName" || f === "vat") nextRow[f] = nextVal;
          });
          if (rIdx === 0 && effectiveIsJobCosting) {
            nextRow.directCosts = jcTotals.totalDcFormatted;
          }
          if (rIdx === 0 && hasMatchFlag) {
            nextRow.matchContractorToBills = Boolean(draftEdits.matchContractorToBills);
          }
          if (invUpdatesMap.size > 0 && Array.isArray(nextRow.invoiceSlots)) {
            nextRow.invoiceSlots = nextRow.invoiceSlots.map((sl) => {
              const match = invUpdatesMap.get(`${r.rowNum}_${sl.slotNum}`);
              return match ? { ...sl, ...match } : sl;
            });
          }
          if (expUpdatesMap.size > 0 && Array.isArray(nextRow.expenseSlots)) {
            nextRow.expenseSlots = nextRow.expenseSlots.map((sl) => {
              const match = expUpdatesMap.get(`${r.rowNum}_${sl.slotNum}`);
              return match ? { ...sl, ...match } : sl;
            });
          }
          return nextRow;
        });

        let finalRows = updatedRows;
        if (Array.isArray(data.addedChildRows) && data.addedChildRows.length > 0) {
          const existingNums = new Set(updatedRows.map((r) => Number(r.rowNum)));
          const parentUpdated = updatedRows[0] || {};
          const formattedAdded = data.addedChildRows
            .filter((ar) => !existingNums.has(Number(ar.rowNum)))
            .map((ar) => ({
              ...ar,
              client: parentUpdated.client || ar.client || "",
              jobName: parentUpdated.jobName || ar.jobName || "",
              vat: parentUpdated.vat || ar.vat || "",
              invoiceSlots: (ar.invoiceSlots || []).map((sl) => ({
                ...sl,
                amount: sl.amount !== "" && sl.amount !== undefined && sl.amount !== null ? formatCurrency(sl.amount) : "",
              })),
            }));
          if (formattedAdded.length > 0) {
            const parentOnly = updatedRows.slice(0, 1);
            const childrenCombined = [...updatedRows.slice(1), ...formattedAdded].sort(
              (a, b) => Number(a.rowNum) - Number(b.rowNum)
            );
            finalRows = [...parentOnly, ...childrenCombined];
          }
        }

        const nextHeaderRevenue =
          draftEdits.revenue !== undefined && draftEdits.revenue !== "" && draftEdits.revenue !== null
            ? formatCurrency(draftEdits.revenue)
            : (draftEdits.revenue !== undefined ? "" : prev.revenue);
        const nextHeaderRecharged =
          draftEdits.rechargedExpenses !== undefined && draftEdits.rechargedExpenses !== "" && draftEdits.rechargedExpenses !== null
            ? formatCurrency(draftEdits.rechargedExpenses)
            : (draftEdits.rechargedExpenses !== undefined ? "" : prev.rechargedExpenses);

        return {
          ...prev,
          client: draftEdits.client || prev.client,
          jobName: draftEdits.jobName || prev.jobName,
          projectCode: draftEdits.projectCode !== undefined ? draftEdits.projectCode : prev.projectCode,
          revenue: nextHeaderRevenue,
          rechargedExpenses: nextHeaderRecharged,
          ...(hasMatchFlag ? { matchContractorToBills: Boolean(draftEdits.matchContractorToBills) } : {}),
          rows: finalRows
        };
      });

      hasSavedChangesRef.current = true;
      if (effectiveIsJobCosting && ["revenue", "contractorCosts", "externalCosts", "propSuccFeePct", "fixedVariable", "propSuccFeeRec", "matchContractorToBills"].some((k) => draftEdits[k] !== undefined)) {
        setReloadTrigger((t) => t + 1);
      }
      const jobSavedPayload = {
        jobUuid: parentRow?.jobUuid || job?.jobUuid || target?.jobUuid || null,
        jobName: draftEdits.jobName || parentRow.jobName || job?.jobName,
        client: draftEdits.client || parentRow.client || job?.client,
        revenue: draftEdits.revenue !== undefined ? draftEdits.revenue : parentRow?.revenue,
        directCosts: effectiveIsJobCosting ? jcTotals.totalDcFormatted : (draftEdits.directCosts !== undefined ? draftEdits.directCosts : parentRow?.directCosts),
        rechargedExpenses: draftEdits.rechargedExpenses !== undefined ? draftEdits.rechargedExpenses : parentRow?.rechargedExpenses,
        rowNum: parentRowNum,
        draftEdits: { ...draftEdits },
        updates,
        autoClosed: true
      };
      if (typeof onJobSaved === "function") {
        try { onJobSaved(jobSavedPayload); } catch (e) { console.error("onJobSaved error:", e); }
      }
      if (typeof onSaved === "function") {
        try { onSaved(jobSavedPayload); } catch (e) { console.error("onSaved error:", e); }
      }

      setDraftEdits({});
      setRecentlySaved(false);
      handleCloseModal();
    } catch (err) {
      const rawMsg = err?.message || "Failed to save job";
      alert("Error saving job: " + (isAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg)));
    } finally {
      setSaving(false);
    }
  };

  const modalContent = (
    <>
      {/* Sub-modals */}
      {invoicesEditSlot && (
        <InvoicesEditModal
          editSlot={invoicesEditSlot}
          invoicesClient={resolvedClientInfo.client || target.client}
          availableJobs={allJobs}
          isAdmin={isAdmin}
          hasAccountingIntegration={
            hasAccountingIntegration ||
            Boolean(resolvedClientInfo?.client?.hasAccountingIntegration) ||
            Boolean(target?.hasAccountingIntegration) ||
            Boolean(target?.client?.hasAccountingIntegration) ||
            hasActiveAccountingIntegration(resolvedClientInfo?.client?.accountingTool || target?.client?.accountingTool)
          }
          onClose={() => setInvoicesEditSlot(null)}
          onMarkPullPending={(masterId) => onMarkPullPending && onMarkPullPending(masterId)}
          onInvoiceMoved={(moveInfo) => {
            hasSavedChangesRef.current = true;
            if (typeof onJobSaved === "function") onJobSaved({ subModalSaved: true, moveInfo });
            if (typeof onSaved === "function") onSaved({ subModalSaved: true, moveInfo });
            if (moveInfo?.sourceRowNum && moveInfo?.sourceSlotNum) {
              setRecentlySaved(true);
              setTimeout(() => setRecentlySaved(false), 3000);
              const { sourceRowNum, sourceSlotNum, targetRowNum, targetSlotNum, invoice, resData } = moveInfo;
              setJob((prev) => {
                if (!prev) return prev;
                const spaUpdatesMap = new Map();
                const spa = resData?.sourcePlaceholderAdjustment;
                if (spa) {
                  if (Array.isArray(spa.slotUpdates)) {
                    spa.slotUpdates.forEach((su) => {
                      const numAmt = parseFloat(stripCurrency(su.amount)) || 0;
                      spaUpdatesMap.set(`${su.rowNum}_${su.slotNum}`, {
                        ...su,
                        amount:
                          su.amount !== "" && su.amount !== undefined && su.amount !== null && numAmt > 0
                            ? formatCurrency(su.amount)
                            : "",
                      });
                    });
                  } else if (spa.rowNum && spa.slotNum) {
                    const pAmt = spa.newAmount ?? spa.amount ?? 0;
                    const numAmt = parseFloat(stripCurrency(pAmt)) || 0;
                    spaUpdatesMap.set(`${spa.rowNum}_${spa.slotNum}`, {
                      amount: !spa.cleared && numAmt > 0 ? formatCurrency(pAmt) : "",
                    });
                  }
                }
                const rs = resData?.restoredSourceSlot;
                const targetOnSameJob =
                  !resData?.isNewRow &&
                  targetRowNum &&
                  targetSlotNum &&
                  prev.rows.some((r) => Number(r.rowNum) === Number(targetRowNum));
                return {
                  ...prev,
                  rows: prev.rows.map((r) => ({
                    ...r,
                    invoiceSlots: (r.invoiceSlots || []).map((sl) => {
                      let nextSl = sl;
                      if (Number(r.rowNum) === Number(sourceRowNum) && Number(sl.slotNum) === Number(sourceSlotNum)) {
                        nextSl = { ...nextSl, ref: "", amount: "", sentDate: "", daysToPay: "", status: "" };
                      }
                      if (rs && Number(r.rowNum) === Number(rs.rowNum) && Number(sl.slotNum) === Number(rs.slotNum || 1)) {
                        nextSl = {
                          ...nextSl,
                          ref: rs.ref || "",
                          amount:
                            rs.amount !== "" && rs.amount !== undefined && rs.amount !== null
                              ? formatCurrency(rs.amount)
                              : "",
                          sentDate: rs.sentDate || "",
                          daysToPay: rs.daysToPay || "",
                          status: rs.status || "",
                        };
                      }
                      const spaMatch = spaUpdatesMap.get(`${r.rowNum}_${sl.slotNum}`);
                      if (spaMatch) {
                        nextSl = { ...nextSl, ...spaMatch };
                      }
                      if (
                        targetOnSameJob &&
                        Number(r.rowNum) === Number(targetRowNum) &&
                        Number(sl.slotNum) === Number(targetSlotNum) &&
                        invoice
                      ) {
                        nextSl = {
                          ...nextSl,
                          ref: invoice.invoiceNo || invoice.ref || "",
                          amount:
                            invoice.amount !== "" && invoice.amount !== undefined && invoice.amount !== null
                              ? formatCurrency(invoice.amount)
                              : "",
                          sentDate: invoice.sentDate || "",
                          daysToPay: invoice.daysToPay ? String(invoice.daysToPay) : "30",
                          status: invoice.status || "Sent",
                        };
                      }
                      return nextSl;
                    }),
                  })),
                };
              });
              if (resData?.isNewRow) {
                setReloadTrigger((prev) => prev + 1);
              }
            } else {
              setReloadTrigger((prev) => prev + 1);
            }
          }}
          onUpdateInvoiceJobs={(rNum, sNum, newData, resData) => {
            hasSavedChangesRef.current = true;
            if (typeof onJobSaved === "function") onJobSaved({ rowNum: rNum, subModalSaved: true, resData });
            if (typeof onSaved === "function") onSaved({ rowNum: rNum, subModalSaved: true, resData });
            if (invoicesEditSlot?.createNewRow) {
              setReloadTrigger((prev) => prev + 1);
              return;
            }
            setRecentlySaved(true);
            setTimeout(() => setRecentlySaved(false), 3000);
            const formattedNewData = {
              ...newData,
              amount:
                newData?.amount !== "" && newData?.amount !== undefined && newData?.amount !== null
                  ? formatCurrency(newData.amount)
                  : "",
            };
            setJob((prev) => {
              if (!prev) return prev;
              let updated = { ...prev };
              const pa = resData?.placeholderAdjustment;
              if (pa) {
                const paMap = new Map();
                if (Array.isArray(pa.slotUpdates)) {
                  pa.slotUpdates.forEach((su) => {
                    const numAmt = parseFloat(stripCurrency(su.amount)) || 0;
                    paMap.set(`${su.rowNum}_${su.slotNum}`, {
                      ...su,
                      amount:
                        su.amount !== "" && su.amount !== undefined && su.amount !== null && numAmt > 0
                          ? formatCurrency(su.amount)
                          : "",
                    });
                  });
                } else if (pa.rowNum && pa.slotNum) {
                  const pAmt = pa.newAmount ?? pa.amount ?? 0;
                  const numAmt = parseFloat(stripCurrency(pAmt)) || 0;
                  paMap.set(`${pa.rowNum}_${pa.slotNum}`, {
                    amount: !pa.cleared && numAmt > 0 ? formatCurrency(pAmt) : "",
                  });
                }
                if (paMap.size > 0) {
                  updated.rows = updated.rows.map((r) => ({
                    ...r,
                    invoiceSlots: (r.invoiceSlots || []).map((sl) => {
                      const match = paMap.get(`${r.rowNum}_${sl.slotNum}`);
                      return match ? { ...sl, ...match } : sl;
                    }),
                  }));
                }
              }
              if (resData?.updatedRevenue !== undefined) {
                const fmtRev =
                  resData.updatedRevenue !== "" && resData.updatedRevenue !== null
                    ? formatCurrency(resData.updatedRevenue)
                    : "";
                updated.revenue = fmtRev;
                updated.rows = updated.rows.map((r, idx) => (idx === 0 ? { ...r, revenue: fmtRev } : r));
              }
              if (resData?.updatedRechargedExpenses !== undefined) {
                const fmtRech =
                  resData.updatedRechargedExpenses !== "" && resData.updatedRechargedExpenses !== null
                    ? formatCurrency(resData.updatedRechargedExpenses)
                    : "";
                updated.rechargedExpenses = fmtRech;
                updated.rows = updated.rows.map((r, idx) => (idx === 0 ? { ...r, rechargedExpenses: fmtRech } : r));
              }
              const rs = resData?.restoredPlaceholderSlot;
              return {
                ...updated,
                rows: updated.rows.map((r) => {
                  const isEditedRow = Number(r.rowNum) === Number(rNum);
                  const isRestoredRow = rs && Number(r.rowNum) === Number(rs.rowNum);
                  if (!isEditedRow && !isRestoredRow) return r;
                  return {
                    ...r,
                    invoiceSlots: (r.invoiceSlots || []).map((sl) => {
                      if (isEditedRow && Number(sl.slotNum) === Number(sNum)) {
                        return { ...sl, ...formattedNewData };
                      }
                      if (
                        isRestoredRow &&
                        Number(sl.slotNum) === Number(rs.slotNum || 1) &&
                        !(isEditedRow && Number(sNum) === Number(rs.slotNum || 1))
                      ) {
                        return {
                          ...sl,
                          ref: rs.ref || "",
                          amount:
                            rs.amount !== "" && rs.amount !== undefined && rs.amount !== null
                              ? formatCurrency(rs.amount)
                              : "",
                          sentDate: rs.sentDate || "",
                          daysToPay: rs.daysToPay || "",
                          status: rs.status || "",
                        };
                      }
                      return sl;
                    }),
                  };
                }),
              };
            });
          }}
        />
      )}

      {directCostsEditSlot && (
        <DirectCostsEditModal
          editSlot={directCostsEditSlot}
          client={resolvedClientInfo.client || target.client}
          availableJobs={(allJobs || []).filter(
            (j) => String(j.tabName || j.rows?.[0]?.tabName || "Confirmed").toLowerCase() === String(directCostsEditSlot.tabName || tabName || "Confirmed").toLowerCase()
          )}
          isAdmin={isAdmin}
          hasAccountingIntegration={hasAccountingIntegration}
          onClose={() => setDirectCostsEditSlot(null)}
          onMarkPullPending={(masterId) => onMarkPullPending && onMarkPullPending(masterId)}
          onExpenseMoved={() => {
            hasSavedChangesRef.current = true;
            if (typeof onJobSaved === "function") onJobSaved({ rowNum: parentRow?.rowNum, subModalSaved: true });
            if (typeof onSaved === "function") onSaved({ rowNum: parentRow?.rowNum, subModalSaved: true });
            setRecentlySaved(true);
            setTimeout(() => setRecentlySaved(false), 3000);
            setReloadTrigger((prev) => prev + 1);
          }}
          onExpenseDeleted={() => {
            hasSavedChangesRef.current = true;
            if (typeof onJobSaved === "function") onJobSaved({ rowNum: parentRow?.rowNum, subModalSaved: true });
            if (typeof onSaved === "function") onSaved({ rowNum: parentRow?.rowNum, subModalSaved: true });
            setRecentlySaved(true);
            setTimeout(() => setRecentlySaved(false), 3000);
            setReloadTrigger((prev) => prev + 1);
          }}
          onUpdateJobs={(rNum, sNum, newData) => {
            hasSavedChangesRef.current = true;
            if (typeof onJobSaved === "function") onJobSaved({ rowNum: rNum, subModalSaved: true });
            if (typeof onSaved === "function") onSaved({ rowNum: rNum, subModalSaved: true });
            if (directCostsEditSlot?.createNewRow) {
              setReloadTrigger((prev) => prev + 1);
              return;
            }
            setRecentlySaved(true);
            setTimeout(() => setRecentlySaved(false), 3000);
            setJob((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                rows: prev.rows.map((r) =>
                  r.rowNum !== rNum
                    ? r
                    : {
                      ...r,
                      expenseSlots: (r.expenseSlots || []).map((sl) => (sl.slotNum !== sNum ? sl : { ...sl, ...newData }))
                    }
                )
              };
            });
          }}
        />
      )}

      {jobsEditSplit && (
        <UnevenSplitModal
          editSplit={jobsEditSplit}
          client={resolvedClientInfo.client || target.client}
          tabName={jobsEditSplit.tabName || tabName}
          allowEnableSplit={splitEnabled}
          onClose={() => setJobsEditSplit(null)}
          onUpdateJobsData={(rNum, splitStr, updatedFields) => {
            hasSavedChangesRef.current = true;
            if (typeof onJobSaved === "function") onJobSaved({ rowNum: rNum, subModalSaved: true, updatedFields });
            if (typeof onSaved === "function") onSaved({ rowNum: rNum, subModalSaved: true, updatedFields });
            setRecentlySaved(true);
            setTimeout(() => setRecentlySaved(false), 3000);
            setJob((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                rows: prev.rows.map((r) => {
                  if (r.rowNum === rNum) {
                    const updatedRow = { ...r, unevenSplit: splitStr };
                    if (updatedFields?.startDate) updatedRow.startDate = toSheetDateFormat(updatedFields.startDate);
                    if (updatedFields?.endDate) updatedRow.endDate = toSheetDateFormat(updatedFields.endDate);
                    if (updatedFields?.revenue !== undefined) updatedRow.revenue = updatedFields.revenue;
                    return updatedRow;
                  }
                  return r;
                })
              };
            });
          }}
        />
      )}

      {cellNoteModalConfig && (
        <CellNoteModal
          isOpen={cellNoteModalConfig.isOpen}
          title={cellNoteModalConfig.title}
          subtitle={cellNoteModalConfig.subtitle}
          initialNote={cellNoteModalConfig.initialNote}
          onSave={handleSaveCellNote}
          onClose={() => setCellNoteModalConfig(null)}
        />
      )}

      {retainerChangeSendDates && (
        <RetainerChangeSendDatesModal
          isOpen={Boolean(retainerChangeSendDates)}
          target={retainerChangeSendDates}
          clientId={resolvedClientInfo?.clientId || ""}
          onClose={() => setRetainerChangeSendDates(null)}
          onUpdated={async (data) => {
            hasSavedChangesRef.current = true;
            if (typeof onJobSaved === "function") onJobSaved({ subModalSaved: true });
            if (typeof onSaved === "function") onSaved({ subModalSaved: true });
            if (Array.isArray(data?.slotUpdates) && data.slotUpdates.length > 0) {
              setRecentlySaved(true);
              setTimeout(() => setRecentlySaved(false), 3000);
              const sendMap = new Map();
              data.slotUpdates.forEach((su) => {
                sendMap.set(`${su.rowNum}_${su.slotNum || 1}`, su.sentDate);
              });
              setJob((prev) => {
                if (!prev) return prev;
                return {
                  ...prev,
                  rows: prev.rows.map((r) => ({
                    ...r,
                    invoiceSlots: (r.invoiceSlots || []).map((sl) => {
                      const nextSent = sendMap.get(`${r.rowNum}_${sl.slotNum}`);
                      return nextSent !== undefined ? { ...sl, sentDate: nextSent } : sl;
                    }),
                  })),
                };
              });
            } else {
              setReloadTrigger((prev) => prev + 1);
            }
          }}
        />
      )}

      {/* Main Modal Overlay */}
      <div
        className="job-detail-modal-overlay"
        role="dialog"
        aria-modal="true"
        aria-label="Job details"
        style={{
          position: "fixed",
          top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
          left: 0,
          right: 0,
          bottom: mobileViewport ? "auto" : 0,
          height: mobileViewport ? `${mobileViewport.height}px` : undefined,
          background: "rgba(15, 23, 42, 0.65)",
          zIndex: 1100,
          display: "flex",
          alignItems: mobileViewport ? "stretch" : "center",
          justifyContent: "center",
          padding: mobileViewport ? "6px" : "20px",
          boxSizing: "border-box"
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget && !invoicesEditSlot && !directCostsEditSlot && !jobsEditSplit) {
            handleCloseModal();
          }
        }}
      >
        <div
          className="job-detail-modal-card"
          style={{
            background: "#ffffff",
            borderRadius: "12px",
            width: mobileViewport ? "100%" : "min(96vw, 1340px)",
            height: mobileViewport ? "100%" : undefined,
            maxHeight: mobileViewport ? "100%" : "92dvh",
            display: "flex",
            flexDirection: "column",
            boxShadow: "0 25px 50px -12px rgba(0,0,0,0.35)",
            overflow: "hidden"
          }}
        >
          {/* Header */}
          <div
            className="job-detail-modal-header"
            style={{
              padding: "16px 24px",
              borderBottom: "1px solid #e2e8f0",
              background: "#ffffff",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-start",
              gap: "12px",
              flexShrink: 0
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: "6px", flex: 1, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "12px",
                    fontSize: "12px",
                    fontWeight: "700",
                    background: isConfirmed ? "#dcfce7" : "#e0f2fe",
                    color: isConfirmed ? "#15803d" : "#0369a1",
                    border: isConfirmed ? "1px solid #bbf7d0" : "1px solid #bae6fd",
                    whiteSpace: "nowrap"
                  }}
                >
                  {isConfirmed ? "Confirmed job" : "Pipeline job"}
                </span>
                {isJobFromCrm && <CrmSyncBadge crmDisplayName={crmDisplayName} />}
                <h2 style={{ margin: 0, fontSize: "17px", fontWeight: "700", color: "#0f172a", wordBreak: "break-word" }}>
                  {clientVal || target?.endClientName || target?.client?.clientName || "Client"}
                  {" · "}
                  <span style={{ color: "#334155", fontWeight: "600" }}>
                    {jobNameVal || target?.jobName || "Job details"}
                  </span>
                </h2>
                {projectCodeVal && (
                  <span style={{ fontSize: "12px", background: "#f1f5f9", color: "#475569", padding: "2px 8px", borderRadius: "4px", border: "1px solid #e2e8f0", fontFamily: "monospace", whiteSpace: "nowrap" }}>
                    {projectCodeVal}
                  </span>
                )}
                {isAdmin && parentRow.rowNum && (
                  <span style={{ fontSize: "12px", color: "#64748b", whiteSpace: "nowrap" }}>
                    ({tabName} Row {parentRow.rowNum}{job?.rows?.length > 1 ? `-${job.rows[job.rows.length - 1].rowNum}` : ""})
                  </span>
                )}
                <NoteIndicatorButton
                  note={job?.note || parentRow?.note || ""}
                  onClick={openJobNoteModal}
                  title={job?.note || parentRow?.note ? `Job note: ${job?.note || parentRow?.note}` : "Add note to job"}
                />
                {(() => {
                  const resolvedName = resolvedClientInfo?.client?.clientName || target?.clientName || "";
                  const jKey = buildJobNoteKey({
                    client: clientVal || job?.client || "",
                    jobName: jobNameVal || job?.jobName || "",
                    projectCode: projectCodeVal || "",
                    rowNumber: parentRow?.rowNum,
                  });
                  const jLabel = buildJobNoteLabel({
                    client: clientVal || job?.client || "",
                    jobName: jobNameVal || job?.jobName || "",
                  });
                  return resolvedName ? (
                    <PmaClientNoteBadge
                      clientName={resolvedName}
                      entityType="job"
                      entityKey={jKey}
                      includeChildren={true}
                      entityLabel={jLabel}
                      label="Client notes"
                      user={auth?.user}
                    />
                  ) : null;
                })()}
              </div>

              {isJobFromCrm && !isCrmUnlocked && (
                <div
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "8px",
                    flexWrap: "wrap",
                    fontSize: "12px",
                    color: "#475569",
                    background: "#f1f5f9",
                    padding: "4px 10px",
                    borderRadius: "6px",
                    border: "1px solid #e2e8f0",
                    width: "fit-content",
                    marginTop: "2px"
                  }}
                >
                  <CrmSyncIcon size={13} color="#475569" strokeWidth={2.2} />
                  <span>This job is synced with {crmDisplayName || "CRM"}. Synced fields are locked.</span>
                  {canUnlockCrm && (
                    <button
                      type="button"
                      onClick={() => setShowCrmUnlockModal(true)}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                        padding: "2px 9px",
                        borderRadius: "5px",
                        border: "1px solid #f59e0b",
                        background: "#fffbeb",
                        color: "#b45309",
                        fontSize: "11.5px",
                        fontWeight: "600",
                        cursor: "pointer",
                      }}
                    >
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                        <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                      </svg>
                      Unlock to edit
                    </button>
                  )}
                </div>
              )}

              {isJobFromCrm && isCrmUnlocked && (
                <div
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "8px",
                    flexWrap: "wrap",
                    fontSize: "12px",
                    color: "#92400e",
                    background: "#fffbeb",
                    padding: "4px 10px",
                    borderRadius: "6px",
                    border: "1px solid #fde68a",
                    width: "fit-content",
                    marginTop: "2px"
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#d97706" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                    <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                    <line x1="12" y1="9" x2="12" y2="13" />
                    <line x1="12" y1="17" x2="12.01" y2="17" />
                  </svg>
                  <span>Manual override active ({crmDisplayName || "CRM"}): changes are preserved for 14 days unless updated in {crmDisplayName || "CRM"}.</span>
                  <button
                    type="button"
                    onClick={handleRelockCrmJob}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      padding: "2px 9px",
                      borderRadius: "5px",
                      border: "1px solid #d97706",
                      background: "#ffffff",
                      color: "#92400e",
                      fontSize: "11.5px",
                      fontWeight: "600",
                      cursor: "pointer",
                    }}
                  >
                    Re-lock
                  </button>
                </div>
              )}

              {isJobFromCrm && jobOverride?.hasActiveOverride && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    flexWrap: "wrap",
                    fontSize: "11.5px",
                    color: jobOverride.conflictState ? "#991b1b" : (jobOverride.stale ? "#9a3412" : "#854d0e"),
                    background: jobOverride.conflictState ? "#fef2f2" : (jobOverride.stale ? "#fff7ed" : "#fefce8"),
                    padding: "5px 10px",
                    borderRadius: "6px",
                    border: jobOverride.conflictState ? "1px solid #fecaca" : (jobOverride.stale ? "1px solid #fed7aa" : "1px solid #fde68a"),
                    width: "fit-content",
                    marginTop: "2px"
                  }}
                >
                  <span style={{ fontWeight: "700" }}>
                    {jobOverride.conflictState
                      ? "Sync conflict"
                      : (jobOverride.stale ? "Override stale (14+ days)" : "Manual override active")}
                  </span>
                  {jobOverride.note && (
                    <span style={{ color: "#475569" }}>· Note: {jobOverride.note}</span>
                  )}
                  {jobOverride.conflictReason && (
                    <span style={{ color: "#991b1b" }}>· {jobOverride.conflictReason}</span>
                  )}
                  {canUnlockCrm && (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                      <button
                        type="button"
                        disabled={resolvingOverride}
                        onClick={() => handleResolveActiveOverride("extend")}
                        style={{
                          padding: "2px 8px",
                          borderRadius: "4px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#334155",
                          fontSize: "11px",
                          fontWeight: "600",
                          cursor: resolvingOverride ? "wait" : "pointer",
                        }}
                      >
                        Extend 14 days
                      </button>
                      <button
                        type="button"
                        disabled={resolvingOverride}
                        onClick={() => handleResolveActiveOverride("revert")}
                        style={{
                          padding: "2px 8px",
                          borderRadius: "4px",
                          border: "1px solid #fca5a5",
                          background: "#ffffff",
                          color: "#b91c1c",
                          fontSize: "11px",
                          fontWeight: "600",
                          cursor: resolvingOverride ? "wait" : "pointer",
                        }}
                      >
                        Revert to CRM
                      </button>
                    </span>
                  )}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={handleCloseModal}
              aria-label="Close"
              title="Close"
              style={{
                background: "transparent",
                border: "none",
                borderRadius: "6px",
                width: "32px",
                height: "32px",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: "18px",
                color: "#64748b",
                cursor: "pointer",
                padding: 0,
                flexShrink: 0,
                transition: "background 0.15s ease, color 0.15s ease"
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = "#f1f5f9";
                e.currentTarget.style.color = "#0f172a";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "transparent";
                e.currentTarget.style.color = "#64748b";
              }}
            >
              ✕
            </button>
          </div>

          {/* Body Content */}
          <div
            ref={bodyRef}
            onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
            className="job-detail-modal-body"
            style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "20px 24px", overscrollBehavior: "contain" }}
          >
            {loading && (
              <div>
                {/* Skeleton Primary Job Fields Row */}
                <div
                  style={{
                    background: "#ffffff",
                    border: "1px solid #e2e8f0",
                    borderRadius: "10px",
                    padding: "16px",
                    marginBottom: "18px",
                    boxShadow: "0 1px 2px rgba(0,0,0,0.03)"
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "14px" }}>
                    <Skeleton width="140px" height="12px" borderRadius="4px" />
                    <Skeleton width="90px" height="12px" borderRadius="4px" />
                  </div>
                  <div className="job-detail-skeleton-grid-8" style={{ display: "grid", gridTemplateColumns: "1.4fr 1.6fr 0.9fr 1fr 1fr 1fr 1fr 0.8fr", gap: "12px" }}>
                    {Array.from({ length: 8 }).map((_, i) => (
                      <div key={i}>
                        <Skeleton width="65%" height="11px" borderRadius="4px" style={{ marginBottom: "6px" }} />
                        <Skeleton width="100%" height="32px" borderRadius="5px" />
                      </div>
                    ))}
                  </div>
                </div>

                {/* Skeleton 3-Column Sub-Cards */}
                <div className="job-detail-cards-grid" style={{ display: "grid", gridTemplateColumns: "1fr 1.25fr 1.25fr", gap: "16px" }}>
                  {[0, 1, 2].map((colIdx) => (
                    <div
                      key={colIdx}
                      style={{
                        background: "#ffffff",
                        border: "1px solid #e2e8f0",
                        borderRadius: "10px",
                        padding: "16px",
                        display: "flex",
                        flexDirection: "column",
                        gap: "12px"
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingBottom: "8px", borderBottom: "1px solid #f1f5f9" }}>
                        <Skeleton width="130px" height="13px" borderRadius="4px" />
                        <Skeleton width="60px" height="18px" borderRadius="9px" />
                      </div>
                      {colIdx === 0 ? (
                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                          {Array.from({ length: 6 }).map((_, fIdx) => (
                            <div key={fIdx}>
                              <Skeleton width="60%" height="10px" borderRadius="4px" style={{ marginBottom: "6px" }} />
                              <Skeleton width="100%" height="30px" borderRadius="5px" />
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                          {[0, 1, 2].map((cardIdx) => (
                            <div
                              key={cardIdx}
                              style={{
                                padding: "10px 12px",
                                borderRadius: "7px",
                                border: "1px solid #f1f5f9",
                                background: "#f8fafc",
                                display: "flex",
                                flexDirection: "column",
                                gap: "6px"
                              }}
                            >
                              <div style={{ display: "flex", justifyContent: "space-between" }}>
                                <Skeleton width="90px" height="13px" borderRadius="4px" />
                                <Skeleton width="70px" height="13px" borderRadius="4px" />
                              </div>
                              <div style={{ display: "flex", justifyContent: "space-between" }}>
                                <Skeleton width="110px" height="10px" borderRadius="4px" />
                                <Skeleton width="55px" height="14px" borderRadius="7px" />
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {!loading && error && (
              <div
                style={{
                  padding: "24px",
                  background: "#fef2f2",
                  border: "1px solid #fecaca",
                  borderRadius: "8px",
                  color: "#991b1b",
                  fontSize: "14px"
                }}
              >
                <div style={{ fontWeight: "700", marginBottom: "6px" }}>Could not load job details</div>
                <div>{error}</div>
                <div style={{ marginTop: "16px", display: "flex", gap: "10px" }}>
                  <button
                    type="button"
                    onClick={() => setReloadTrigger(prev => prev + 1)}
                    style={{
                      padding: "6px 14px",
                      background: "#0284c7",
                      color: "#ffffff",
                      border: "none",
                      borderRadius: "6px",
                      fontSize: "13px",
                      fontWeight: "600",
                      cursor: "pointer"
                    }}
                  >
                    Try again
                  </button>
                  <button
                    type="button"
                    onClick={handleCloseModal}
                    style={{
                      padding: "6px 14px",
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      fontSize: "13px",
                      fontWeight: "600",
                      cursor: "pointer"
                    }}
                  >
                    Close
                  </button>
                </div>
              </div>
            )}

            {!loading && !error && job && (
              <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                {/* Main Job Row Summary Inputs */}
                <div
                  style={{
                    background: "#ffffff",
                    borderRadius: "8px",
                    border: "1px solid #e2e8f0",
                    padding: "16px",
                    boxShadow: "0 1px 3px rgba(0,0,0,0.03)"
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px" }}>
                    <div style={{ fontSize: "11px", fontWeight: "700", textTransform: "uppercase", letterSpacing: "0.04em", color: "#64748b" }}>
                      Primary Job Fields
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                      <span style={{ fontSize: "11px", color: "#64748b" }}>Job note:</span>
                      <NoteIndicatorButton
                        size="sm"
                        note={job?.note || parentRow?.note || ""}
                        onClick={openJobNoteModal}
                        title={job?.note || parentRow?.note ? `Job note: ${job?.note || parentRow?.note}` : "Add note to job"}
                      />
                    </div>
                  </div>

                  <div className="job-detail-primary-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(145px, 1fr))", gap: "12px" }}>
                    {/* Client Name */}
                    <div>
                      <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>Client</label>
                      <input
                        type="text"
                        value={clientVal}
                        onChange={(e) => handleDraftFieldChange("client", e.target.value)}
                        disabled={isFieldLocked("client")}
                        readOnly={isFieldLocked("client")}
                        title={getFieldLockTooltip(isFieldLocked("client"))}
                        style={{
                          width: "100%", padding: "6px 8px", borderRadius: "5px",
                          border: draftEdits.client !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                          fontSize: "13px", fontWeight: "600", outline: "none", boxSizing: "border-box",
                          ...getFieldLockedStyle(isFieldLocked("client"))
                        }}
                      />
                    </div>

                    {/* Job Name */}
                    <div>
                      <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>Job Name</label>
                      <input
                        type="text"
                        value={jobNameVal}
                        onChange={(e) => handleDraftFieldChange("jobName", e.target.value)}
                        disabled={isFieldLocked("jobName")}
                        readOnly={isFieldLocked("jobName")}
                        title={getFieldLockTooltip(isFieldLocked("jobName"))}
                        style={{
                          width: "100%", padding: "6px 8px", borderRadius: "5px",
                          border: draftEdits.jobName !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                          fontSize: "13px", fontWeight: "500", outline: "none", boxSizing: "border-box",
                          ...getFieldLockedStyle(isFieldLocked("jobName"))
                        }}
                      />
                    </div>

                    {/* Job Type */}
                    <div>
                      <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>Type</label>
                      <select
                        value={isRetainer ? "Retainer" : "Project"}
                        onChange={(e) => handleDraftFieldChange("projectRetainer", e.target.value)}
                        disabled={isFieldLocked("projectRetainer") || isVarRetainer}
                        title={getFieldLockTooltip(isFieldLocked("projectRetainer"))}
                        style={{
                          width: "100%", padding: "6px 8px", borderRadius: "5px",
                          border: draftEdits.projectRetainer !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                          fontSize: "13px", fontWeight: "600",
                          background: (isFieldLocked("projectRetainer") || isVarRetainer) ? "#f8fafc" : (isRetainer ? "#e0f2fe" : "#f3e8ff"),
                          color: (isFieldLocked("projectRetainer") || isVarRetainer) ? "#64748b" : (isRetainer ? "#0284c7" : "#7e22ce"),
                          cursor: (isFieldLocked("projectRetainer") || isVarRetainer) ? "not-allowed" : "pointer",
                          outline: "none", boxSizing: "border-box"
                        }}
                      >
                        <option value="Project">Project</option>
                        <option value="Retainer">Retainer</option>
                      </select>
                      {isVarRetainer ? (
                        <div style={{ marginTop: "5px" }}>
                          <span
                            style={{
                              display: "inline-block",
                              padding: "1px 8px",
                              borderRadius: "999px",
                              background: "#f0f9ff",
                              border: "1px solid #bae6fd",
                              color: "#0284c7",
                              fontSize: "10.5px",
                              fontWeight: "600",
                            }}
                          >
                            Variable
                          </span>
                        </div>
                      ) : isRetainer && (() => {
                        const slotDataForVar = extractJobRawSlotsForEligibility(job);
                        const varConvertEligibility = evaluateVariableRetainerConversionEligibility({
                          isVariableRetainer: false,
                          isVariableRetainerSeries: false,
                          isPipeline: !isConfirmed,
                          isReadOnly,
                          isCrmDeal: isJobFromCrm,
                          copiedToConf: Boolean(
                            job?.copiedToConf ||
                            parentRow?.copiedToConf ||
                            String(parentRow?.copiedToConfirmed || "").trim().toLowerCase() === "yes"
                          ),
                          hasExternalSheetLinks: Boolean(
                            job?.externalSheetLinks?.revenue?.spreadsheetId ||
                            job?.externalSheetLinks?.directCosts?.spreadsheetId ||
                            parentRow?.externalSheetLinks?.revenue?.spreadsheetId ||
                            parentRow?.externalSheetLinks?.directCosts?.spreadsheetId
                          ),
                          invoices: slotDataForVar.invoices,
                          expenses: slotDataForVar.expenses,
                          isAdmin,
                        });
                        return (
                          <label
                            title={varConvertEligibility.eligible ? "Convert to a variable-rate retainer" : varConvertEligibility.reason}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "5px",
                              marginTop: "6px",
                              fontSize: "11px",
                              fontWeight: "600",
                              color: varConvertEligibility.eligible ? "#475569" : "#94a3b8",
                              cursor: varConvertEligibility.eligible ? "pointer" : "not-allowed",
                              userSelect: "none",
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={false}
                              disabled={!varConvertEligibility.eligible}
                              onChange={() => {
                                if (varConvertEligibility.eligible) setShowConvertVarModal(true);
                              }}
                              style={{ margin: 0, cursor: varConvertEligibility.eligible ? "pointer" : "not-allowed" }}
                            />
                            Variable rate
                          </label>
                        );
                      })()}
                    </div>

                    {/* Revenue */}
                    <div>
                      <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>Revenue</label>
                      {(() => {
                        const revExtLink = job?.externalSheetLinks?.revenue || parentRow?.externalSheetLinks?.revenue || null;
                        const revExtLinked = Boolean(revExtLink?.spreadsheetId);
                        const dcExtLinkCheck = job?.externalSheetLinks?.directCosts || parentRow?.externalSheetLinks?.directCosts || null;
                        const dcExtLinkedCheck = Boolean(dcExtLinkCheck?.spreadsheetId);
                        const revAllowedExt = !isCrmJobFieldLocked({ ...(job || {}), tabName }, "revenue", { crmTool: effectiveCrmTool, crmDrives: effectiveCrmDrives, crmFieldLocks });
                        const dcAllowedExt = !isCrmJobFieldLocked({ ...(job || {}), tabName }, "directCosts", { crmTool: effectiveCrmTool, crmDrives: effectiveCrmDrives, crmFieldLocks });
                        const canManageExt = Boolean(externalSheetLinkingEnabled && !isReadOnly && revAllowedExt && !job?.isJobCosting && !String(parentRow?.unevenSplit || "").trim().toLowerCase().startsWith("[split]"));
                        const showRevSyncBtn = canManageExt && (extLinkToggle || revExtLinked || (dcAllowedExt && dcExtLinkedCheck));
                        const revFieldLocked = isFieldLocked("revenue");
                        const revDisabled = Boolean(revFieldLocked || revExtLinked);
                        const revTitle = revExtLinked
                          ? "Synced with Google Sheet — click the sync icon to edit or remove the link"
                          : getFieldLockTooltip(revFieldLocked);
                        const matchInvoicedTarget = computeMatchInvoicedRevenueTarget({
                          isConfirmed,
                          isRetainer,
                          isVariableRetainer: isVarRetainer,
                          revenue: activeRevenueNum,
                          rechargedExpenses: activeRechargedNum,
                          realInvoiced: modalRealInvoiced,
                          leftToInvoice: modalLiveLeftToInvoice,
                          persistedLeftToInvoice: persistedMetrics.leftToInvoice,
                          isRevenueBlank: String(revVal ?? "").trim() === "",
                          isDisabled: revDisabled,
                        });
                        return (
                          <>
                          <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
                            <input
                              type="text"
                              value={revVal}
                              onChange={(e) => {
                                if (revDisabled) return;
                                handleDraftFieldChange("revenue", e.target.value);
                              }}
                              onBlur={(e) => {
                                if (!revDisabled && draftEdits.revenue !== undefined) {
                                  const fmt = formatCurrency(e.target.value);
                                  if (fmt && fmt !== draftEdits.revenue) handleDraftFieldChange("revenue", fmt);
                                }
                              }}
                              disabled={revDisabled}
                              readOnly={revDisabled}
                              title={revTitle}
                              style={{
                                flex: 1,
                                width: "100%", padding: "6px 8px", borderRadius: "5px",
                                border: draftEdits.revenue !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                fontSize: "13px", fontWeight: "600", outline: "none", boxSizing: "border-box",
                                ...(revExtLinked
                                  ? { backgroundColor: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" }
                                  : getFieldLockedStyle(revFieldLocked))
                              }}
                            />
                            {showRevSyncBtn && (
                              <button
                                type="button"
                                onClick={() => setExtLinkModalField("revenue")}
                                style={{ padding: 0, border: "none", background: "transparent", cursor: "pointer", display: "inline-flex" }}
                                title={
                                  revExtLinked
                                    ? (revExtLink.lastStatus === "error"
                                      ? `Google Sheet sync failed (${revExtLink.sheetName}!${revExtLink.cellRef}): ${revExtLink.lastError}`
                                      : `Synced with Google Sheet (${revExtLink.sheetName}!${revExtLink.cellRef}) — click to edit or remove`)
                                    : "Link revenue to external Google Sheet"
                                }
                              >
                                <ExternalSheetSyncIcon
                                  size={13}
                                  status={revExtLinked ? (revExtLink.lastStatus === "error" ? "error" : "ok") : "unlinked"}
                                />
                              </button>
                            )}
                          </div>
                          <div style={{ fontSize: "10px", color: "#64748b", marginTop: "3px", lineHeight: "1.2" }}>
                            For retainers, enter the monthly amount
                          </div>
                          {isConfirmed && (metrics.revenue > 0 || metrics.rechargedExpenses > 0 || Boolean(matchInvoicedTarget)) && (
                            <div style={{ marginTop: "4px", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                              {(metrics.revenue > 0 || metrics.rechargedExpenses > 0) && (
                                modalLiveLeftToInvoice > 0.005 ? (
                                  <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "6px", fontWeight: "600", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                                    Left to inv: {formatCurrency(modalLiveLeftToInvoice)}
                                  </span>
                                ) : (
                                  !isRetainer && (
                                    <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "6px", fontWeight: "600", background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" }}>
                                      ✓ Invoiced
                                    </span>
                                  )
                                )
                              )}
                              {matchInvoicedTarget && (
                                <button
                                  type="button"
                                  onClick={() => handleDraftFieldChange("revenue", formatCurrency(matchInvoicedTarget.targetRevenue))}
                                  title={
                                    matchInvoicedTarget.rechargedExpenses > 0
                                      ? `Set fee revenue to ${formatCurrency(matchInvoicedTarget.targetRevenue)} so total billable matches ${formatCurrency(matchInvoicedTarget.realInvoiced)} invoiced (${formatCurrency(matchInvoicedTarget.rechargedExpenses)} recharged)`
                                      : `Set revenue to match ${formatCurrency(matchInvoicedTarget.realInvoiced)} invoiced so far`
                                  }
                                  style={{
                                    padding: "1px 7px",
                                    borderRadius: "6px",
                                    border: "1px solid #93c5fd",
                                    background: "#eff6ff",
                                    color: "#1d4ed8",
                                    fontSize: "10px",
                                    fontWeight: "600",
                                    cursor: "pointer",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  Match invoiced ({formatCurrency(matchInvoicedTarget.targetRevenue)})
                                </button>
                              )}
                            </div>
                          )}
                          </>
                        );
                      })()}
                    </div>

                    {/* Direct Costs */}
                    <div>
                      <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                        {effectiveIsJobCosting ? "Total direct costs (excl. VAT)" : "Direct costs"}
                      </label>
                      {effectiveIsJobCosting ? (
                        <input
                          type="text"
                          value={jcTotals.totalDcFormatted}
                          readOnly
                          disabled
                          title="Calculated from contractor costs, external costs, and any proposal success fee"
                          style={{
                            width: "100%", padding: "6px 8px", borderRadius: "5px",
                            border: "1px solid #e2e8f0",
                            fontSize: "13px", fontWeight: "600", color: "#334155", backgroundColor: "#f1f5f9",
                            cursor: "not-allowed", outline: "none", boxSizing: "border-box"
                          }}
                        />
                      ) : (() => {
                        const dcExtLink = job?.externalSheetLinks?.directCosts || parentRow?.externalSheetLinks?.directCosts || null;
                        const dcExtLinked = Boolean(dcExtLink?.spreadsheetId);
                        const revExtLinkCheck = job?.externalSheetLinks?.revenue || parentRow?.externalSheetLinks?.revenue || null;
                        const revExtLinkedCheck = Boolean(revExtLinkCheck?.spreadsheetId);
                        const revAllowedExt = !isCrmJobFieldLocked({ ...(job || {}), tabName }, "revenue", { crmTool: effectiveCrmTool, crmDrives: effectiveCrmDrives, crmFieldLocks });
                        const dcAllowedExt = !isCrmJobFieldLocked({ ...(job || {}), tabName }, "directCosts", { crmTool: effectiveCrmTool, crmDrives: effectiveCrmDrives, crmFieldLocks });
                        const canManageExt = Boolean(externalSheetLinkingEnabled && !isReadOnly && dcAllowedExt && !job?.isJobCosting && !String(parentRow?.unevenSplit || "").trim().toLowerCase().startsWith("[split]"));
                        const showDcSyncBtn = canManageExt && (extLinkToggle || (revAllowedExt && revExtLinkedCheck) || dcExtLinked);
                        const dcFieldLocked = isFieldLocked("directCosts");
                        const dcDisabled = Boolean(dcFieldLocked || dcExtLinked);
                        const dcTitle = dcExtLinked
                          ? "Synced with Google Sheet — click the sync icon to edit or remove the link"
                          : getFieldLockTooltip(dcFieldLocked);
                        const matchBilledDirectTarget = computeMatchBilledDirectCostsTarget({
                          isConfirmed,
                          isRetainer,
                          isVariableRetainer: isVarRetainer,
                          isJobCostingStyle: effectiveIsJobCosting,
                          directCosts: parseFloat(stripCurrency(directCostsVal)) || 0,
                          realAttachedBills: metrics.realCostsReceived,
                          isDirectCostsBlank: String(directCostsVal ?? "").trim() === "",
                          isDisabled: dcDisabled,
                        });
                        return (
                          <>
                          <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
                            <input
                              type="text"
                              value={directCostsVal}
                              onChange={(e) => {
                                if (dcDisabled) return;
                                handleDraftFieldChange("directCosts", e.target.value);
                              }}
                              onBlur={(e) => {
                                if (!dcDisabled && draftEdits.directCosts !== undefined) {
                                  const fmt = formatCurrency(e.target.value);
                                  if (fmt && fmt !== draftEdits.directCosts) handleDraftFieldChange("directCosts", fmt);
                                }
                              }}
                              disabled={dcDisabled}
                              readOnly={dcDisabled}
                              title={dcTitle}
                              style={{
                                flex: 1,
                                width: "100%", padding: "6px 8px", borderRadius: "5px",
                                border: draftEdits.directCosts !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                fontSize: "13px", color: dcDisabled ? "#64748b" : "#475569", outline: "none", boxSizing: "border-box",
                                ...(dcExtLinked
                                  ? { backgroundColor: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" }
                                  : getFieldLockedStyle(dcFieldLocked))
                              }}
                            />
                            {showDcSyncBtn && (
                              <button
                                type="button"
                                onClick={() => setExtLinkModalField("directCosts")}
                                style={{ padding: 0, border: "none", background: "transparent", cursor: "pointer", display: "inline-flex" }}
                                title={
                                  dcExtLinked
                                    ? (dcExtLink.lastStatus === "error"
                                      ? `Google Sheet sync failed (${dcExtLink.sheetName}!${dcExtLink.cellRef}): ${dcExtLink.lastError}`
                                      : `Synced with Google Sheet (${dcExtLink.sheetName}!${dcExtLink.cellRef}) — click to edit or remove`)
                                    : "Link direct costs to external Google Sheet"
                                }
                              >
                                <ExternalSheetSyncIcon
                                  size={13}
                                  status={dcExtLinked ? (dcExtLink.lastStatus === "error" ? "error" : "ok") : "unlinked"}
                                />
                              </button>
                            )}
                          </div>
                          {isConfirmed && !isRetainer && !isVarRetainer && matchBilledDirectTarget && (
                            <div style={{ marginTop: "4px" }}>
                              <button
                                type="button"
                                onClick={() => handleDraftFieldChange("directCosts", formatCurrency(matchBilledDirectTarget.targetDirectCosts))}
                                title={`Set direct costs to match ${formatCurrency(matchBilledDirectTarget.realAttachedBills)} in attached bills`}
                                style={{
                                  padding: "1px 7px",
                                  borderRadius: "6px",
                                  border: "1px solid #93c5fd",
                                  background: "#eff6ff",
                                  color: "#1d4ed8",
                                  fontSize: "10px",
                                  fontWeight: "600",
                                  cursor: "pointer",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                Match billed ({formatCurrency(matchBilledDirectTarget.targetDirectCosts)})
                              </button>
                            </div>
                          )}
                          </>
                        );
                      })()}
                      {isConfirmed && metrics.directCosts > 0 && (
                        metrics.costsLeftToReceive > 0 ? (
                          <div style={{ marginTop: "4px" }}>
                            <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "6px", fontWeight: "600", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                              Left to rec: {formatCurrency(metrics.costsLeftToReceive)}
                            </span>
                          </div>
                        ) : (
                          <div style={{ marginTop: "4px" }}>
                            <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "6px", fontWeight: "600", background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" }}>
                              ✓ Received
                            </span>
                          </div>
                        )
                      )}
                    </div>

                    {/* Start Date */}
                    <div>
                      <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>Start date</label>
                      <JobDateInput
                        value={startDateVal}
                        onChange={(val) => handleDraftFieldChange("startDate", val)}
                        isDirty={draftEdits.startDate !== undefined}
                        disabled={isFieldLocked("startDate")}
                        readOnly={isFieldLocked("startDate")}
                        title={getFieldLockTooltip(isFieldLocked("startDate"))}
                        defaultBorder={isFieldLocked("startDate") ? "1px solid #e2e8f0" : "1px solid #cbd5e1"}
                        defaultBg={isFieldLocked("startDate") ? "#f8fafc" : "#ffffff"}
                        style={{
                          width: "100%", padding: "6px 8px", boxSizing: "border-box",
                          ...(isFieldLocked("startDate") ? { cursor: "not-allowed", color: "#64748b" } : {})
                        }}
                      />
                    </div>

                    {/* End Date */}
                    <div>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "3px" }}>
                        <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", margin: 0 }}>End Date</label>
                        {isRetainer && !isFieldLocked("endDate") && (
                          <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "10px", fontWeight: "600", color: "#475569", cursor: "pointer", userSelect: "none" }}>
                            <input
                              type="checkbox"
                              checked={isNoEndDateSentinel(endDateVal)}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  handleDraftFieldChange("endDate", NO_END_DATE_SHEET_VALUE);
                                } else {
                                  handleDraftFieldChange("endDate", startDateVal || "");
                                }
                              }}
                              style={{ margin: 0, cursor: "pointer" }}
                            />
                            No end date
                          </label>
                        )}
                      </div>
                      {isNoEndDateSentinel(endDateVal) ? (
                        <input
                          type="text"
                          value="No end date"
                          disabled
                          readOnly
                          title={getFieldLockTooltip(isFieldLocked("endDate"))}
                          style={{
                            width: "100%", padding: "6px 8px", borderRadius: "5px",
                            border: draftEdits.endDate !== undefined ? "1px solid #f59e0b" : "1px solid #e2e8f0",
                            background: "#f8fafc", color: "#64748b", fontSize: "12px", fontWeight: "500",
                            cursor: "not-allowed", boxSizing: "border-box"
                          }}
                        />
                      ) : (
                        <JobDateInput
                          value={endDateVal}
                          onChange={(val) => handleDraftFieldChange("endDate", val)}
                          isDirty={draftEdits.endDate !== undefined}
                          disabled={isFieldLocked("endDate")}
                          readOnly={isFieldLocked("endDate")}
                          title={getFieldLockTooltip(isFieldLocked("endDate"))}
                          defaultBorder={isFieldLocked("endDate") ? "1px solid #e2e8f0" : "1px solid #cbd5e1"}
                          defaultBg={isFieldLocked("endDate") ? "#f8fafc" : "#ffffff"}
                          style={{
                            width: "100%", padding: "6px 8px", boxSizing: "border-box",
                            ...(isFieldLocked("endDate") ? { cursor: "not-allowed", color: "#64748b" } : {})
                          }}
                        />
                      )}
                    </div>

                    {effectiveIsJobCosting && (() => {
                      const existingFeePctNum = parseFloat(String(propSuccFeePctVal ?? "").replace(/[%,\s]/g, "")) || 0;
                      const showLegacyPropSuccFee = !effectiveCommissionsEnabled || existingFeePctNum > 0;
                      const jcFieldLocked = (key) => isFieldLocked(key);
                      return (
                        <div style={{ gridColumn: "1 / -1", padding: "10px 12px", background: "#f8fafc", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
                          <div style={{ fontSize: "11px", fontWeight: "700", color: "#334155", marginBottom: "8px" }}>
                            Job costing breakdown
                          </div>
                          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "10px" }}>
                            <div>
                              <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>Fixed or variable</label>
                              <select
                                value={fixedVariableVal || "Fixed"}
                                disabled={jcFieldLocked("fixedVariable")}
                                title={getFieldLockTooltip(jcFieldLocked("fixedVariable"))}
                                onChange={(e) => handleDraftFieldChange("fixedVariable", e.target.value)}
                                style={{
                                  width: "100%", padding: "6px 8px", borderRadius: "5px",
                                  border: draftEdits.fixedVariable !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                  fontSize: "13px", color: "#0f172a", background: "#ffffff", outline: "none", boxSizing: "border-box",
                                  ...getFieldLockedStyle(jcFieldLocked("fixedVariable")),
                                }}
                              >
                                <option value="Fixed">Fixed</option>
                                <option value="Variable">Variable</option>
                              </select>
                            </div>
                            <div>
                              <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>Contractor costs (override)</label>
                              <input
                                type="text"
                                value={contractorCostsVal}
                                disabled={jcFieldLocked("contractorCosts")}
                                readOnly={jcFieldLocked("contractorCosts")}
                                title={getFieldLockTooltip(jcFieldLocked("contractorCosts"))}
                                placeholder={`Auto: ${jcTotals.equivContractorFormatted} (${jcTotals.equivDays.toFixed(1)}d)`}
                                onChange={(e) => handleDraftFieldChange("contractorCosts", e.target.value)}
                                onBlur={(e) => {
                                  if (!jcFieldLocked("contractorCosts") && draftEdits.contractorCosts !== undefined) {
                                    const raw = String(e.target.value || "").trim();
                                    if (raw !== "") {
                                      const fmt = formatCurrency(raw);
                                      if (fmt && fmt !== draftEdits.contractorCosts) handleDraftFieldChange("contractorCosts", fmt);
                                    }
                                  }
                                }}
                                style={{
                                  width: "100%", padding: "6px 8px", borderRadius: "5px",
                                  border: draftEdits.contractorCosts !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                  fontSize: "13px", color: "#0f172a", outline: "none", boxSizing: "border-box",
                                  ...getFieldLockedStyle(jcFieldLocked("contractorCosts")),
                                }}
                              />
                              <div style={{ fontSize: "10.5px", color: "#64748b", marginTop: "3px" }}>
                                {effectiveMatchContractorToBills
                                  ? `Auto-matching ${formatCurrency(metrics.realCostsReceived)} attached bills`
                                  : `Leave blank for day-rate auto (${jcTotals.equivContractorFormatted})`}
                              </div>
                              {isConfirmed && !isRetainer && !isVarRetainer && (() => {
                                const ccLocked = jcFieldLocked("contractorCosts");
                                const currentContractorNum = String(contractorCostsVal ?? "").trim() !== ""
                                  ? (parseFloat(String(stripCurrency(contractorCostsVal) ?? "").replace(/[£$€,\s]/g, "")) || 0)
                                  : jcTotals.equivContractorCosts;
                                const matchBilledContractorTarget = computeMatchBilledContractorCostsTarget({
                                  isConfirmed,
                                  isRetainer,
                                  isVariableRetainer: isVarRetainer,
                                  isJobCostingStyle: effectiveIsJobCosting,
                                  contractorCosts: currentContractorNum,
                                  externalCosts: jcTotals.extCostsNum,
                                  legacyPropSuccFeeAmt: jcTotals.propSuccFeeAmt,
                                  realAttachedBills: metrics.realCostsReceived,
                                  isContractorCostsBlank: String(contractorCostsVal ?? "").trim() === "",
                                  isDisabled: ccLocked,
                                });
                                const lockedVal = computeJobCostingContractorFromBills({
                                  realAttachedBills: metrics.realCostsReceived,
                                  externalCosts: jcTotals.extCostsNum,
                                  legacyPropSuccFeeAmt: jcTotals.propSuccFeeAmt,
                                });
                                return (
                                  <div style={{ marginTop: "5px", display: "flex", flexDirection: "column", gap: "4px" }}>
                                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "11px", fontWeight: "600", color: ccLocked ? "#94a3b8" : "#334155", cursor: ccLocked ? "not-allowed" : "pointer" }}>
                                      <input
                                        type="checkbox"
                                        checked={effectiveMatchContractorToBills}
                                        disabled={ccLocked}
                                        onChange={(e) => {
                                          if (ccLocked) return;
                                          const checked = e.target.checked;
                                          setDraftEdits((prev) => ({
                                            ...prev,
                                            matchContractorToBills: checked,
                                            ...(checked ? { contractorCosts: formatCurrency(lockedVal) } : {}),
                                          }));
                                        }}
                                      />
                                      Auto-match attached bills
                                    </label>
                                    <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                                      {!effectiveMatchContractorToBills && matchBilledContractorTarget && (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setDraftEdits((prev) => ({
                                              ...prev,
                                              contractorCosts: formatCurrency(matchBilledContractorTarget.targetContractorCosts),
                                              matchContractorToBills: false,
                                            }))
                                          }
                                          title={`Set contractor costs to ${formatCurrency(matchBilledContractorTarget.targetContractorCosts)} so total direct costs match ${formatCurrency(matchBilledContractorTarget.realAttachedBills)} in attached bills`}
                                          style={{
                                            padding: "1px 7px",
                                            borderRadius: "6px",
                                            border: "1px solid #93c5fd",
                                            background: "#eff6ff",
                                            color: "#1d4ed8",
                                            fontSize: "10px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            whiteSpace: "nowrap",
                                          }}
                                        >
                                          Match billed ({formatCurrency(matchBilledContractorTarget.targetContractorCosts)})
                                        </button>
                                      )}
                                      {!ccLocked && (String(contractorCostsVal || "").trim() !== "" || effectiveMatchContractorToBills) && (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setDraftEdits((prev) => ({
                                              ...prev,
                                              contractorCosts: "",
                                              matchContractorToBills: false,
                                            }))
                                          }
                                          style={{
                                            padding: "1px 7px",
                                            borderRadius: "6px",
                                            border: "1px solid #cbd5e1",
                                            background: "#ffffff",
                                            color: "#475569",
                                            fontSize: "10px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            whiteSpace: "nowrap",
                                          }}
                                        >
                                          Reset to day-rate
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                );
                              })()}
                            </div>
                            <div>
                              <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>External costs</label>
                              <input
                                type="text"
                                value={externalCostsVal}
                                disabled={jcFieldLocked("externalCosts")}
                                readOnly={jcFieldLocked("externalCosts")}
                                title={getFieldLockTooltip(jcFieldLocked("externalCosts"))}
                                placeholder="£0.00"
                                onChange={(e) => handleDraftFieldChange("externalCosts", e.target.value)}
                                onBlur={(e) => {
                                  if (!jcFieldLocked("externalCosts") && draftEdits.externalCosts !== undefined) {
                                    const raw = String(e.target.value || "").trim();
                                    if (raw !== "") {
                                      const fmt = formatCurrency(raw);
                                      if (fmt && fmt !== draftEdits.externalCosts) handleDraftFieldChange("externalCosts", fmt);
                                    }
                                  }
                                }}
                                style={{
                                  width: "100%", padding: "6px 8px", borderRadius: "5px",
                                  border: draftEdits.externalCosts !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                  fontSize: "13px", color: "#0f172a", outline: "none", boxSizing: "border-box",
                                  ...getFieldLockedStyle(jcFieldLocked("externalCosts")),
                                }}
                              />
                            </div>
                            {showLegacyPropSuccFee && (
                              <>
                                <div>
                                  <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>% prop. success fee</label>
                                  <input
                                    type="text"
                                    value={propSuccFeePctVal}
                                    disabled={jcFieldLocked("propSuccFeePct")}
                                    readOnly={jcFieldLocked("propSuccFeePct")}
                                    title={getFieldLockTooltip(jcFieldLocked("propSuccFeePct"))}
                                    placeholder="0%"
                                    onChange={(e) => handleDraftFieldChange("propSuccFeePct", e.target.value)}
                                    style={{
                                      width: "100%", padding: "6px 8px", borderRadius: "5px",
                                      border: draftEdits.propSuccFeePct !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                      fontSize: "13px", color: "#0f172a", outline: "none", boxSizing: "border-box",
                                      ...getFieldLockedStyle(jcFieldLocked("propSuccFeePct")),
                                    }}
                                  />
                                </div>
                                <div>
                                  <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>Prop. success fee rec.</label>
                                  <input
                                    type="text"
                                    value={propSuccFeeRecVal}
                                    disabled={jcFieldLocked("propSuccFeeRec")}
                                    readOnly={jcFieldLocked("propSuccFeeRec")}
                                    title={getFieldLockTooltip(jcFieldLocked("propSuccFeeRec"))}
                                    placeholder="e.g. Patrick"
                                    onChange={(e) => handleDraftFieldChange("propSuccFeeRec", e.target.value)}
                                    style={{
                                      width: "100%", padding: "6px 8px", borderRadius: "5px",
                                      border: draftEdits.propSuccFeeRec !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                      fontSize: "13px", color: "#0f172a", outline: "none", boxSizing: "border-box",
                                      ...getFieldLockedStyle(jcFieldLocked("propSuccFeeRec")),
                                    }}
                                  />
                                  {jcTotals.propSuccFeeAmt > 0 && (
                                    <div style={{ fontSize: "10.5px", color: "#64748b", marginTop: "3px" }}>
                                      Fee: {jcTotals.propSuccFeeAmtFormatted}
                                    </div>
                                  )}
                                </div>
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })()}

                    {isConfirmed && isRetainer && (
                      <div style={{ gridColumn: "1 / -1", display: "flex", justifyContent: "flex-end", marginTop: "4px" }}>
                        <button
                          type="button"
                          onClick={() => setRetainerChangeSendDates({
                            client: clientVal,
                            endClientName: clientVal,
                            jobName: jobNameVal,
                            confirmedRow: parentRow?.rowNum,
                            clientId: resolvedClientInfo?.clientId,
                            clientName: resolvedClientInfo?.clientName || target?.clientName
                          })}
                          style={{
                            padding: "4px 10px",
                            background: "#f0f9ff",
                            color: "#0284c7",
                            border: "1px solid #bae6fd",
                            borderRadius: "6px",
                            fontSize: "12px",
                            fontWeight: "600",
                            cursor: "pointer",
                            display: "flex",
                            alignItems: "center",
                            gap: "4px"
                          }}
                        >
                          Change expected send dates
                        </button>
                      </div>
                    )}

                    {/* % Likelihood - Only for Pipeline jobs */}
                    {!isConfirmed && (
                      <div>
                        <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>Likelihood</label>
                        <input
                          type="text"
                          value={likelihoodVal !== undefined && likelihoodVal !== "" ? likelihoodVal : ""}
                          onChange={(e) => handleDraftFieldChange("likelihood", e.target.value)}
                          onBlur={(e) => {
                            if (!isFieldLocked("likelihood") && draftEdits.likelihood !== undefined) {
                              const fmt = normalizeLikelihoodInput(e.target.value);
                              if (fmt && fmt !== draftEdits.likelihood) handleDraftFieldChange("likelihood", fmt);
                            }
                          }}
                          disabled={isFieldLocked("likelihood")}
                          readOnly={isFieldLocked("likelihood")}
                          title={getFieldLockTooltip(isFieldLocked("likelihood"))}
                          style={{
                            width: "100%", padding: "6px 8px", borderRadius: "5px",
                            border: draftEdits.likelihood !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                            fontSize: "13px", fontWeight: "600",
                            color: isFieldLocked("likelihood") ? "#64748b" : "#0369a1",
                            backgroundColor: isFieldLocked("likelihood") ? "#f8fafc" : "#ffffff",
                            cursor: isFieldLocked("likelihood") ? "not-allowed" : "text",
                            outline: "none", boxSizing: "border-box"
                          }}
                        />
                      </div>
                    )}
                  </div>
                </div>

                {/* Sub-grid of 3 Expanded Cards */}
                <div className="job-detail-cards-grid" style={{ gap: "16px" }}>
                  {/* Card 1: Additional Job Information */}
                  <div
                    style={{
                      background: "#ffffff",
                      borderRadius: "8px",
                      border: "1px solid #e2e8f0",
                      padding: "16px",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                    }}
                  >
                    <div style={{ fontSize: "12px", fontWeight: "700", color: "#0f172a", textTransform: "uppercase", letterSpacing: "0.03em", marginBottom: "12px", borderBottom: "1px solid #f1f5f9", paddingBottom: "6px" }}>
                      Additional Information
                    </div>

                    <div className="job-detail-addl-info-grid" style={{ gap: "10px" }}>
                      {/* Date Confirmed */}
                      <div>
                        <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                          {isConfirmed ? "Date Confirmed" : "Date Added"}
                        </label>
                        <JobDateInput
                          value={dateConfVal}
                          onChange={(val) => handleDraftFieldChange("dateConf", val)}
                          isDirty={draftEdits.dateConf !== undefined}
                          disabled={isFieldLocked("dateConf")}
                          readOnly={isFieldLocked("dateConf")}
                          title={getFieldLockTooltip(isFieldLocked("dateConf"))}
                          defaultBorder={isFieldLocked("dateConf") ? "1px solid #e2e8f0" : "1px solid #cbd5e1"}
                          defaultBg={isFieldLocked("dateConf") ? "#f8fafc" : "#ffffff"}
                          style={{
                            width: "100%", padding: "5px 7px", boxSizing: "border-box",
                            ...(isFieldLocked("dateConf") ? { cursor: "not-allowed", color: "#64748b" } : {})
                          }}
                        />
                      </div>

                      {/* Project Code */}
                      <div>
                        <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                          Project Code
                        </label>
                        <input
                          type="text"
                          value={projectCodeVal || ""}
                          onChange={(e) => handleDraftFieldChange("projectCode", e.target.value)}
                          placeholder="e.g. PRJ-2026-01"
                          disabled={isFieldLocked("projectCode")}
                          readOnly={isFieldLocked("projectCode")}
                          title={getFieldLockTooltip(isFieldLocked("projectCode"))}
                          style={{
                            width: "100%", padding: "5px 7px", borderRadius: "5px",
                            border: draftEdits.projectCode !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                            fontSize: "12px", outline: "none", boxSizing: "border-box",
                            ...getFieldLockedStyle(isFieldLocked("projectCode"))
                          }}
                        />
                        {isJobFromCrm && isCrmUnlocked && (
                          <div style={{ marginTop: "3px", fontSize: "10.5px", color: "#b45309", lineHeight: "1.25" }}>
                            {crmDisplayName || "CRM"} deal ID — changing this may break sync matching.
                          </div>
                        )}
                      </div>

                      {/* Lead Source */}
                      <div>
                        <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                          Lead Source
                        </label>
                        <select
                          value={leadSrcVal || ""}
                          onChange={(e) => handleDraftFieldChange("leadSrc", e.target.value)}
                          disabled={isFieldLocked("leadSrc")}
                          title={getFieldLockTooltip(isFieldLocked("leadSrc"))}
                          style={{
                            width: "100%", padding: "5px 7px", borderRadius: "5px",
                            border: draftEdits.leadSrc !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                            fontSize: "12px", outline: "none",
                            background: isFieldLocked("leadSrc") ? "#f8fafc" : "#ffffff",
                            color: isFieldLocked("leadSrc") ? "#64748b" : "#0f172a",
                            cursor: isFieldLocked("leadSrc") ? "not-allowed" : "pointer",
                            boxSizing: "border-box"
                          }}
                        >
                          <option value="">Select Lead Source...</option>
                          {lsOptions.map((opt) => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                      </div>

                      {/* Product Line */}
                      <div>
                        <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                          Product Line
                        </label>
                        <select
                          value={prodLineVal || ""}
                          onChange={(e) => handleDraftFieldChange("prodLine", e.target.value)}
                          disabled={isFieldLocked("prodLine")}
                          title={getFieldLockTooltip(isFieldLocked("prodLine"))}
                          style={{
                            width: "100%", padding: "5px 7px", borderRadius: "5px",
                            border: draftEdits.prodLine !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                            fontSize: "12px", outline: "none",
                            background: isFieldLocked("prodLine") ? "#f8fafc" : "#ffffff",
                            color: isFieldLocked("prodLine") ? "#64748b" : "#0f172a",
                            cursor: isFieldLocked("prodLine") ? "not-allowed" : "pointer",
                            boxSizing: "border-box"
                          }}
                        >
                          <option value="">Select Product Line...</option>
                          {plOptions.map((opt) => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                      </div>

                      {/* VAT Applicable */}
                      <div>
                        <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                          VAT Applicable?
                        </label>
                        <select
                          value={vatVal}
                          onChange={(e) => handleDraftFieldChange("vat", e.target.value)}
                          disabled={isFieldLocked("vat")}
                          title={getFieldLockTooltip(isFieldLocked("vat"))}
                          style={{
                            width: "100%", padding: "5px 7px", borderRadius: "5px",
                            border: draftEdits.vat !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                            fontSize: "12px", outline: "none",
                            background: isFieldLocked("vat") ? "#f8fafc" : "#ffffff",
                            color: isFieldLocked("vat") ? "#64748b" : "#0f172a",
                            cursor: isFieldLocked("vat") ? "not-allowed" : "pointer",
                            boxSizing: "border-box"
                          }}
                        >
                          <option value="Yes">Yes</option>
                          <option value="No">No</option>
                        </select>
                      </div>

                      {/* Recharged expenses (Confirmed only) */}
                      {isConfirmed && (() => {
                        const rechNum = activeRechargedNum;
                        const isRechOpen = hasRechargedExpenses || rechNum > 0 || activeDraftInvoices.some((i) => (parseFloat(stripCurrency(i.ofWhichRechgd)) || 0) > 0);
                        return (
                          <div style={{ gridColumn: "span 2", marginTop: "4px", padding: "8px 10px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "11px", fontWeight: "700", color: "#334155", cursor: isReadOnly ? "not-allowed" : "pointer", margin: 0 }}>
                                <input
                                  type="checkbox"
                                  checked={isRechOpen}
                                  disabled={isReadOnly}
                                  onChange={(e) => {
                                    const checked = e.target.checked;
                                    setHasRechargedExpenses(checked);
                                    if (!checked) {
                                      handleDraftFieldChange("rechargedExpenses", "");
                                      if (!isRetainer) {
                                        applySmartRechargedToDraftInvoices("");
                                      }
                                    }
                                  }}
                                />
                                Recharged expenses?
                              </label>
                              {isRechOpen && (
                                <span style={{ fontSize: "11px", color: "#475569", fontWeight: "600" }}>
                                  Total billable (excl. VAT): {formatCurrency(activeBillableNum)}
                                </span>
                              )}
                            </div>
                            {isRechOpen && (
                              <div style={{ marginTop: "6px", display: "flex", alignItems: "center", gap: "8px" }}>
                                <label style={{ fontSize: "11px", fontWeight: "600", color: "#64748b", whiteSpace: "nowrap" }}>
                                  Recharged expenses (excl. VAT)
                                </label>
                                <input
                                  type="text"
                                  value={rechVal ?? ""}
                                  onChange={(e) => handleDraftFieldChange("rechargedExpenses", e.target.value)}
                                  onBlur={(e) => !isRetainer && applySmartRechargedToDraftInvoices(e.target.value)}
                                  disabled={isReadOnly}
                                  placeholder="0.00"
                                  style={{
                                    width: "130px",
                                    padding: "5px 7px",
                                    borderRadius: "5px",
                                    border: draftEdits.rechargedExpenses !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                    fontSize: "12px",
                                    outline: "none",
                                    background: isReadOnly ? "#f8fafc" : "#ffffff",
                                    color: isReadOnly ? "#64748b" : "#0f172a",
                                    textAlign: "right",
                                    boxSizing: "border-box"
                                  }}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })()}

                      {/* Link to external Google Sheet (Confirmed & Pipeline when enabled in client settings) */}
                      {externalSheetLinkingEnabled && !job?.isJobCosting && (() => {
                        const extLinks = job?.externalSheetLinks || parentRow?.externalSheetLinks || null;
                        const hasAnyExtLink = Boolean(extLinks?.revenue?.spreadsheetId || extLinks?.directCosts?.spreadsheetId);
                        const hasSplit = String(unevenSplitVal || "").trim().toLowerCase().startsWith("[split]");
                        const revAllowedExt = !isCrmJobFieldLocked({ ...(job || {}), tabName }, "revenue", { crmTool: effectiveCrmTool, crmDrives: effectiveCrmDrives, crmFieldLocks });
                        const dcAllowedExt = !isCrmJobFieldLocked({ ...(job || {}), tabName }, "directCosts", { crmTool: effectiveCrmTool, crmDrives: effectiveCrmDrives, crmFieldLocks });
                        const crmBlocksAllExt = Boolean(isJobFromCrm && !revAllowedExt && !dcAllowedExt);
                        const extLinkDisabled = Boolean(isReadOnly || crmBlocksAllExt || hasSplit || unlinkingExt);
                        const extChecked = hasAnyExtLink || extLinkToggle;
                        const extDisableReason = crmBlocksAllExt
                          ? `External sheet linking is disabled for CRM-synced jobs (${crmDisplayName})`
                          : hasSplit
                            ? "External sheet linking is disabled when uneven revenue split is active"
                            : isReadOnly
                              ? "Read-only session"
                              : "Show sync icons next to revenue and direct costs to link external Google Sheet cells";

                        return (
                          <div style={{ gridColumn: "span 2", marginTop: "4px", padding: "8px 10px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                              <label
                                title={extDisableReason}
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "6px",
                                  fontSize: "11px",
                                  fontWeight: "700",
                                  color: extLinkDisabled ? "#94a3b8" : "#334155",
                                  cursor: extLinkDisabled ? "not-allowed" : "pointer",
                                  margin: 0,
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={extChecked}
                                  disabled={extLinkDisabled}
                                  onChange={async (e) => {
                                    const checked = e.target.checked;
                                    if (!checked && hasAnyExtLink) {
                                      const ok = window.confirm("Remove external Google Sheet link(s) from this job? The current numeric amounts will be kept.");
                                      if (!ok) return;
                                      setUnlinkingExt(true);
                                      try {
                                        const resp = await fetch("/api/pma/external-sheet-link", {
                                          method: "POST",
                                          headers: { "Content-Type": "application/json" },
                                          body: JSON.stringify({
                                            action: "unlink",
                                            clientName: resolvedClientInfo.client?.clientName || target?.clientName || "",
                                            clientId: resolvedClientInfo.clientId || "",
                                            jobUuid: job?.jobUuid || parentRow?.jobUuid || null,
                                            tabName,
                                            rowNum: parentRow?.rowNum,
                                            jobLabel: `${parentRow?.client || job?.client || ""} — ${parentRow?.jobName || job?.jobName || ""}`,
                                            fieldType: "all",
                                          }),
                                        });
                                        const resData = await resp.json();
                                        if (!resp.ok || !resData?.success) {
                                          alert(resData?.error || "Failed to remove external sheet links.");
                                          return;
                                        }
                                        setExtLinkToggle(false);
                                        hasSavedChangesRef.current = true;
                                        setReloadTrigger((t) => t + 1);
                                        if (typeof onJobSaved === "function") onJobSaved({ rowNum: parentRow?.rowNum, subModalSaved: true });
                                        if (typeof onSaved === "function") onSaved({ rowNum: parentRow?.rowNum, subModalSaved: true });
                                      } catch (err) {
                                        alert(err?.message || "Failed to remove external sheet links.");
                                      } finally {
                                        setUnlinkingExt(false);
                                      }
                                      return;
                                    }
                                    setExtLinkToggle(checked);
                                  }}
                                />
                                Link to external sheet
                              </label>
                              {hasAnyExtLink && (
                                <span style={{ fontSize: "11px", color: "#0369a1", fontWeight: "600" }}>
                                  Synced with Google Sheet
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })()}

                      {/* Revenue Split */}
                      {(splitEnabled || String(unevenSplitVal).toLowerCase().startsWith("[split]")) && (() => {
                        const hasAnyExtLink = Boolean(
                          job?.externalSheetLinks?.revenue?.spreadsheetId ||
                          job?.externalSheetLinks?.directCosts?.spreadsheetId ||
                          parentRow?.externalSheetLinks?.revenue?.spreadsheetId ||
                          parentRow?.externalSheetLinks?.directCosts?.spreadsheetId
                        );
                        const revFieldLockedForSplit = isFieldLocked("revenue");
                        const splitBtnDisabled = Boolean(revFieldLockedForSplit || hasAnyExtLink);
                        const splitBtnTitle = hasAnyExtLink
                          ? "Remove external Google Sheet links before configuring an uneven split"
                          : (revFieldLockedForSplit ? getFieldLockTooltip(true) : undefined);
                        return (
                        <div style={{ gridColumn: "span 2", marginTop: "4px", padding: "8px 10px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                            <div>
                              <div style={{ fontSize: "11px", fontWeight: "700", color: "#334155" }}>Revenue split</div>
                              <div style={{ fontSize: "11px", color: "#64748b" }}>
                                {isRetainer
                                  ? "Even monthly (Retainer)"
                                  : String(unevenSplitVal).toLowerCase().startsWith("[split]")
                                    ? "Custom uneven split active"
                                    : "Even monthly distribution"}
                              </div>
                            </div>
                            {!isRetainer && (
                              <button
                                type="button"
                                disabled={splitBtnDisabled}
                                title={splitBtnTitle}
                                onClick={() => {
                                  if (splitBtnDisabled) return;
                                  const mergedJobRow = {
                                    ...parentRow,
                                    ...draftEdits,
                                    startDate: draftEdits.startDate !== undefined ? draftEdits.startDate : parentRow.startDate,
                                    endDate: draftEdits.endDate !== undefined ? draftEdits.endDate : parentRow.endDate,
                                    revenue: draftEdits.revenue !== undefined ? draftEdits.revenue : parentRow.revenue,
                                    client: draftEdits.client !== undefined ? draftEdits.client : parentRow.client,
                                    jobName: draftEdits.jobName !== undefined ? draftEdits.jobName : parentRow.jobName,
                                  };
                                  setJobsEditSplit({ jobRow: mergedJobRow, tabName, crmOverride: isCrmUnlocked });
                                }}
                                style={{
                                  padding: "4px 9px", borderRadius: "5px", border: "1px solid #cbd5e1",
                                  background: splitBtnDisabled ? "#f1f5f9" : (String(unevenSplitVal).toLowerCase().startsWith("[split]") ? "#0284c7" : "#ffffff"),
                                  color: splitBtnDisabled ? "#94a3b8" : (String(unevenSplitVal).toLowerCase().startsWith("[split]") ? "#ffffff" : "#0284c7"),
                                  fontSize: "11px", fontWeight: "600", cursor: splitBtnDisabled ? "not-allowed" : "pointer"
                                }}
                              >
                                Configure split
                              </button>
                            )}
                          </div>
                        </div>
                        );
                      })()}

                      {Boolean(commissionsData?.settings?.enabled ?? effectiveCommissionsEnabled) && (() => {
                        const revNumComm = parseFloat(String(stripCurrency(revVal) ?? "").replace(/[£$€,\s]/g, "")) || 0;
                        const rechNumComm = parseFloat(String(stripCurrency(rechVal) ?? "").replace(/[£$€,\s]/g, "")) || 0;
                        const dcNumComm = effectiveIsJobCosting
                          ? jcTotals.totalDcNum
                          : (parseFloat(String(stripCurrency(directCostsVal) ?? "").replace(/[£$€,\s]/g, "")) || 0);
                        const likRaw = parseFloat(String(likelihoodVal || "50").replace(/[%,\s]/g, "")) || 0;
                        const likFrac = isConfirmed ? 1 : Math.max(0, Math.min(1, likRaw > 1 ? likRaw / 100 : likRaw));
                        const dealTarget = {
                          jobId: job?.jobUuid || parentRow?.jobUuid || null,
                          retainerSeriesId: job?.retainerSeriesId || null,
                          tabType: isConfirmed ? "confirmed" : "pipeline",
                          isRetainer,
                          isVariableRetainer: Boolean(job?.isVariableRetainerSeries || job?.isVariableRetainer),
                          customerName: clientVal || "",
                          jobName: jobNameVal || "",
                          projectCode: projectCodeVal || "",
                          feeRevenue: revNumComm,
                          rechargedExpenses: rechNumComm,
                          directCosts: dcNumComm,
                          externalCosts: effectiveIsJobCosting ? jcTotals.extCostsNum : 0,
                          isJobCosting: effectiveIsJobCosting,
                          likelihoodPct: likFrac,
                        };
                        const dealAgreements = typeof getDealAgreements === "function" ? getDealAgreements(dealTarget) : [];
                        const commSummary = typeof getDealCommissionSummary === "function" ? getDealCommissionSummary(dealTarget) : null;
                        const totalUnweighted = Number(commSummary?.totalUnweightedCommission) || 0;
                        return (
                          <div style={{ gridColumn: "span 2", marginTop: "4px", padding: "8px 10px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                              <div>
                                <div style={{ fontSize: "11px", fontWeight: "700", color: "#334155" }}>Commissions</div>
                                <div style={{ fontSize: "11px", color: "#64748b" }}>
                                  {dealAgreements.length > 0
                                    ? `${dealAgreements.length} ${dealAgreements.length === 1 ? "agreement" : "agreements"} · ${formatCurrency(totalUnweighted)}`
                                    : "No commissions attached"}
                                </div>
                              </div>
                              {(!isReadOnly || dealAgreements.length > 0) && (
                                <button
                                  type="button"
                                  onClick={() => setCommissionsModalDeal(dealTarget)}
                                  style={{
                                    padding: "4px 9px",
                                    borderRadius: "5px",
                                    border: dealAgreements.length > 0 ? "1px solid #bae6fd" : "1px solid #cbd5e1",
                                    background: dealAgreements.length > 0 ? "#f0f9ff" : "#ffffff",
                                    color: dealAgreements.length > 0 ? "#0369a1" : "#334155",
                                    fontSize: "11px",
                                    fontWeight: "600",
                                    cursor: "pointer"
                                  }}
                                >
                                  {isReadOnly
                                    ? "View commissions"
                                    : dealAgreements.length > 0
                                      ? "Manage commissions"
                                      : "Add commission"}
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })()}
                    </div>
                  </div>

                  {/* Card 2: Invoices */}
                  <div
                    style={{
                      background: "#ffffff",
                      borderRadius: "8px",
                      border: "1px solid #e2e8f0",
                      padding: "16px",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.02)",
                      display: "flex",
                      flexDirection: "column",
                      boxSizing: "border-box",
                      maxWidth: "100%",
                      minWidth: 0,
                      overflow: "hidden"
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px", borderBottom: "1px solid #f1f5f9", paddingBottom: "6px", gap: "8px", flexWrap: "wrap" }}>
                      <div style={{ fontSize: "12px", fontWeight: "700", color: "#0f172a", textTransform: "uppercase", letterSpacing: "0.03em" }}>
                        Invoices ({isRetainer ? invoiceItems.length : activeDraftInvoices.length})
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        {activeBillableNum > 0 && (
                          leftToInvoiceAmount <= 0.01 ? (
                            <span style={{ fontSize: "10px", padding: "2px 8px", borderRadius: "10px", fontWeight: "600", background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" }}>
                              ✓ 100% invoiced
                            </span>
                          ) : (
                            <span style={{ fontSize: "10px", padding: "2px 8px", borderRadius: "10px", fontWeight: "600", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                              Remaining to invoice: {formatCurrency(leftToInvoiceAmount)}
                            </span>
                          )
                        )}
                        {isConfirmed && hasAccountingIntegration && !isReadOnly && (
                          <button
                            type="button"
                            onClick={() => setAssignModalType("invoice")}
                            style={{
                              padding: "3px 9px",
                              borderRadius: "5px",
                              border: "1px solid #bfdbfe",
                              background: "#eff6ff",
                              color: "#1d4ed8",
                              fontSize: "11px",
                              fontWeight: "600",
                              cursor: "pointer",
                            }}
                          >
                            Assign invoice
                          </button>
                        )}
                      </div>
                    </div>

                    {isRetainer ? (
                      <div style={{ display: "flex", flexDirection: "column", gap: "8px", maxHeight: "380px", overflowY: "auto", paddingRight: "4px" }}>
                        {invoiceItems.length === 0 ? (
                          <div style={{ fontSize: "12px", color: "#94a3b8", fontStyle: "italic", padding: "8px 0" }}>
                            No invoices found.
                          </div>
                        ) : (
                          invoiceItems.map((item) => {
                            if (item.isComposite) {
                              return (
                                <div
                                  key={item.id}
                                  onClick={() => {
                                    const targetSlotItem = item.balanceTranche || item.receivedTranches[0] || item;
                                    setInvoicesEditSlot({
                                      rowNum: targetSlotItem.rowNum,
                                      slotNum: targetSlotItem.slotNum,
                                      slot: targetSlotItem.slot,
                                      jobClient: targetSlotItem.row?.client || parentRow.client || job.client,
                                      jobName: targetSlotItem.row?.jobName || parentRow.jobName || job.jobName,
                                      slotLabel: item.label,
                                      tabName,
                                      job
                                    });
                                  }}
                                  style={{
                                    padding: "9px 12px",
                                    borderRadius: "7px",
                                    border: "1px solid #bfdbfe",
                                    background: "#ffffff",
                                    cursor: "pointer",
                                    transition: "all 0.15s ease",
                                    boxSizing: "border-box",
                                    maxWidth: "100%",
                                    overflow: "hidden",
                                    flexShrink: 0,
                                    display: "flex",
                                    flexDirection: "column",
                                    gap: "5px"
                                  }}
                                  title="Part-paid invoice. Click to view or edit balance payment terms."
                                  onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#60a5fa"; e.currentTarget.style.background = "#eff6ff"; }}
                                  onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#bfdbfe"; e.currentTarget.style.background = "#ffffff"; }}
                                >
                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                      <span style={{ fontSize: "13px", fontWeight: "700", color: "#0047AB" }}>
                                        #{item.slot.ref}
                                      </span>
                                      <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "8px", fontWeight: "600", background: item.isFullyPaid ? "#dcfce7" : "#eff6ff", color: item.isFullyPaid ? "#166534" : "#1d4ed8", border: item.isFullyPaid ? "1px solid #bbf7d0" : "1px solid #bfdbfe" }}>
                                        {item.isFullyPaid ? `Paid in full (${item.receivedTranches.length} payments)` : `Part-paid (${item.percentPaid.toFixed(1)}%)`}
                                      </span>
                                      {hasAccountingIntegration && item.slot.ref && (
                                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                                          <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                          <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                        </svg>
                                      )}
                                      {isRetainer && item.row && (
                                        <span style={{ fontSize: "10px", color: "#64748b" }}>
                                          ({getRetainerRowMonthLabel(item.row, 0, job)})
                                        </span>
                                      )}
                                      {item.slot?.ref && (
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            setViewingInvoiceDetails({
                                              invoiceNo: item.slot.ref,
                                              fallbackSummary: {
                                                client: item.row?.client || parentRow.client || job.client,
                                                jobName: item.row?.jobName || parentRow.jobName || job.jobName,
                                                amount: item.totalAmount,
                                                sentDate: item.receivedTranches?.[0]?.slot?.sentDate || item.slot?.sentDate || "",
                                                status: item.isFullyPaid ? "Paid" : "Part-paid",
                                              },
                                            });
                                          }}
                                          style={{
                                            padding: "2px 7px",
                                            borderRadius: "5px",
                                            border: "1px solid #cbd5e1",
                                            background: "#ffffff",
                                            color: "#475569",
                                            fontSize: "10.5px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            whiteSpace: "nowrap",
                                          }}
                                        >
                                          View details
                                        </button>
                                      )}
                                    </div>
                                    <div style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>
                                      Total: {formatCurrency(item.totalAmount)}
                                    </div>
                                  </div>

                                  <div style={{ width: "100%", height: "4px", background: "#f1f5f9", borderRadius: "2px", overflow: "hidden" }}>
                                    <div
                                      style={{
                                        width: `${Math.min(100, Math.max(0, item.percentPaid))}%`,
                                        height: "100%",
                                        background: "#10b981",
                                        borderRadius: "2px",
                                      }}
                                    />
                                  </div>

                                  {item.isFullyPaid ? (
                                    <div style={{ display: "flex", flexDirection: "column", gap: "2px", marginTop: "1px", fontSize: "10px", color: "#475569" }}>
                                      {item.receivedTranches.map((t, tIdx) => (
                                        <div key={tIdx} style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                          <span style={{ color: "#166534", fontWeight: "600" }}>
                                            ✓ Payment {tIdx + 1}: {formatCurrency(parseFloat(stripCurrency(t.slot?.amount)) || 0)}
                                          </span>
                                          <span style={{ color: "#64748b" }}>
                                            {t.slot?.sentDate ? `Sent: ${t.slot.sentDate}` : ""}
                                            {t.slot?.daysToPay ? ` · Paid: ${t.slot.daysToPay}d` : ""}
                                          </span>
                                        </div>
                                      ))}
                                    </div>
                                  ) : (
                                    <div style={{ display: "flex", flexDirection: "column", gap: "2px", marginTop: "1px", fontSize: "10px", color: "#475569" }}>
                                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                        <span style={{ color: "#166534", fontWeight: "600" }}>
                                          ✓ {formatCurrency(item.receivedAmount)} received
                                        </span>
                                        <span style={{ color: "#64748b" }}>
                                          {item.receivedTranches[0]?.slot?.sentDate ? `Sent: ${toSheetDateFormat(item.receivedTranches[0].slot.sentDate)}` : ""}
                                          {item.receivedTranches[0]?.slot?.daysToPay ? ` · Paid: ${item.receivedTranches[0].slot.daysToPay}d` : ""}
                                        </span>
                                      </div>
                                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                        <span style={{ color: "#b45309", fontWeight: "600" }}>
                                          ⏳ {formatCurrency(item.balanceAmount)} balance
                                        </span>
                                        <span style={{ color: "#64748b" }}>
                                          {item.balanceTranche?.slot?.sentDate && calculatePaymentDate(item.balanceTranche.slot.sentDate, item.balanceTranche.slot.daysToPay || 30) ? (
                                            `Due: ${calculatePaymentDate(item.balanceTranche.slot.sentDate, item.balanceTranche.slot.daysToPay || 30)} (${item.balanceTranche.slot.daysToPay || 30}d)`
                                          ) : (
                                            item.balanceTranche ? `${item.balanceTranche.slot?.daysToPay || 30} days` : "Fully paid"
                                          )}
                                        </span>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            }

                            const slot = item.slot;
                            const hasData = Boolean((slot.ref && String(slot.ref).trim() !== "") || (slot.amount && String(slot.amount).trim() !== ""));
                            const isPlaceholder = isPlaceholderInvoice(slot.ref, slot.status);
                            const pillStyle = getStatusPill(slot.status);
                            const isPaid = String(slot.status || "").trim().toLowerCase() === "paid";

                            return (
                              <div
                                key={item.id}
                                onClick={() => {
                                  setInvoicesEditSlot({
                                    rowNum: item.rowNum,
                                    slotNum: item.slotNum,
                                    slot,
                                    jobClient: item.row.client || parentRow.client || job.client,
                                    jobName: item.row.jobName || parentRow.jobName || job.jobName,
                                    slotLabel: slot.ref ? `#${slot.ref}` : (isPlaceholder ? "Placeholder" : (isAdmin ? `Slot ${item.slotNum}` : `Invoice ${item.slotNum}`)),
                                    tabName,
                                    job
                                  });
                                }}
                                style={{
                                  padding: "9px 12px",
                                  borderRadius: "7px",
                                  border: "1px solid #e2e8f0",
                                  background: "#ffffff",
                                  cursor: "pointer",
                                  transition: "all 0.15s ease",
                                  boxSizing: "border-box",
                                  maxWidth: "100%",
                                  overflow: "hidden",
                                  flexShrink: 0,
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: "5px",
                                  boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                                }}
                                title={
                                  hasAccountingIntegration && !isPlaceholder && slot.ref && String(slot.ref).trim() !== ""
                                    ? "Synced from accounting software. Click to view or edit days to pay."
                                    : "Click to edit invoice"
                                }
                                onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#60a5fa"; e.currentTarget.style.background = "#eff6ff"; }}
                                onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#e2e8f0"; e.currentTarget.style.background = "#ffffff"; }}
                              >
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                  <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                    {isPlaceholder ? (
                                      <PlaceholderPill isAuto={isAutoPlaceholder(slot.ref)} size="sm" />
                                    ) : slot.ref ? (
                                      <span style={{ fontSize: "13px", fontWeight: "700", color: "#0047AB" }}>
                                        #{slot.ref}
                                      </span>
                                    ) : (
                                      <span style={{ fontSize: "12px", fontWeight: "600", color: "#475569" }}>
                                        Invoice
                                      </span>
                                    )}

                                    {hasData && slot.status && (
                                      <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "8px", fontWeight: "600", ...pillStyle }}>
                                        {slot.status}
                                      </span>
                                    )}

                                    {hasAccountingIntegration && !isPlaceholder && slot.ref && String(slot.ref).trim() !== "" && (
                                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                                        <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                        <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                      </svg>
                                    )}

                                    {!isPlaceholder && slot.ref && String(slot.ref).trim() !== "" && (
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setViewingInvoiceDetails({
                                            invoiceNo: slot.ref,
                                            fallbackSummary: {
                                              client: item.row.client || parentRow.client || job.client,
                                              jobName: item.row.jobName || parentRow.jobName || job.jobName,
                                              amount: parseFloat(stripCurrency(slot.amount)) || 0,
                                              sentDate: slot.sentDate || "",
                                              dueDate: calculatePaymentDate(slot.sentDate, slot.daysToPay || 30) || "",
                                              status: slot.status || "",
                                              rechargedAmountGbp: parseFloat(stripCurrency(slot.ofWhichRechgd)) || 0,
                                            },
                                          });
                                        }}
                                        style={{
                                          padding: "2px 7px",
                                          borderRadius: "5px",
                                          border: "1px solid #cbd5e1",
                                          background: "#ffffff",
                                          color: "#475569",
                                          fontSize: "10.5px",
                                          fontWeight: "600",
                                          cursor: "pointer",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        View details
                                      </button>
                                    )}

                                    <NoteIndicatorButton
                                      size="sm"
                                      note={slot.note || ""}
                                      onClick={() => openSlotNoteModal({ item, type: "invoice" })}
                                      title={slot.note ? `Invoice note: ${slot.note}` : "Add note to invoice"}
                                    />

                                    {isRetainer && item.row && (
                                      <span style={{ fontSize: "10px", color: "#64748b" }}>
                                        ({getRetainerRowMonthLabel(item.row, 0, job)})
                                      </span>
                                    )}
                                  </div>

                                  {hasData ? (
                                    <div style={{ textAlign: "right" }}>
                                      <span style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>
                                        {formatCurrency(slot.amount)}
                                      </span>
                                      {isConfirmed && (parseFloat(stripCurrency(slot.ofWhichRechgd)) || 0) > 0 && (
                                        <div style={{ fontSize: "10px", color: "#0369a1", fontWeight: "600" }}>
                                          incl. {formatCurrency(slot.ofWhichRechgd)} recharged
                                        </div>
                                      )}
                                    </div>
                                  ) : (
                                    <span style={{ fontSize: "11px", color: "#94a3b8" }}>
                                      Click to add
                                    </span>
                                  )}
                                </div>

                                {/* Progress bar (100% green if Paid) */}
                                {isPaid && (
                                  <div style={{ width: "100%", height: "4px", background: "#f1f5f9", borderRadius: "2px", overflow: "hidden" }}>
                                    <div style={{ width: "100%", height: "100%", background: "#10b981", borderRadius: "2px" }} />
                                  </div>
                                )}

                                {hasData && (
                                  isPaid ? (
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "10px", color: "#475569" }}>
                                      <span style={{ color: "#166534", fontWeight: 600 }}>
                                        ✓ {formatCurrency(slot.amount)} paid
                                      </span>
                                      <span style={{ color: "#64748b" }}>
                                        {slot.sentDate ? `Sent: ${toSheetDateFormat(slot.sentDate)}` : ""}
                                        {slot.daysToPay ? ` · Paid: ${slot.daysToPay}d` : ""}
                                      </span>
                                    </div>
                                  ) : (
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "10px", color: "#475569" }}>
                                      <span style={{ color: "#b45309", fontWeight: 600 }}>
                                        {calculatePaymentDate(slot.sentDate, slot.daysToPay || 30) ? (
                                          `Due: ${calculatePaymentDate(slot.sentDate, slot.daysToPay || 30)}`
                                        ) : (
                                          `Expected in ${slot.daysToPay || 30}d`
                                        )}
                                      </span>
                                      <span style={{ color: "#64748b" }}>
                                        {slot.sentDate ? `Sent: ${toSheetDateFormat(slot.sentDate)} (${slot.daysToPay || 30}d)` : `Terms: ${slot.daysToPay || 30}d`}
                                      </span>
                                    </div>
                                  )
                                )}
                              </div>
                            );
                          })
                        )}
                        <button
                          type="button"
                          onClick={handleAddNewInvoicePlaceholder}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            gap: "6px",
                            padding: "8px 12px",
                            borderRadius: "6px",
                            border: "1px dashed #cbd5e1",
                            background: "#f8fafc",
                            color: "#475569",
                            fontSize: "12px",
                            fontWeight: "600",
                            cursor: "pointer",
                            transition: "all 0.15s ease",
                            marginTop: "2px"
                          }}
                          onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#94a3b8"; e.currentTarget.style.background = "#f1f5f9"; e.currentTarget.style.color = "#0f172a"; }}
                          onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#cbd5e1"; e.currentTarget.style.background = "#f8fafc"; e.currentTarget.style.color = "#475569"; }}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                            <line x1="12" y1="5" x2="12" y2="19" />
                            <line x1="5" y1="12" x2="19" y2="12" />
                          </svg>
                          Add new
                        </button>
                      </div>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: "10px", maxHeight: "440px", overflowY: "auto", paddingRight: "4px" }}>
                        {activeDraftInvoices.length === 0 && leftToInvoiceAmount <= 0.01 && (
                          <div style={{ fontSize: "12px", color: "#94a3b8", fontStyle: "italic", padding: "8px 0" }}>
                            No invoices added yet.
                          </div>
                        )}

                        {activeDraftInvoices.map((inv, invIdx) => {
                          if (inv.isReal) {
                            return (
                              <div
                                key={inv.id}
                                onClick={() => {
                                  const parentRow = job.rows?.[0] || job;
                                  const targetRow = (job.rows || []).find((r) => r.rowNum === inv.rowNum) || parentRow;
                                  const targetSlot = (targetRow.invoiceSlots || []).find((s) => s.slotNum === inv.slotNum) || {
                                    ref: inv.ref,
                                    amount: inv.amount,
                                    sentDate: inv.sentDate,
                                    daysToPay: inv.daysToPay,
                                    status: inv.status
                                  };
                                  setInvoicesEditSlot({
                                    rowNum: inv.rowNum,
                                    slotNum: inv.slotNum,
                                    slot: targetSlot,
                                    jobClient: targetRow.client || parentRow.client || job.client,
                                    jobName: targetRow.jobName || parentRow.jobName || job.jobName,
                                    slotLabel: `#${inv.ref}`,
                                    tabName,
                                    job
                                  });
                                }}
                                style={{
                                  padding: "10px 12px",
                                  borderRadius: "7px",
                                  border: "1px solid #e2e8f0",
                                  background: "#f8fafc",
                                  cursor: "pointer",
                                  transition: "all 0.15s ease",
                                  boxSizing: "border-box",
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: "5px"
                                }}
                                title="Synced from accounting software. Click to view or adjust payment terms."
                                onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#60a5fa"; e.currentTarget.style.background = "#eff6ff"; }}
                                onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#e2e8f0"; e.currentTarget.style.background = "#f8fafc"; }}
                              >
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                  <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                    <span style={{ fontSize: "13px", fontWeight: "700", color: "#0047AB" }}>
                                      #{inv.ref}
                                    </span>
                                    {inv.status && (
                                      <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "8px", fontWeight: "600", ...getStatusPill(inv.status) }}>
                                        {inv.status}
                                      </span>
                                    )}
                                    {hasAccountingIntegration && (
                                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} title="Synced from accounting">
                                        <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                        <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                      </svg>
                                    )}
                                    {inv.ref && String(inv.ref).trim() !== "" && (
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          const parentRow = job.rows?.[0] || job;
                                          const targetRow = (job.rows || []).find((r) => r.rowNum === inv.rowNum) || parentRow;
                                          setViewingInvoiceDetails({
                                            invoiceNo: inv.ref,
                                            fallbackSummary: {
                                              client: targetRow.client || parentRow.client || job.client,
                                              jobName: targetRow.jobName || parentRow.jobName || job.jobName,
                                              amount: parseFloat(stripCurrency(inv.amount)) || 0,
                                              sentDate: inv.sentDate || "",
                                              dueDate: calculatePaymentDate(inv.sentDate, inv.daysToPay || 30) || "",
                                              status: inv.status || "",
                                              rechargedAmountGbp: parseFloat(stripCurrency(inv.ofWhichRechgd)) || 0,
                                            },
                                          });
                                        }}
                                        style={{
                                          padding: "2px 7px",
                                          borderRadius: "5px",
                                          border: "1px solid #cbd5e1",
                                          background: "#ffffff",
                                          color: "#475569",
                                          fontSize: "10.5px",
                                          fontWeight: "600",
                                          cursor: "pointer",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        View details
                                      </button>
                                    )}
                                  </div>
                                  <div style={{ textAlign: "right" }}>
                                    <span style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>
                                      {formatCurrency(inv.amount)}
                                    </span>
                                    {!showRechargedControls && (parseFloat(stripCurrency(inv.ofWhichRechgd)) || 0) > 0 && (
                                      <div style={{ fontSize: "10px", color: "#0369a1", fontWeight: "600" }}>
                                        incl. {formatCurrency(inv.ofWhichRechgd)} recharged
                                      </div>
                                    )}
                                  </div>
                                </div>
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "11px", color: "#64748b" }}>
                                  <span>{inv.sentDate ? `Sent: ${toSheetDateFormat(inv.sentDate)}` : "No sent date"}</span>
                                  <span>
                                    {calculatePaymentDate(inv.sentDate, inv.daysToPay || 30)
                                      ? `Due: ${calculatePaymentDate(inv.sentDate, inv.daysToPay || 30)} (${inv.daysToPay || 30}d)`
                                      : `Terms: ${inv.daysToPay || 30}d`}
                                  </span>
                                </div>
                                {showRechargedControls && (() => {
                                  const invRechVal = parseFloat(stripCurrency(inv.ofWhichRechgd)) || 0;
                                  return (
                                    <div
                                      onClick={(e) => e.stopPropagation()}
                                      style={{
                                        marginTop: "6px",
                                        paddingTop: "6px",
                                        borderTop: "1px dashed #cbd5e1",
                                        display: "flex",
                                        flexDirection: "column",
                                        gap: "6px",
                                        cursor: "default"
                                      }}
                                    >
                                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                                        <label style={{ fontSize: "10px", fontWeight: "600", color: "#64748b", margin: 0 }}>
                                          Of which recharged (excl. VAT)
                                        </label>
                                        <input
                                          type="number"
                                          step="0.01"
                                          value={inv.ofWhichRechgd ?? ""}
                                          onChange={(e) => handleUpdateDraftInvoice(inv.id, "ofWhichRechgd", e.target.value)}
                                          disabled={isReadOnly}
                                          placeholder="0.00"
                                          style={{
                                            width: "110px",
                                            padding: "4px 6px",
                                            borderRadius: "5px",
                                            border: "1px solid #cbd5e1",
                                            fontSize: "11px",
                                            textAlign: "right",
                                            background: isReadOnly ? "#f8fafc" : "#ffffff",
                                            color: isReadOnly ? "#64748b" : "#0f172a",
                                            boxSizing: "border-box"
                                          }}
                                        />
                                      </div>
                                      {invRechVal > 0 && (
                                        <InvoiceCostMonthControl
                                          costMonth={inv.costMonth || ""}
                                          onChange={(cm) => handleUpdateDraftInvoice(inv.id, "costMonth", cm)}
                                          rechargedAmount={invRechVal}
                                          sentDate={inv.sentDate}
                                          startDate={startDateVal}
                                          endDate={endDateVal}
                                          disabled={isReadOnly}
                                          compact
                                        />
                                      )}
                                    </div>
                                  );
                                })()}
                              </div>
                            );
                          }

                          const expectedDue = calculatePaymentDate(inv.sentDate, inv.daysToPay || 30);
                          return (
                            <div
                              key={inv.id}
                              style={{
                                padding: "12px",
                                borderRadius: "8px",
                                border: "1px solid #cbd5e1",
                                background: "#ffffff",
                                boxSizing: "border-box",
                                display: "flex",
                                flexDirection: "column",
                                gap: "8px",
                                boxShadow: "0 1px 2px rgba(0,0,0,0.03)"
                              }}
                            >
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                  <span style={{ fontSize: "10px", padding: "2px 7px", borderRadius: "6px", fontWeight: "700", background: "#f1f5f9", color: "#475569", textTransform: "uppercase", letterSpacing: "0.03em" }}>
                                    Manual invoice {invIdx + 1}
                                  </span>
                                  {inv.ref && (
                                    <span style={{ fontSize: "11px", fontWeight: "600", color: "#0047AB" }}>
                                      #{inv.ref}
                                    </span>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  onClick={() => handleRemoveDraftInvoice(inv.id)}
                                  disabled={isJobLocked}
                                  style={{
                                    background: "none",
                                    border: "none",
                                    color: "#dc2626",
                                    fontSize: "11px",
                                    fontWeight: "600",
                                    cursor: isJobLocked ? "not-allowed" : "pointer",
                                    padding: "2px 6px",
                                    borderRadius: "4px",
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: "4px"
                                  }}
                                  onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = "#fee2e2"; }}
                                  onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = "transparent"; }}
                                  title="Remove this invoice"
                                >
                                  ✕ Remove
                                </button>
                              </div>

                              {/* Amount & Invoice Number */}
                              <div className="job-detail-inline-grid-2" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
                                <div>
                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "3px" }}>
                                    <label style={{ fontSize: "10px", fontWeight: "600", color: "#64748b", margin: 0 }}>
                                      Amount (£)
                                    </label>
                                    {activeBillableNum > 0 && !inv.amount && leftToInvoiceAmount > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => handleUpdateDraftInvoice(inv.id, "amount", String(leftToInvoiceAmount))}
                                        style={{
                                          background: "none",
                                          border: "none",
                                          color: "#16a34a",
                                          fontSize: "10px",
                                          fontWeight: "500",
                                          cursor: "pointer",
                                          padding: 0,
                                          textDecoration: "underline"
                                        }}
                                        title="Fill remaining uninvoiced balance"
                                      >
                                        Fill remaining (£{leftToInvoiceAmount.toLocaleString()})
                                      </button>
                                    )}
                                  </div>
                                  <input
                                    type="number"
                                    step="0.01"
                                    style={{ width: "100%", padding: "6px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", color: "#0f172a", boxSizing: "border-box", outline: "none" }}
                                    value={inv.amount}
                                    onChange={(e) => handleUpdateDraftInvoice(inv.id, "amount", e.target.value)}
                                    placeholder="0.00"
                                    disabled={isJobLocked}
                                  />
                                </div>
                                <div>
                                  <label style={{ fontSize: "10px", fontWeight: "600", color: "#64748b", marginBottom: "3px", display: "block" }}>
                                    Invoice number
                                  </label>
                                  <input
                                    type="text"
                                    style={{ width: "100%", padding: "6px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", color: "#0f172a", boxSizing: "border-box", outline: "none" }}
                                    value={inv.ref || ""}
                                    onChange={(e) => handleUpdateDraftInvoice(inv.id, "ref", e.target.value)}
                                    placeholder="Leave blank for manual"
                                    disabled={isJobLocked}
                                  />
                                </div>
                              </div>

                              {/* Sent date, Days to pay, Status */}
                              <div className="job-detail-inline-grid-3" style={{ display: "grid", gridTemplateColumns: "1.2fr 0.9fr 1.1fr", gap: "8px" }}>
                                <div>
                                  <label style={{ fontSize: "10px", fontWeight: "600", color: "#64748b", marginBottom: "3px", display: "block" }}>
                                    Sent date
                                  </label>
                                  <JobDateInput
                                    value={inv.sentDate}
                                    onChange={(val) => handleUpdateDraftInvoice(inv.id, "sentDate", val)}
                                    disabled={isJobLocked}
                                    readOnly={isJobLocked}
                                  />
                                </div>
                                <div>
                                  <label style={{ fontSize: "10px", fontWeight: "600", color: "#64748b", marginBottom: "3px", display: "block" }}>
                                    Days to pay
                                  </label>
                                  <input
                                    type="number"
                                    style={{ width: "100%", padding: "6px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", color: "#0f172a", boxSizing: "border-box", outline: "none" }}
                                    value={inv.daysToPay || ""}
                                    onChange={(e) => handleUpdateDraftInvoice(inv.id, "daysToPay", parseInt(e.target.value, 10) || 0)}
                                    placeholder="30"
                                    disabled={isJobLocked}
                                  />
                                </div>
                                <div>
                                  <label style={{ fontSize: "10px", fontWeight: "600", color: "#64748b", marginBottom: "3px", display: "block" }}>
                                    Status
                                  </label>
                                  <select
                                    style={{ width: "100%", padding: "6px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", color: "#0f172a", boxSizing: "border-box", outline: "none", background: "#ffffff" }}
                                    value={canonicalizeInvoiceStatus(inv.status) || ""}
                                    onChange={(e) => handleUpdateDraftInvoice(inv.id, "status", e.target.value)}
                                    disabled={isJobLocked}
                                  >
                                    <option value="">Select...</option>
                                    {INVOICE_STATUS_OPTIONS.map((st) => (
                                      <option key={st} value={st}>{st}</option>
                                    ))}
                                  </select>
                                </div>
                              </div>

                              {expectedDue && (
                                <div style={{ fontSize: "10px", color: "#64748b" }}>
                                  Expected payment: <strong style={{ color: "#0f172a" }}>{expectedDue}</strong>
                                </div>
                              )}

                              {showRechargedControls && (() => {
                                const invRechVal = parseFloat(stripCurrency(inv.ofWhichRechgd)) || 0;
                                return (
                                  <div style={{ marginTop: "4px", paddingTop: "8px", borderTop: "1px dashed #e2e8f0", display: "flex", flexDirection: "column", gap: "6px" }}>
                                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                                      <label style={{ fontSize: "10px", fontWeight: "600", color: "#64748b", margin: 0 }}>
                                        Of which recharged (excl. VAT)
                                      </label>
                                      <input
                                        type="number"
                                        step="0.01"
                                        value={inv.ofWhichRechgd ?? ""}
                                        onChange={(e) => handleUpdateDraftInvoice(inv.id, "ofWhichRechgd", e.target.value)}
                                        disabled={isReadOnly}
                                        placeholder="0.00"
                                        style={{
                                          width: "120px",
                                          padding: "5px 7px",
                                          borderRadius: "5px",
                                          border: "1px solid #cbd5e1",
                                          fontSize: "12px",
                                          textAlign: "right",
                                          background: isReadOnly ? "#f8fafc" : "#ffffff",
                                          color: isReadOnly ? "#64748b" : "#0f172a",
                                          boxSizing: "border-box"
                                        }}
                                      />
                                    </div>
                                    {invRechVal > 0 && (
                                      <InvoiceCostMonthControl
                                        costMonth={inv.costMonth || ""}
                                        onChange={(cm) => handleUpdateDraftInvoice(inv.id, "costMonth", cm)}
                                        rechargedAmount={invRechVal}
                                        sentDate={inv.sentDate}
                                        startDate={startDateVal}
                                        endDate={endDateVal}
                                        disabled={isReadOnly}
                                        compact
                                      />
                                    )}
                                  </div>
                                );
                              })()}
                            </div>
                          );
                        })}

                        {/* Automatic placeholder preview card (only if remaining uninvoiced) */}
                        {leftToInvoiceAmount > 0.01 && activeBillableNum > 0 && (
                          <div
                            style={{
                              padding: "10px 12px",
                              borderRadius: "7px",
                              border: "1px dashed #fde68a",
                              background: "#fffbeb",
                              boxSizing: "border-box",
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: "10px"
                            }}
                          >
                            <div>
                              <div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "2px", flexWrap: "wrap" }}>
                                <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "8px", fontWeight: "600", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                                  Automatic placeholder
                                </span>
                                <span style={{ fontSize: "12px", fontWeight: "700", color: "#92400e" }}>
                                  {formatCurrency(leftToInvoiceAmount)}
                                </span>
                                {autoPlaceholderRechgd > 0 && (
                                  <span style={{ fontSize: "10px", color: "#0369a1", fontWeight: "600" }}>
                                    (incl. {formatCurrency(autoPlaceholderRechgd)} recharged)
                                  </span>
                                )}
                              </div>
                              <div style={{ fontSize: "10px", color: "#78350f" }}>
                                Created on save to match remaining billable amount
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => handleAddDraftInvoice({
                                amount: leftToInvoiceAmount,
                                ...(autoPlaceholderRechgd > 0 ? { ofWhichRechgd: autoPlaceholderRechgd } : {})
                              })}
                              disabled={isJobLocked}
                              style={{
                                padding: "5px 9px",
                                borderRadius: "5px",
                                border: "1px solid #d97706",
                                background: "#ffffff",
                                color: "#b45309",
                                fontSize: "11px",
                                fontWeight: "600",
                                cursor: isJobLocked ? "not-allowed" : "pointer",
                                whiteSpace: "nowrap",
                                transition: "all 0.15s ease"
                              }}
                              onMouseEnter={(e) => { e.currentTarget.style.background = "#fef3c7"; }}
                              onMouseLeave={(e) => { e.currentTarget.style.background = "#ffffff"; }}
                              title="Convert this remaining amount to an editable manual invoice"
                            >
                              + Convert to manual
                            </button>
                          </div>
                        )}

                        <button
                          type="button"
                          onClick={() => handleAddDraftInvoice()}
                          disabled={isJobLocked}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            gap: "6px",
                            padding: "8px 12px",
                            borderRadius: "6px",
                            border: "1px dashed #cbd5e1",
                            background: "#f8fafc",
                            color: "#475569",
                            fontSize: "12px",
                            fontWeight: "600",
                            cursor: isJobLocked ? "not-allowed" : "pointer",
                            transition: "all 0.15s ease",
                            marginTop: "2px"
                          }}
                          onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#94a3b8"; e.currentTarget.style.background = "#f1f5f9"; e.currentTarget.style.color = "#0f172a"; }}
                          onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#cbd5e1"; e.currentTarget.style.background = "#f8fafc"; e.currentTarget.style.color = "#475569"; }}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                            <line x1="12" y1="5" x2="12" y2="19" />
                            <line x1="5" y1="12" x2="19" y2="12" />
                          </svg>
                          Add new invoice
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Card 3: Direct Costs */}
                  <div
                    style={{
                      background: "#ffffff",
                      borderRadius: "8px",
                      border: "1px solid #e2e8f0",
                      padding: "16px",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.02)",
                      display: "flex",
                      flexDirection: "column",
                      boxSizing: "border-box",
                      maxWidth: "100%",
                      minWidth: 0,
                      overflow: "hidden"
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px", borderBottom: "1px solid #f1f5f9", paddingBottom: "6px", gap: "8px", flexWrap: "wrap" }}>
                      <div style={{ fontSize: "12px", fontWeight: "700", color: "#0f172a", textTransform: "uppercase", letterSpacing: "0.03em" }}>
                        Direct Costs ({expenseItems.length})
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        {isConfirmed && metrics.directCosts > 0 && (
                          metrics.costsLeftToReceive > 0 ? (
                            <span style={{ fontSize: "10px", padding: "2px 8px", borderRadius: "10px", fontWeight: "600", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                              Left to rec: {formatCurrency(metrics.costsLeftToReceive)}
                            </span>
                          ) : (
                            <span style={{ fontSize: "10px", padding: "2px 8px", borderRadius: "10px", fontWeight: "600", background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" }}>
                              ✓ Received
                            </span>
                          )
                        )}
                        {isConfirmed && hasAccountingIntegration && !isReadOnly && (
                          <button
                            type="button"
                            onClick={() => setAssignModalType("directCost")}
                            style={{
                              padding: "3px 9px",
                              borderRadius: "5px",
                              border: "1px solid #bfdbfe",
                              background: "#eff6ff",
                              color: "#1d4ed8",
                              fontSize: "11px",
                              fontWeight: "600",
                              cursor: "pointer",
                            }}
                          >
                            Assign direct cost
                          </button>
                        )}
                      </div>
                    </div>

                    <div style={{ display: "flex", flexDirection: "column", gap: "8px", maxHeight: "380px", overflowY: "auto", paddingRight: "4px" }}>
                      {expenseItems.length === 0 ? (
                        <div style={{ fontSize: "12px", color: "#94a3b8", fontStyle: "italic", padding: "8px 0" }}>
                          No direct costs found.
                        </div>
                      ) : (
                        expenseItems.map((item) => {
                          if (item.isComposite) {
                            return (
                              <div
                                key={item.id}
                                onClick={() => {
                                  const targetSlotItem = item.balanceTranche || item.receivedTranches[0] || item;
                                  setDirectCostsEditSlot({
                                    rowNum: targetSlotItem.rowNum,
                                    slotNum: targetSlotItem.slotNum,
                                    slot: targetSlotItem.slot,
                                    jobName: targetSlotItem.row?.jobName || parentRow.jobName || job.jobName,
                                    jobClient: targetSlotItem.row?.client || parentRow.client || job.client,
                                    slotLabel: item.label,
                                    tabName,
                                    jobUuid: parentRow.jobUuid || job.jobUuid || null,
                                    expenseUuid: targetSlotItem.slot?.expenseUuid || null,
                                    job,
                                  });
                                }}
                                style={{
                                  padding: "9px 12px",
                                  borderRadius: "7px",
                                  border: "1px solid #bfdbfe",
                                  background: "#ffffff",
                                  cursor: "pointer",
                                  transition: "all 0.15s ease",
                                  boxSizing: "border-box",
                                  maxWidth: "100%",
                                  overflow: "hidden",
                                  flexShrink: 0,
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: "5px"
                                }}
                                title="Part-paid expense. Click to view or edit balance payment terms."
                                onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#60a5fa"; e.currentTarget.style.background = "#eff6ff"; }}
                                onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#bfdbfe"; e.currentTarget.style.background = "#ffffff"; }}
                              >
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                    <span style={{ fontSize: "13px", fontWeight: "700", color: "#0047AB" }}>
                                      {item.slot.description || item.slot.transactionId || "Expense"}
                                    </span>
                                    <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "8px", fontWeight: "600", background: item.isFullyPaid ? "#dcfce7" : "#eff6ff", color: item.isFullyPaid ? "#166534" : "#1d4ed8", border: item.isFullyPaid ? "1px solid #bbf7d0" : "1px solid #bfdbfe" }}>
                                      {item.isFullyPaid ? `Paid in full (${item.receivedTranches.length} payments)` : `Part-paid (${item.percentPaid.toFixed(1)}%)`}
                                    </span>
                                  </div>
                                  <div style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>
                                    {formatCurrency(item.totalAmount)}
                                  </div>
                                </div>

                                <div style={{ width: "100%", height: "4px", background: "#f1f5f9", borderRadius: "2px", overflow: "hidden" }}>
                                  <div
                                    style={{
                                      width: `${Math.min(100, Math.max(0, item.percentPaid))}%`,
                                      height: "100%",
                                      background: "#10b981",
                                      borderRadius: "2px",
                                    }}
                                  />
                                </div>

                                {item.isFullyPaid ? (
                                  <div style={{ display: "flex", flexDirection: "column", gap: "2px", marginTop: "1px", fontSize: "10px", color: "#475569" }}>
                                    {item.receivedTranches.map((t, tIdx) => (
                                      <div key={tIdx} style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                        <span style={{ color: "#166534", fontWeight: "600" }}>
                                          ✓ Payment {tIdx + 1}: {formatCurrency(parseFloat(stripCurrency(t.slot?.amount)) || 0)}
                                        </span>
                                        <span style={{ color: "#64748b" }}>
                                          {t.slot?.date ? `Date: ${toSheetDateFormat(t.slot.date)}` : ""}
                                          {t.slot?.daysToPay ? ` · Paid: ${t.slot.daysToPay}d` : ""}
                                        </span>
                                      </div>
                                    ))}
                                  </div>
                                ) : (
                                  <div style={{ display: "flex", flexDirection: "column", gap: "2px", marginTop: "1px", fontSize: "10px", color: "#475569" }}>
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                      <span style={{ color: "#166534", fontWeight: "600" }}>
                                        ✓ {formatCurrency(item.receivedAmount)} paid
                                      </span>
                                      <span style={{ color: "#64748b" }}>
                                        {item.receivedTranches[0]?.slot?.date ? `Date: ${toSheetDateFormat(item.receivedTranches[0].slot.date)}` : ""}
                                        {item.receivedTranches[0]?.slot?.daysToPay ? ` · Paid: ${item.receivedTranches[0].slot.daysToPay}d` : ""}
                                      </span>
                                    </div>
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                      <span style={{ color: "#b45309", fontWeight: "600" }}>
                                        ⏳ {formatCurrency(item.balanceAmount)} balance
                                      </span>
                                      <span style={{ color: "#64748b" }}>
                                        {item.balanceTranche?.slot?.date && calculatePaymentDate(item.balanceTranche.slot.date, item.balanceTranche.slot.daysToPay || 30) ? (
                                          `Due: ${calculatePaymentDate(item.balanceTranche.slot.date, item.balanceTranche.slot.daysToPay || 30)} (${item.balanceTranche.slot.daysToPay || 30}d)`
                                        ) : (
                                          item.balanceTranche ? `${item.balanceTranche.slot?.daysToPay || 30} days` : "Fully paid"
                                        )}
                                      </span>
                                    </div>
                                  </div>
                                )}
                              </div>
                            );
                          }

                          const slot = item.slot;
                          const hasData = Boolean((slot.description && String(slot.description).trim() !== "") || (slot.amount && String(slot.amount).trim() !== "") || (slot.transactionId && String(slot.transactionId).trim() !== ""));
                          const isPlaceholder = isPlaceholderExpense(slot);
                          const pillStyle = getStatusPill(slot.status);
                          const isPaid = String(slot.status || "").trim().toLowerCase() === "paid";

                          return (
                            <div
                              key={item.id}
                              onClick={() => {
                                setDirectCostsEditSlot({
                                  rowNum: item.rowNum,
                                  slotNum: item.slotNum,
                                  slot,
                                  jobName: item.row.jobName || parentRow.jobName || job.jobName,
                                  jobClient: item.row.client || parentRow.client || job.client,
                                  slotLabel: item.label,
                                  tabName,
                                  jobUuid: parentRow.jobUuid || job.jobUuid || null,
                                  expenseUuid: slot?.expenseUuid || null,
                                  job,
                                });
                              }}
                              style={{
                                padding: "9px 12px",
                                borderRadius: "7px",
                                border: "1px solid #e2e8f0",
                                background: "#ffffff",
                                cursor: "pointer",
                                transition: "all 0.15s ease",
                                boxSizing: "border-box",
                                maxWidth: "100%",
                                overflow: "hidden",
                                flexShrink: 0,
                                display: "flex",
                                flexDirection: "column",
                                gap: "5px",
                                boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                              }}
                              title={
                                hasAccountingIntegration && !isPlaceholder && slot.transactionId && String(slot.transactionId).trim() !== ""
                                  ? "Synced from accounting software. Click to view or edit days to pay."
                                  : "Click to edit direct cost"
                              }
                              onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#60a5fa"; e.currentTarget.style.background = "#eff6ff"; }}
                              onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#e2e8f0"; e.currentTarget.style.background = "#ffffff"; }}
                            >
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                  {isPlaceholder ? (
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                      {slot.description && !String(slot.description).trim().toUpperCase().startsWith("PLACE") && (
                                        <span style={{ fontSize: "13px", fontWeight: "700", color: "#0047AB" }}>
                                          {slot.description}
                                        </span>
                                      )}
                                      <PlaceholderPill isAuto={isAutoPlaceholder(slot.transactionId || slot.description)} size="sm" />
                                    </div>
                                  ) : (
                                    <span style={{ fontSize: "13px", fontWeight: "700", color: "#0047AB" }}>
                                      {slot.description || (slot.transactionId ? `#${slot.transactionId}` : "Expense")}
                                    </span>
                                  )}

                                  {hasData && slot.status && (
                                    <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "8px", fontWeight: "600", ...pillStyle }}>
                                      {slot.status}
                                    </span>
                                  )}

                                  {hasAccountingIntegration && !isPlaceholder && slot.transactionId && String(slot.transactionId).trim() !== "" && (
                                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                                      <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                    </svg>
                                  )}

                                  <NoteIndicatorButton
                                    size="sm"
                                    note={slot.note || ""}
                                    onClick={() => openSlotNoteModal({ item, type: "expense" })}
                                    title={slot.note ? `Cost note: ${slot.note}` : "Add note to direct cost slot"}
                                  />

                                  {isRetainer && item.row && (
                                    <span style={{ fontSize: "10px", color: "#64748b" }}>
                                      ({getRetainerRowMonthLabel(item.row, 0, job)})
                                    </span>
                                  )}
                                </div>

                                {hasData ? (
                                  <span style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>
                                    {formatCurrency(slot.amount)}
                                  </span>
                                ) : (
                                  <span style={{ fontSize: "11px", color: "#94a3b8" }}>
                                    Click to add
                                  </span>
                                )}
                              </div>

                              {/* Progress bar (100% green if Paid) */}
                              {isPaid && (
                                <div style={{ width: "100%", height: "4px", background: "#f1f5f9", borderRadius: "2px", overflow: "hidden" }}>
                                  <div style={{ width: "100%", height: "100%", background: "#10b981", borderRadius: "2px" }} />
                                </div>
                              )}

                              {hasData && (
                                isPaid ? (
                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "10px", color: "#475569" }}>
                                    <span style={{ color: "#166534", fontWeight: 600 }}>
                                      ✓ {formatCurrency(slot.amount)} paid
                                    </span>
                                    <span style={{ color: "#64748b" }}>
                                      {slot.date ? `Date: ${toSheetDateFormat(slot.date)}` : ""}
                                      {slot.daysToPay ? ` · Paid: ${slot.daysToPay}d` : ""}
                                      {slot.vat ? ` · VAT: ${slot.vat}` : ""}
                                    </span>
                                  </div>
                                ) : (
                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "10px", color: "#475569" }}>
                                    <span style={{ color: "#b45309", fontWeight: 600 }}>
                                      {calculatePaymentDate(slot.date, slot.daysToPay || 30) ? (
                                        `Due: ${calculatePaymentDate(slot.date, slot.daysToPay || 30)}`
                                      ) : (
                                        `Expected in ${slot.daysToPay || 30}d`
                                      )}
                                    </span>
                                    <span style={{ color: "#64748b" }}>
                                      {slot.date ? `Date: ${toSheetDateFormat(slot.date)} (${slot.daysToPay || 30}d)` : `Terms: ${slot.daysToPay || 30}d`}
                                      {slot.vat ? ` · VAT: ${slot.vat}` : ""}
                                    </span>
                                  </div>
                                )
                              )}
                            </div>
                          );
                        })
                      )}
                      <button
                        type="button"
                        onClick={handleAddNewExpensePlaceholder}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          gap: "6px",
                          padding: "8px 12px",
                          borderRadius: "6px",
                          border: "1px dashed #cbd5e1",
                          background: "#f8fafc",
                          color: "#475569",
                          fontSize: "12px",
                          fontWeight: "600",
                          cursor: "pointer",
                          transition: "all 0.15s ease",
                          marginTop: "2px"
                        }}
                        onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#94a3b8"; e.currentTarget.style.background = "#f1f5f9"; e.currentTarget.style.color = "#0f172a"; }}
                        onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#cbd5e1"; e.currentTarget.style.background = "#f8fafc"; e.currentTarget.style.color = "#475569"; }}
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                          <line x1="12" y1="5" x2="12" y2="19" />
                          <line x1="5" y1="12" x2="19" y2="12" />
                        </svg>
                        Add new
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Footer Bar */}
          <div
            className="job-detail-modal-footer"
            style={{
              padding: "14px 24px",
              borderTop: "1px solid #e2e8f0",
              background: "#f8fafc",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "10px",
              flexShrink: 0
            }}
          >
            <div>
              {recentlySaved ? (
                <span style={{ fontSize: "12px", color: "#16a34a", fontWeight: "700" }}>
                  ✓ Job details saved
                </span>
              ) : isDirty ? (
                <span style={{ fontSize: "12px", color: "#b45309", fontWeight: "600" }}>
                  ⚠ Unsaved changes to this job
                </span>
              ) : null}
            </div>

            <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
              {!isReadOnly && isDirty && (
                <button
                  type="button"
                  onClick={handleDiscardChanges}
                  disabled={saving}
                  style={{
                    padding: "6px 14px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#475569",
                    fontSize: "12px",
                    fontWeight: "600",
                    cursor: saving ? "not-allowed" : "pointer"
                  }}
                >
                  Discard changes
                </button>
              )}

              {!isReadOnly && (isDirty || saving || recentlySaved) && (
                <button
                  type="button"
                  onClick={handleSaveJob}
                  disabled={saving || !isDirty}
                  style={{
                    padding: "6px 16px",
                    borderRadius: "6px",
                    border: (!isDirty && recentlySaved) ? "1px solid #86efac" : "none",
                    background: (!isDirty && recentlySaved) ? "#dcfce7" : "#16a34a",
                    color: (!isDirty && recentlySaved) ? "#166534" : "#ffffff",
                    fontSize: "12px",
                    fontWeight: "600",
                    cursor: saving ? "wait" : (!isDirty ? "default" : "pointer"),
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    boxShadow: (!isDirty && recentlySaved) ? "none" : "0 1px 2px rgba(22, 163, 74, 0.2)",
                    transition: "all 0.15s ease"
                  }}
                >
                  {saving ? (
                    <><Spinner size={12} color="#ffffff" /> Saving…</>
                  ) : (!isDirty && recentlySaved) ? (
                    "✓ Saved"
                  ) : (
                    "Save job"
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={handleCloseModal}
                style={{
                  padding: "6px 16px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "12px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      </div>

      {assignModalType && job && (
        <AssignAccountingItemsModal
          isOpen={Boolean(assignModalType)}
          onClose={() => setAssignModalType(null)}
          itemType={assignModalType}
          surface="pma"
          isAdmin={isAdmin}
          clientName={resolvedClientInfo?.client?.clientName || target?.clientName || ""}
          clientId={resolvedClientInfo?.clientId || ""}
          targetJob={{
            client: clientVal || job.client || "",
            jobName: jobNameVal || job.jobName || "",
            projectCode: projectCodeVal || job.projectCode || "",
            ...((parentRow?.jobUuid || job?.jobUuid) ? { jobUuid: parentRow?.jobUuid || job?.jobUuid } : {}),
            isRetainer: isFixedRetainer,
            startDate: startDateVal || "",
            endDate: endDateVal || "",
            revenue: activeRevenueNum,
            rechargedExpenses: activeRechargedNum,
            directCosts: parseFloat(stripCurrency(directCostsVal)) || 0,
            isJobCosting: Boolean(job?.isJobCosting),
            rowNum: parentRow?.rowNum,
            currentRealInvoiced: metrics.realInvoiced,
            currentRealDirectCosts: metrics.realCostsReceived,
          }}
          onCompleted={() => {
            hasSavedChangesRef.current = true;
            if (resolvedClientInfo?.clientId && typeof onMarkPullPending === "function") {
              onMarkPullPending(resolvedClientInfo.clientId);
            }
            if (typeof onJobSaved === "function") onJobSaved({ rowNum: parentRow?.rowNum, subModalSaved: true });
            if (typeof onSaved === "function") onSaved({ rowNum: parentRow?.rowNum, subModalSaved: true });
            setReloadTrigger((t) => t + 1);
          }}
        />
      )}

      {viewingInvoiceDetails && (
        <InvoiceDetailsModal
          isOpen={Boolean(viewingInvoiceDetails)}
          target={viewingInvoiceDetails}
          invoicesClient={resolvedClientInfo.client || target.client}
          surface="pma"
          isAdmin={isAdmin}
          onClose={() => setViewingInvoiceDetails(null)}
        />
      )}

      {extLinkModalField && job && (
        <ExternalSheetLinkModal
          isOpen={Boolean(extLinkModalField)}
          onClose={() => setExtLinkModalField(null)}
          clientName={resolvedClientInfo.client?.clientName || target?.clientName || ""}
          clientId={resolvedClientInfo.clientId || ""}
          jobUuid={job?.jobUuid || parentRow?.jobUuid || null}
          tabName={tabName}
          rowNum={parentRow?.rowNum}
          jobLabel={`${parentRow?.client || job?.client || ""} — ${parentRow?.jobName || job?.jobName || ""}`}
          fieldType={extLinkModalField}
          isAdmin={Boolean(isAdmin)}
          currentLink={(job?.externalSheetLinks || parentRow?.externalSheetLinks)?.[extLinkModalField] || null}
          onSaved={(savedData) => {
            if (savedData && !savedData.unlinked && savedData.fieldType) {
              setDraftEdits((prev) => {
                const next = { ...prev };
                delete next[savedData.fieldType];
                return next;
              });
            }
            hasSavedChangesRef.current = true;
            setReloadTrigger((t) => t + 1);
            if (typeof onJobSaved === "function") onJobSaved({ rowNum: parentRow?.rowNum, subModalSaved: true });
            if (typeof onSaved === "function") onSaved({ rowNum: parentRow?.rowNum, subModalSaved: true });
          }}
        />
      )}

      {commissionsModalDeal && (
        <JobCommissionsModal
          key={resolvedClientInfo?.clientId || "none"}
          isOpen={Boolean(commissionsModalDeal)}
          onClose={() => setCommissionsModalDeal(null)}
          surface="pma"
          clientId={resolvedClientInfo?.clientId || ""}
          clientName={resolvedClientInfo?.client?.clientName || target?.clientName || ""}
          deal={commissionsModalDeal}
          commissionsData={commissionsData}
          currencySymbol="£"
          thousandsSeparator=","
          isReadOnly={Boolean(isReadOnly)}
          isSysAdmin={isSysAdmin}
          onSaved={async () => {
            await reloadCommissions({ silent: true });
            hasSavedChangesRef.current = true;
            setReloadTrigger((t) => t + 1);
            if (typeof onJobSaved === "function") onJobSaved({ rowNum: parentRow?.rowNum, commissionsSaved: true });
            if (typeof onSaved === "function") onSaved({ rowNum: parentRow?.rowNum, commissionsSaved: true });
          }}
        />
      )}

      {showConvertVarModal && job && resolvedClientInfo?.clientId && (() => {
        const slotDataForVar = extractJobRawSlotsForEligibility(job);
        const varConvertEligibility = evaluateVariableRetainerConversionEligibility({
          isVariableRetainer: false,
          isVariableRetainerSeries: false,
          isPipeline: !isConfirmed,
          isReadOnly,
          isCrmDeal: isJobFromCrm,
          copiedToConf: Boolean(
            job?.copiedToConf ||
            parentRow?.copiedToConf ||
            String(parentRow?.copiedToConfirmed || "").trim().toLowerCase() === "yes"
          ),
          hasExternalSheetLinks: Boolean(
            job?.externalSheetLinks?.revenue?.spreadsheetId ||
            job?.externalSheetLinks?.directCosts?.spreadsheetId ||
            parentRow?.externalSheetLinks?.revenue?.spreadsheetId ||
            parentRow?.externalSheetLinks?.directCosts?.spreadsheetId
          ),
          invoices: slotDataForVar.invoices,
          expenses: slotDataForVar.expenses,
          isAdmin,
        });
        return (
          <ConvertVariableRetainerModal
            job={job}
            tabName={tabName}
            draft={draftEdits}
            clientName={resolvedClientInfo?.client?.clientName || target?.clientName || ""}
            clientId={resolvedClientInfo?.clientId || ""}
            eligibility={varConvertEligibility}
            isAdmin={isAdmin}
            onClose={() => setShowConvertVarModal(false)}
            onConverted={() => {
              hasSavedChangesRef.current = true;
              setDraftEdits({});
              if (typeof onMarkPullPending === "function" && resolvedClientInfo?.clientId) {
                onMarkPullPending(resolvedClientInfo.clientId);
              }
              if (typeof onJobSaved === "function") onJobSaved({ rowNum: parentRow?.rowNum, convertedVariableRetainer: true });
              if (typeof onSaved === "function") onSaved({ rowNum: parentRow?.rowNum, convertedVariableRetainer: true });
              if (isConfirmed) {
                if (typeof onClose === "function") onClose(true);
              } else {
                setReloadTrigger((t) => t + 1);
              }
            }}
          />
        );
      })()}

      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isAdmin}
        saving={saving}
        onCancel={() => setFormulaOverridePrompt(null)}
        onConfirm={() => {
          setFormulaOverridePrompt(null);
          handleSaveJob(true);
        }}
      />

      <CrmOverrideUnlockModal
        isOpen={Boolean(showCrmUnlockModal && canUnlockCrm)}
        crmDisplayName={crmDisplayName || "CRM"}
        jobLabel={[clientVal || job?.client, jobNameVal || job?.jobName].filter(Boolean).join(" · ")}
        isConfirmed={isConfirmed}
        onCancel={() => setShowCrmUnlockModal(false)}
        onConfirm={(note) => {
          setShowCrmUnlockModal(false);
          setCrmOverrideUnlocked(true);
          setCrmOverrideNote(String(note || "").trim().slice(0, 300));
        }}
      />

      <style>{`
        .job-detail-cards-grid {
          display: grid;
          grid-template-columns: minmax(0, 1.2fr) minmax(0, 1.4fr) minmax(0, 1.4fr);
        }
        .job-detail-addl-info-grid {
          display: grid;
          grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
        }
        .job-detail-primary-grid > *,
        .job-detail-cards-grid > *,
        .job-detail-addl-info-grid > * {
          min-width: 0;
        }
        @media (max-width: 900px) {
          .job-detail-cards-grid {
            grid-template-columns: 1fr !important;
            gap: 14px !important;
          }
        }
        @media (max-width: 768px) {
          .job-detail-addl-info-grid {
            grid-template-columns: 1fr !important;
          }
        }
        @media (max-width: 640px) {
          .job-detail-modal-overlay {
            padding: 8px 6px !important;
          }
          .job-detail-modal-card {
            width: 100% !important;
            max-width: 100% !important;
            height: 100% !important;
            max-height: 100% !important;
            border-radius: 10px !important;
          }
          .job-detail-modal-header {
            padding: 12px 14px !important;
          }
          .job-detail-modal-body {
            padding: 12px 14px !important;
          }
          .job-detail-modal-footer {
            padding: 12px 14px !important;
          }
          .job-detail-skeleton-grid-8 {
            grid-template-columns: 1fr 1fr !important;
          }
          .job-detail-inline-grid-2,
          .job-detail-inline-grid-3 {
            grid-template-columns: 1fr !important;
          }
        }
      `}</style>
    </>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
