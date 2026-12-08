import { useState, useCallback, useRef } from "react";
import { useAppGlobals } from "./useAppGlobals";

export function useRetainers(initialClient = null) {
  const { getCachedClientData, setCachedClientData, invalidateCachedClientData, getCacheEpoch, getInFlightPrefetch, resolveClientCacheKey } = useAppGlobals();
  const getClientKey = useCallback((c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()), [resolveClientCacheKey]);

  const [retainersClient, setRetainersClient] = useState(initialClient);
  const latestRetainersReqIdRef = useRef(0);
  const [retainersJobs, setRetainersJobs] = useState(() => {
    const cid = resolveClientCacheKey ? resolveClientCacheKey(initialClient) : String(initialClient?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "retainer_jobs");
      if (cached?.data?.jobs) return cached.data.jobs;
    }
    return null;
  });
  const [retainersJobsLoading, setRetainersJobsLoading] = useState(() => {
    const cid = resolveClientCacheKey ? resolveClientCacheKey(initialClient) : String(initialClient?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "retainer_jobs");
      return !cached?.data?.jobs;
    }
    return false;
  });
  const [isTidying, setIsTidying] = useState(false);
  const [showTidyConfirm, setShowTidyConfirm] = useState(false);
  const [tidyResult, setTidyResult] = useState(null);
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
    if (cached?.data?.jobs) {
      setRetainersJobs(cached.data.jobs);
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
          if (fresh?.data?.jobs) {
            setRetainersJobs(fresh.data.jobs);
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
      }
    } catch (e) {
      if (latestRetainersReqIdRef.current !== reqId) return;
      console.error("loadRetainersJobs error:", e);
    } finally {
      if (latestRetainersReqIdRef.current === reqId) setRetainersJobsLoading(false);
    }
  }, [getClientKey, getCachedClientData, setCachedClientData, getCacheEpoch, getInFlightPrefetch]);

  const handleTidyRetainers = async () => {
    const cid = getClientKey(retainersClient);
    if (!cid) return;
    setShowTidyConfirm(false);
    setIsTidying(true);
    try {
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "tidy_up_retainers", clientId: cid, clientName: retainersClient?.clientName || "" })
      });
      const data = await res.json();
      if (data.success) {
        setTidyResult({ success: true, moves: data.moves });
        invalidateCachedClientData?.(cid);
        loadRetainersJobs(retainersClient, true);
      } else {
        setTidyResult({ success: false, error: data.error });
      }
    } catch (e) {
      setTidyResult({ success: false, error: e.message });
    } finally {
      setIsTidying(false);
    }
  };

  return {
    retainersClient, setRetainersClient,
    retainersJobs, setRetainersJobs,
    retainersJobsLoading, setRetainersJobsLoading,
    isTidying, setIsTidying,
    showTidyConfirm, setShowTidyConfirm,
    tidyResult, setTidyResult,
    retainersEditJob, setRetainersEditJob,
    expandedRetainerJobs, setExpandedRetainerJobs,
    showCreateRetainerModal, setShowCreateRetainerModal,
    retainerAlertResolution, setRetainerAlertResolution,
    retainerSplitInvoice, setRetainerSplitInvoice,
    loadRetainersJobs, handleTidyRetainers
  };
}