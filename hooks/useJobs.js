import { useState, useCallback, useEffect, useRef } from "react";
import { useAppGlobals } from "./useAppGlobals";

export function useJobs(initialClient = null) {
  const { getCachedClientData, setCachedClientData, getCacheEpoch, getInFlightPrefetch, safeFetchOnce, resolveClientCacheKey } = useAppGlobals();

  const [jobsClient, setJobsClient] = useState(initialClient);
  const latestJobsReqIdRef = useRef(0);
  const [jobsTab, setJobsTab] = useState("All");
  const [jobsSortBy, setJobsSortBy] = useState("startDateAsc");
  const getClientKey = (c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim());
  const [jobsData, setJobsData] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (cached?.data?.jobs) return cached.data.jobs;
    }
    return null;
  });
  const [jobsLoading, setJobsLoading] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      return !cached?.data?.jobs;
    }
    return false;
  });
  const [jobsLoadError, setJobsLoadError] = useState(null);
  const [jobsExpanded, setJobsExpanded] = useState(() => new Set());
  const [jobsEditSplit, setJobsEditSplit] = useState(null);
  const [hasAccountingIntegration, setHasAccountingIntegration] = useState(() => {
    if (initialClient?.hasAccountingIntegration !== undefined) return Boolean(initialClient.hasAccountingIntegration);
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (cached?.data?.hasAccountingIntegration !== undefined) return Boolean(cached.data.hasAccountingIntegration);
    }
    return false;
  });

  useEffect(() => {
    if (jobsClient?.hasAccountingIntegration !== undefined) {
      setHasAccountingIntegration(Boolean(jobsClient.hasAccountingIntegration));
    }
  }, [jobsClient]);

  const [productLines, setProductLines] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (cached?.data?.productLines) return cached.data.productLines;
    }
    return [];
  });
  const [leadSources, setLeadSources] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (cached?.data?.leadSources) return cached.data.leadSources;
    }
    return [];
  });
  const [existingClients, setExistingClients] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (cached?.data?.existingClients) return cached.data.existingClients;
    }
    return [];
  });
  const [crmTool, setCrmTool] = useState(() => {
    if (initialClient?.crmTool) return initialClient.crmTool;
    return "None";
  });
  const [crmDrives, setCrmDrives] = useState(() => {
    if (initialClient?.crmDrives) return initialClient.crmDrives;
    return "NA";
  });
  const [crmFieldLocks, setCrmFieldLocks] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (cached?.data?.crmFieldLocks) return cached.data.crmFieldLocks;
    }
    return null;
  });
  const [crmOverridesByCode, setCrmOverridesByCode] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (cached?.data?.crmOverridesByCode) return cached.data.crmOverridesByCode;
    }
    return {};
  });
  const [clientMode, setClientMode] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (cached?.data?.clientMode) return cached.data.clientMode;
    }
    return "sheet";
  });
  const [splitEnabled, setSplitEnabled] = useState(() => {
    if (initialClient?.splitEnabled !== undefined) return Boolean(initialClient.splitEnabled);
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (cached?.data?.splitEnabled !== undefined) return Boolean(cached.data.splitEnabled);
    }
    return false;
  });
  const [externalSheetLinkingEnabled, setExternalSheetLinkingEnabled] = useState(() => {
    if (initialClient?.externalSheetLinkingEnabled !== undefined) return Boolean(initialClient.externalSheetLinkingEnabled);
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (cached?.data?.externalSheetLinkingEnabled !== undefined) return Boolean(cached.data.externalSheetLinkingEnabled);
    }
    return false;
  });
  const [jobsLastUpdatedAt, setJobsLastUpdatedAt] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (cached?.data?.jobs) return cached.timestamp || Date.now();
    }
    return null;
  });
  const [noEndDateRetainerMonths, setNoEndDateRetainerMonths] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (typeof cached?.data?.noEndDateRetainerMonths === "number") return cached.data.noEndDateRetainerMonths;
    }
    return 18;
  });
  const [isJobCosting, setIsJobCosting] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (cached?.data?.isJobCosting !== undefined) return Boolean(cached.data.isJobCosting);
    }
    return false;
  });
  const [standardChargeOutRate, setStandardChargeOutRate] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (typeof cached?.data?.standardChargeOutRate === "number") return cached.data.standardChargeOutRate;
    }
    return 0;
  });
  const [contractorDayRate, setContractorDayRate] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (typeof cached?.data?.contractorDayRate === "number") return cached.data.contractorDayRate;
    }
    return 0;
  });
  const [commissionsEnabled, setCommissionsEnabled] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (cached?.data?.commissionsEnabled !== undefined) return Boolean(cached.data.commissionsEnabled);
    }
    return false;
  });
  const [fyStartDate, setFyStartDate] = useState(() => {
    const cid = getClientKey(initialClient);
    if (cid) {
      const cached = getCachedClientData(cid, "jobs_All");
      if (cached?.data?.fyStartDate) return String(cached.data.fyStartDate);
    }
    return String(initialClient?.fyStartDate || "");
  });

  useEffect(() => {
    if (jobsClient?.crmTool) setCrmTool(jobsClient.crmTool);
    if (jobsClient?.crmDrives) setCrmDrives(jobsClient.crmDrives);
    if (jobsClient?.splitEnabled !== undefined) setSplitEnabled(Boolean(jobsClient.splitEnabled));
  }, [jobsClient]);

  const loadJobsData = useCallback(async (client, tabName = "All", bypassCache = false, silent = false) => {
    const cid = resolveClientCacheKey ? resolveClientCacheKey(client) : String(client?.clientId || "").trim();
    if (!cid) return;
    const reqId = ++latestJobsReqIdRef.current;

    if (client.hasAccountingIntegration !== undefined) {
      setHasAccountingIntegration(Boolean(client.hasAccountingIntegration));
    }
    if (client.splitEnabled !== undefined) {
      setSplitEnabled(Boolean(client.splitEnabled));
    }

    const cacheKey = `jobs_${tabName}`;

    // 1. Check in-memory PMA Client Cache (0ms instant render)
    const cached = !bypassCache ? getCachedClientData(cid, cacheKey) : null;
    if (cached?.data?.jobs) {
      setJobsLoadError(null);
      setJobsData(cached.data.jobs);
      if (cached.data.productLines) setProductLines(cached.data.productLines);
      if (cached.data.leadSources) setLeadSources(cached.data.leadSources);
      if (cached.data.existingClients) setExistingClients(cached.data.existingClients);
      if (cached.data.crmTool) setCrmTool(cached.data.crmTool);
      if (cached.data.crmDrives) setCrmDrives(cached.data.crmDrives);
      if (cached.data.crmFieldLocks !== undefined) setCrmFieldLocks(cached.data.crmFieldLocks || null);
      if (cached.data.crmOverridesByCode !== undefined) setCrmOverridesByCode(cached.data.crmOverridesByCode || {});
      if (cached.data.clientMode) setClientMode(cached.data.clientMode);
      if (typeof cached.data.noEndDateRetainerMonths === "number") setNoEndDateRetainerMonths(cached.data.noEndDateRetainerMonths);
      setIsJobCosting(Boolean(cached.data.isJobCosting));
      setStandardChargeOutRate(Number(cached.data.standardChargeOutRate) || 0);
      setContractorDayRate(Number(cached.data.contractorDayRate) || 0);
      setCommissionsEnabled(Boolean(cached.data.commissionsEnabled));
      setFyStartDate(String(cached.data.fyStartDate || client?.fyStartDate || ""));
      if (cached.data.hasAccountingIntegration !== undefined) setHasAccountingIntegration(Boolean(cached.data.hasAccountingIntegration));
      else if (client.hasAccountingIntegration !== undefined) setHasAccountingIntegration(Boolean(client.hasAccountingIntegration));
      if (cached.data.splitEnabled !== undefined) setSplitEnabled(Boolean(cached.data.splitEnabled));
      else if (client.splitEnabled !== undefined) setSplitEnabled(Boolean(client.splitEnabled));
      if (cached.data.externalSheetLinkingEnabled !== undefined) setExternalSheetLinkingEnabled(Boolean(cached.data.externalSheetLinkingEnabled));
      else setExternalSheetLinkingEnabled(false);
      setJobsLastUpdatedAt(cached.timestamp || Date.now());
      setJobsLoading(false);
      // If cached data is fresh (< 120s), return immediately
      if (!cached.isStale) return;
    } else {
      if (!silent) setJobsLoading(true);
    }

    // 2. Await in-flight background prefetch if currently running
    if (!bypassCache && tabName === "All" && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`jobs_${cid}`);
      if (inFlight) {
        try {
          await inFlight;
          if (latestJobsReqIdRef.current !== reqId) return;
          const fresh = getCachedClientData(cid, cacheKey);
          if (fresh?.data?.jobs) {
            setJobsData(fresh.data.jobs);
            if (fresh.data.productLines) setProductLines(fresh.data.productLines);
            if (fresh.data.leadSources) setLeadSources(fresh.data.leadSources);
            if (fresh.data.existingClients) setExistingClients(fresh.data.existingClients);
            if (fresh.data.crmTool) setCrmTool(fresh.data.crmTool);
            if (fresh.data.crmDrives) setCrmDrives(fresh.data.crmDrives);
            if (fresh.data.crmFieldLocks !== undefined) setCrmFieldLocks(fresh.data.crmFieldLocks || null);
            if (fresh.data.crmOverridesByCode !== undefined) setCrmOverridesByCode(fresh.data.crmOverridesByCode || {});
            if (fresh.data.clientMode) setClientMode(fresh.data.clientMode);
            if (typeof fresh.data.noEndDateRetainerMonths === "number") setNoEndDateRetainerMonths(fresh.data.noEndDateRetainerMonths);
            setIsJobCosting(Boolean(fresh.data.isJobCosting));
            setStandardChargeOutRate(Number(fresh.data.standardChargeOutRate) || 0);
            setContractorDayRate(Number(fresh.data.contractorDayRate) || 0);
            setCommissionsEnabled(Boolean(fresh.data.commissionsEnabled));
            setFyStartDate(String(fresh.data.fyStartDate || client?.fyStartDate || ""));
            if (fresh.data.hasAccountingIntegration !== undefined) setHasAccountingIntegration(Boolean(fresh.data.hasAccountingIntegration));
            else if (client.hasAccountingIntegration !== undefined) setHasAccountingIntegration(Boolean(client.hasAccountingIntegration));
            if (fresh.data.splitEnabled !== undefined) setSplitEnabled(Boolean(fresh.data.splitEnabled));
            else if (client.splitEnabled !== undefined) setSplitEnabled(Boolean(client.splitEnabled));
            if (fresh.data.externalSheetLinkingEnabled !== undefined) setExternalSheetLinkingEnabled(Boolean(fresh.data.externalSheetLinkingEnabled));
            else setExternalSheetLinkingEnabled(false);
            setJobsLastUpdatedAt(fresh.timestamp || Date.now());
            setJobsLoading(false);
            return;
          }
        } catch {
          // Continue to fallback fetch below
        }
      }
    }

    setJobsLoadError(null);
    const fetchEpoch = typeof getCacheEpoch === "function" ? getCacheEpoch() : null;
    try {
      const doFetch = async () => {
        const res = await fetch("/api/triage", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "get_all_client_jobs",
            clientId: cid,
            clientName: client?.clientName || "",
            tabName,
            bypassCache,
          }),
        });
        const rawText = await res.text();
        let d;
        try {
          d = JSON.parse(rawText);
        } catch {
          throw new Error(`Request timed out or returned status ${res.status}. Please retry.`);
        }
        if (!res.ok || d?.success === false) {
          throw new Error(d?.error || `Failed to load jobs (HTTP ${res.status}).`);
        }
        if (d.success) {
          setCachedClientData(cid, cacheKey, d, fetchEpoch);
        }
        return d;
      };
      const data = (!bypassCache && tabName === "All" && typeof safeFetchOnce === "function")
        ? await safeFetchOnce(`jobs_${cid}`, doFetch, true)
        : await doFetch();
      if (latestJobsReqIdRef.current !== reqId) return;
      if (data?.success) {
        setJobsData(data.jobs);
        if (data.productLines) setProductLines(data.productLines);
        if (data.leadSources) setLeadSources(data.leadSources);
        if (data.existingClients) setExistingClients(data.existingClients);
        if (data.crmTool) setCrmTool(data.crmTool);
        if (data.crmDrives) setCrmDrives(data.crmDrives);
        setCrmFieldLocks(data.crmFieldLocks || null);
        setCrmOverridesByCode(data.crmOverridesByCode || {});
        setClientMode(data.clientMode || "sheet");
        if (typeof data.noEndDateRetainerMonths === "number") setNoEndDateRetainerMonths(data.noEndDateRetainerMonths);
        setIsJobCosting(Boolean(data.isJobCosting));
        setStandardChargeOutRate(Number(data.standardChargeOutRate) || 0);
        setContractorDayRate(Number(data.contractorDayRate) || 0);
        setCommissionsEnabled(Boolean(data.commissionsEnabled));
        setFyStartDate(String(data.fyStartDate || client?.fyStartDate || ""));
        if (data.hasAccountingIntegration !== undefined) setHasAccountingIntegration(Boolean(data.hasAccountingIntegration));
        else if (client.hasAccountingIntegration !== undefined) setHasAccountingIntegration(Boolean(client.hasAccountingIntegration));
        if (data.splitEnabled !== undefined) setSplitEnabled(Boolean(data.splitEnabled));
        else if (client.splitEnabled !== undefined) setSplitEnabled(Boolean(client.splitEnabled));
        if (data.externalSheetLinkingEnabled !== undefined) setExternalSheetLinkingEnabled(Boolean(data.externalSheetLinkingEnabled));
        else setExternalSheetLinkingEnabled(false);
        setJobsLastUpdatedAt(Date.now());
        setCachedClientData(cid, cacheKey, data, fetchEpoch);
      }
    } catch (e) {
      if (latestJobsReqIdRef.current !== reqId) return;
      console.error("loadJobsData error:", e);
      setJobsLoadError(e?.message || "Could not load jobs. Please retry.");
    } finally {
      if (latestJobsReqIdRef.current === reqId) setJobsLoading(false);
    }
  }, [resolveClientCacheKey, getCachedClientData, setCachedClientData, getCacheEpoch, getInFlightPrefetch, safeFetchOnce]);

  return {
    jobsClient, setJobsClient,
    jobsTab, setJobsTab,
    jobsSortBy, setJobsSortBy,
    jobsData, setJobsData,
    jobsLoading, setJobsLoading,
    jobsLoadError,
    jobsExpanded, setJobsExpanded,
    jobsEditSplit, setJobsEditSplit,
    productLines, setProductLines,
    leadSources, setLeadSources,
    existingClients, setExistingClients,
    hasAccountingIntegration,
    crmTool, setCrmTool,
    crmDrives, setCrmDrives,
    crmFieldLocks,
    crmOverridesByCode,
    clientMode,
    splitEnabled,
    externalSheetLinkingEnabled,
    jobsLastUpdatedAt,
    noEndDateRetainerMonths,
    isJobCosting,
    standardChargeOutRate,
    contractorDayRate,
    commissionsEnabled,
    fyStartDate,
    loadJobsData
  };
}
