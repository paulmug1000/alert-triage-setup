import { useState, useCallback, useRef } from "react";
import { useAppGlobals } from "./useAppGlobals";

const DEFAULT_RETAINERS_META = {
  pipelineJobs: [],
  existingClients: [],
  currencySymbol: "£",
  currencyCode: "GBP",
  thousandsSeparator: ",",
  hasAccountingIntegration: false,
  defaultVat: "Yes",
};

function extractRetainersMeta(payload) {
  if (!payload || typeof payload !== "object") return DEFAULT_RETAINERS_META;
  return {
    pipelineJobs: Array.isArray(payload.pipelineJobs) ? payload.pipelineJobs : [],
    existingClients: Array.isArray(payload.existingClients) ? payload.existingClients : [],
    currencySymbol: payload.currencySymbol || "£",
    currencyCode: payload.currencyCode || "GBP",
    thousandsSeparator: payload.thousandsSeparator || ",",
    hasAccountingIntegration: Boolean(payload.hasAccountingIntegration),
    defaultVat: payload.defaultVat || "Yes",
  };
}

export function useRetainers(initialClient = null) {
  const { getCachedClientData, setCachedClientData, getCacheEpoch, getInFlightPrefetch, resolveClientCacheKey } = useAppGlobals();
  const getClientKey = useCallback((c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()), [resolveClientCacheKey]);

  const [retainersClient, setRetainersClient] = useState(initialClient);
  const latestRetainersReqIdRef = useRef(0);
  const [retainersJobs, setRetainersJobs] = useState(() => {
    const cid = resolveClientCacheKey ? resolveClientCacheKey(initialClient) : String(initialClient?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "retainer_jobs");
      if (cached?.data?._schemaV === 2 && Array.isArray(cached.data.jobs)) return cached.data.jobs;
    }
    return null;
  });
  const [retainersMeta, setRetainersMeta] = useState(() => {
    const cid = resolveClientCacheKey ? resolveClientCacheKey(initialClient) : String(initialClient?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "retainer_jobs");
      if (cached?.data?._schemaV === 2 && Array.isArray(cached.data.jobs)) {
        return extractRetainersMeta(cached.data);
      }
    }
    return DEFAULT_RETAINERS_META;
  });
  const [retainersJobsLoading, setRetainersJobsLoading] = useState(() => {
    const cid = resolveClientCacheKey ? resolveClientCacheKey(initialClient) : String(initialClient?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "retainer_jobs");
      return !(cached?.data?._schemaV === 2 && Array.isArray(cached.data.jobs));
    }
    return false;
  });
  const [retainersEditJob, setRetainersEditJob] = useState(null);
  const [expandedRetainerJobs, setExpandedRetainerJobs] = useState(() => new Set());
  const [showCreateRetainerModal, setShowCreateRetainerModal] = useState(false);
  const [retainerAlertResolution, setRetainerAlertResolution] = useState(null);
  const [retainerSplitInvoice, setRetainerSplitInvoice] = useState(null);

  const loadRetainersJobs = useCallback(async (client, bypassCache = false, silent = false) => {
    const cid = getClientKey(client);
    if (!cid) return;
    const reqId = ++latestRetainersReqIdRef.current;
    const cacheKey = "retainer_jobs";

    const cached = !bypassCache ? getCachedClientData(cid, cacheKey) : null;
    if (cached?.data?._schemaV === 2 && Array.isArray(cached.data.jobs)) {
      setRetainersJobs(cached.data.jobs);
      setRetainersMeta(extractRetainersMeta(cached.data));
      setRetainersJobsLoading(false);
      if (!cached.isStale) return;
    } else {
      if (!silent) setRetainersJobsLoading(true);
    }

    if (!bypassCache && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`retainer_jobs_${cid}`);
      if (inFlight) {
        try {
          await inFlight;
          if (latestRetainersReqIdRef.current !== reqId) return;
          const fresh = getCachedClientData(cid, cacheKey);
          if (fresh?.data?._schemaV === 2 && Array.isArray(fresh.data.jobs)) {
            setRetainersJobs(fresh.data.jobs);
            setRetainersMeta(extractRetainersMeta(fresh.data));
            setRetainersJobsLoading(false);
            return;
          }
        } catch { }
      }
    }

    const fetchEpoch = typeof getCacheEpoch === "function" ? getCacheEpoch() : null;
    try {
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_retainer_jobs", clientId: cid, clientName: client?.clientName || "", bypassCache }),
      });
      const data = await res.json();
      if (latestRetainersReqIdRef.current !== reqId) return;
      if (data.success) {
        setCachedClientData(cid, cacheKey, data, fetchEpoch);
        setRetainersJobs(data.jobs);
        setRetainersMeta(extractRetainersMeta(data));
      }
    } catch (e) {
      if (latestRetainersReqIdRef.current !== reqId) return;
      console.error("loadRetainersJobs error:", e);
    } finally {
      if (latestRetainersReqIdRef.current === reqId) setRetainersJobsLoading(false);
    }
  }, [getClientKey, getCachedClientData, setCachedClientData, getCacheEpoch, getInFlightPrefetch]);

  return {
    retainersClient, setRetainersClient,
    retainersJobs, setRetainersJobs,
    retainersMeta, setRetainersMeta,
    retainersJobsLoading, setRetainersJobsLoading,
    retainersEditJob, setRetainersEditJob,
    expandedRetainerJobs, setExpandedRetainerJobs,
    showCreateRetainerModal, setShowCreateRetainerModal,
    retainerAlertResolution, setRetainerAlertResolution,
    retainerSplitInvoice, setRetainerSplitInvoice,
    loadRetainersJobs,
  };
}
