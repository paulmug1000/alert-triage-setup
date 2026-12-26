import { useState, useCallback, useEffect, useRef } from "react";
import { useAppGlobals } from "./useAppGlobals";
import { hydratePortalKeyDataPayload } from "../utils/portalPayloadCompact";

const unwrapJobsPayload = (raw) => {
  if (!raw || typeof raw !== "object") return null;
  if (raw.jobs && typeof raw.jobs === "object") return hydratePortalKeyDataPayload(raw);
  if (raw.data && typeof raw.data === "object" && raw.data.jobs) return hydratePortalKeyDataPayload(raw.data);
  return null;
};

export function useJobs(initialClient = null) {
  const { getCachedClientData, setCachedClientData, getCacheEpoch, getInFlightPrefetch, safeFetchOnce, resolveClientCacheKey } = useAppGlobals();

  const [jobsClient, setJobsClient] = useState(initialClient);
  const latestJobsReqIdRef = useRef(0);
  const [jobsTab, setJobsTab] = useState("All");
  const [jobsSortBy, setJobsSortBy] = useState("startDateAsc");
  const getClientKey = useCallback(
    (c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()),
    [resolveClientCacheKey]
  );

  const readCachedJobsPayload = useCallback(
    (cid, tabName = "All") => {
      if (!cid) return { payload: null, timestamp: null, isStale: true };
      const primary = getCachedClientData(cid, `jobs_${tabName}`);
      const primaryPayload = unwrapJobsPayload(primary?.data);
      if (primaryPayload) {
        return {
          payload: primaryPayload,
          timestamp: primary?.timestamp || Date.now(),
          isStale: Boolean(primary?.isStale),
        };
      }
      if (tabName === "All") {
        const portalCached = getCachedClientData(cid, "portal_key_data");
        const portalPayload = unwrapJobsPayload(portalCached?.data);
        if (portalPayload) {
          return {
            payload: portalPayload,
            timestamp: portalCached?.timestamp || Date.now(),
            isStale: Boolean(portalCached?.isStale),
          };
        }
      }
      return { payload: null, timestamp: null, isStale: true };
    },
    [getCachedClientData]
  );

  const [jobsData, setJobsData] = useState(() => {
    const cid = getClientKey(initialClient);
    return cid ? readCachedJobsPayload(cid, "All").payload?.jobs || null : null;
  });
  const [jobsKeyData, setJobsKeyData] = useState(() => {
    const cid = getClientKey(initialClient);
    const payload = cid ? readCachedJobsPayload(cid, "All").payload : null;
    if (payload?.jobs && (payload._jobsOnlyV || payload.formOptions || payload.clientInfo)) {
      return payload;
    }
    return null;
  });
  const [jobsLoading, setJobsLoading] = useState(() => {
    const cid = getClientKey(initialClient);
    return cid ? !readCachedJobsPayload(cid, "All").payload?.jobs : false;
  });
  const [jobsLoadError, setJobsLoadError] = useState(null);
  const [jobsExpanded, setJobsExpanded] = useState(() => new Set());
  const [jobsEditSplit, setJobsEditSplit] = useState(null);
  const [hasAccountingIntegration, setHasAccountingIntegration] = useState(() => {
    if (initialClient?.hasAccountingIntegration !== undefined) return Boolean(initialClient.hasAccountingIntegration);
    const cid = getClientKey(initialClient);
    const payload = cid ? readCachedJobsPayload(cid, "All").payload : null;
    if (payload?.hasAccountingIntegration !== undefined) return Boolean(payload.hasAccountingIntegration);
    return false;
  });
  const [invoiceNumberFormatting, setInvoiceNumberFormatting] = useState(() => {
    const cid = getClientKey(initialClient);
    const payload = cid ? readCachedJobsPayload(cid, "All").payload : null;
    return String(payload?.invoiceNumberFormatting || payload?.clientInfo?.invoiceNumberFormatting || "Full").trim() || "Full";
  });

  useEffect(() => {
    if (jobsClient?.hasAccountingIntegration !== undefined) {
      setHasAccountingIntegration(Boolean(jobsClient.hasAccountingIntegration));
    }
  }, [jobsClient]);

  const [productLines, setProductLines] = useState(() => {
    const cid = getClientKey(initialClient);
    const payload = cid ? readCachedJobsPayload(cid, "All").payload : null;
    return payload?.formOptions?.productLines || payload?.productLines || [];
  });
  const [leadSources, setLeadSources] = useState(() => {
    const cid = getClientKey(initialClient);
    const payload = cid ? readCachedJobsPayload(cid, "All").payload : null;
    return payload?.formOptions?.leadSources || payload?.leadSources || [];
  });
  const [existingClients, setExistingClients] = useState(() => {
    const cid = getClientKey(initialClient);
    const payload = cid ? readCachedJobsPayload(cid, "All").payload : null;
    return payload?.existingClients || [];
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
    return cid ? readCachedJobsPayload(cid, "All").payload?.crmFieldLocks || null : null;
  });
  const [crmOverridesByCode, setCrmOverridesByCode] = useState(() => {
    const cid = getClientKey(initialClient);
    return cid ? readCachedJobsPayload(cid, "All").payload?.crmOverridesByCode || {} : {};
  });
  const [clientMode, setClientMode] = useState(() => {
    const cid = getClientKey(initialClient);
    return cid ? readCachedJobsPayload(cid, "All").payload?.clientMode || "sheet" : "sheet";
  });
  const [splitEnabled, setSplitEnabled] = useState(() => {
    if (initialClient?.splitEnabled !== undefined) return Boolean(initialClient.splitEnabled);
    const cid = getClientKey(initialClient);
    const payload = cid ? readCachedJobsPayload(cid, "All").payload : null;
    if (payload?.splitEnabled !== undefined) return Boolean(payload.splitEnabled);
    if (payload?.formOptions?.splitEnabled !== undefined) return Boolean(payload.formOptions.splitEnabled);
    return false;
  });
  const [externalSheetLinkingEnabled, setExternalSheetLinkingEnabled] = useState(() => {
    if (initialClient?.externalSheetLinkingEnabled !== undefined) return Boolean(initialClient.externalSheetLinkingEnabled);
    const cid = getClientKey(initialClient);
    const payload = cid ? readCachedJobsPayload(cid, "All").payload : null;
    if (payload?.externalSheetLinkingEnabled !== undefined) return Boolean(payload.externalSheetLinkingEnabled);
    return false;
  });
  const [jobsLastUpdatedAt, setJobsLastUpdatedAt] = useState(() => {
    const cid = getClientKey(initialClient);
    const cached = cid ? readCachedJobsPayload(cid, "All") : null;
    return cached?.payload?.jobs ? cached.timestamp || Date.now() : null;
  });
  const [noEndDateRetainerMonths, setNoEndDateRetainerMonths] = useState(() => {
    const cid = getClientKey(initialClient);
    const payload = cid ? readCachedJobsPayload(cid, "All").payload : null;
    if (typeof payload?.noEndDateRetainerMonths === "number") return payload.noEndDateRetainerMonths;
    return 18;
  });
  const [isJobCosting, setIsJobCosting] = useState(() => {
    const cid = getClientKey(initialClient);
    const payload = cid ? readCachedJobsPayload(cid, "All").payload : null;
    return payload?.isJobCosting !== undefined ? Boolean(payload.isJobCosting) : false;
  });
  const [standardChargeOutRate, setStandardChargeOutRate] = useState(() => {
    const cid = getClientKey(initialClient);
    const payload = cid ? readCachedJobsPayload(cid, "All").payload : null;
    return typeof payload?.standardChargeOutRate === "number" ? payload.standardChargeOutRate : 0;
  });
  const [contractorDayRate, setContractorDayRate] = useState(() => {
    const cid = getClientKey(initialClient);
    const payload = cid ? readCachedJobsPayload(cid, "All").payload : null;
    return typeof payload?.contractorDayRate === "number" ? payload.contractorDayRate : 0;
  });
  const [commissionsEnabled, setCommissionsEnabled] = useState(() => {
    const cid = getClientKey(initialClient);
    const payload = cid ? readCachedJobsPayload(cid, "All").payload : null;
    return payload?.commissionsEnabled !== undefined ? Boolean(payload.commissionsEnabled) : false;
  });
  const [fyStartDate, setFyStartDate] = useState(() => {
    const cid = getClientKey(initialClient);
    const payload = cid ? readCachedJobsPayload(cid, "All").payload : null;
    if (payload?.fyStartDate) return String(payload.fyStartDate);
    return String(initialClient?.fyStartDate || "");
  });

  useEffect(() => {
    if (jobsClient?.crmTool) setCrmTool(jobsClient.crmTool);
    if (jobsClient?.crmDrives) setCrmDrives(jobsClient.crmDrives);
    if (jobsClient?.splitEnabled !== undefined) setSplitEnabled(Boolean(jobsClient.splitEnabled));
  }, [jobsClient]);

  const applyLoadedPayload = useCallback((d, clientObj, ts) => {
    const formOpts = d?.formOptions || {};
    const cInfo = d?.clientInfo || {};
    setJobsKeyData(d || null);
    setJobsData(d?.jobs || null);
    const pLines = formOpts.productLines || d?.productLines;
    if (pLines) setProductLines(pLines);
    const lSources = formOpts.leadSources || d?.leadSources;
    if (lSources) setLeadSources(lSources);
    if (d?.existingClients) setExistingClients(d.existingClients);
    const nextCrmTool = d?.crmTool ?? cInfo.crmTool;
    if (nextCrmTool) setCrmTool(nextCrmTool);
    const nextCrmDrives = d?.crmDrives ?? cInfo.crmDrives;
    if (nextCrmDrives) setCrmDrives(nextCrmDrives);
    setCrmFieldLocks(d?.crmFieldLocks || null);
    setCrmOverridesByCode(d?.crmOverridesByCode || {});
    setClientMode(d?.clientMode || "sheet");
    const retMonths = d?.noEndDateRetainerMonths ?? cInfo.noEndDateRetainerMonths;
    if (typeof retMonths === "number") setNoEndDateRetainerMonths(retMonths);
    setIsJobCosting(Boolean(d?.isJobCosting));
    setStandardChargeOutRate(Number(d?.standardChargeOutRate) || 0);
    setContractorDayRate(Number(d?.contractorDayRate) || 0);
    setCommissionsEnabled(Boolean(d?.commissionsEnabled));
    setFyStartDate(String(d?.fyStartDate || clientObj?.fyStartDate || ""));
    const nextHasAcc = d?.hasAccountingIntegration !== undefined
      ? Boolean(d.hasAccountingIntegration)
      : (cInfo.hasAccountingIntegration !== undefined ? Boolean(cInfo.hasAccountingIntegration) : clientObj?.hasAccountingIntegration);
    if (nextHasAcc !== undefined) setHasAccountingIntegration(Boolean(nextHasAcc));
    const nextInvFmt = d?.invoiceNumberFormatting || cInfo.invoiceNumberFormatting;
    if (nextInvFmt) setInvoiceNumberFormatting(String(nextInvFmt).trim() || "Full");
    const nextSplit = d?.splitEnabled !== undefined
      ? Boolean(d.splitEnabled)
      : (formOpts.splitEnabled !== undefined ? Boolean(formOpts.splitEnabled) : clientObj?.splitEnabled);
    if (nextSplit !== undefined) setSplitEnabled(Boolean(nextSplit));
    setExternalSheetLinkingEnabled(Boolean(d?.externalSheetLinkingEnabled));
    setJobsLastUpdatedAt(ts || Date.now());
  }, []);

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
    const cached = !bypassCache ? readCachedJobsPayload(cid, tabName) : { payload: null, timestamp: null, isStale: true };
    if (cached.payload?.jobs && (cached.payload._jobsOnlyV || cached.payload.formOptions || cached.payload.clientInfo)) {
      setJobsLoadError(null);
      applyLoadedPayload(cached.payload, client, cached.timestamp || Date.now());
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
          const inFlightResult = await inFlight;
          if (latestJobsReqIdRef.current !== reqId) return;
          const freshPayload = unwrapJobsPayload(inFlightResult) || readCachedJobsPayload(cid, tabName).payload;
          if (freshPayload?.jobs && (freshPayload._jobsOnlyV || freshPayload.formOptions || freshPayload.clientInfo)) {
            setJobsLoadError(null);
            applyLoadedPayload(freshPayload, client, Date.now());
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
      const cName = String(client?.clientName || "").trim();
      const doFetch = async () => {
        const res = await fetch(
          `/api/portal/key-data?clientId=${encodeURIComponent(cid)}${cName ? `&clientName=${encodeURIComponent(cName)}` : ""}&type=jobs${bypassCache ? `&bypassCache=true&_t=${Date.now()}` : ""}`
        );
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
        const payload = unwrapJobsPayload(d);
        if (!payload?.jobs) {
          throw new Error("Invalid jobs payload returned by server. Please retry.");
        }
        if (d.success) {
          setCachedClientData(cid, cacheKey, payload, fetchEpoch);
        }
        return payload;
      };
      const rawFetched = (!bypassCache && tabName === "All" && typeof safeFetchOnce === "function")
        ? await safeFetchOnce(`jobs_${cid}`, doFetch, true, { clientId: cid, dataType: cacheKey })
        : await doFetch();
      if (latestJobsReqIdRef.current !== reqId) return;
      const payload = unwrapJobsPayload(rawFetched);
      if (payload?.jobs) {
        applyLoadedPayload(payload, client, Date.now());
        setCachedClientData(cid, cacheKey, payload, fetchEpoch);
      } else {
        throw new Error("Invalid jobs payload returned by server. Please retry.");
      }
    } catch (e) {
      if (latestJobsReqIdRef.current !== reqId) return;
      console.error("loadJobsData error:", e);
      setJobsLoadError(e?.message || "Could not load jobs. Please retry.");
    } finally {
      if (latestJobsReqIdRef.current === reqId) setJobsLoading(false);
    }
  }, [resolveClientCacheKey, readCachedJobsPayload, setCachedClientData, getCacheEpoch, getInFlightPrefetch, safeFetchOnce, applyLoadedPayload]);

  return {
    jobsClient, setJobsClient,
    jobsTab, setJobsTab,
    jobsSortBy, setJobsSortBy,
    jobsData, setJobsData,
    jobsKeyData, setJobsKeyData,
    jobsLoading, setJobsLoading,
    jobsLoadError,
    jobsExpanded, setJobsExpanded,
    jobsEditSplit, setJobsEditSplit,
    productLines, setProductLines,
    leadSources, setLeadSources,
    existingClients, setExistingClients,
    hasAccountingIntegration,
    invoiceNumberFormatting,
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
