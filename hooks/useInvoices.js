import { useState, useRef, useCallback, useEffect } from "react";
import { useAppGlobals } from "./useAppGlobals";
import { hydratePortalInvoicesPayload } from "../utils/portalPayloadCompact";

export function useInvoices(assignedAppIds, initialClient = null) {
  const { getCachedClientData, setCachedClientData, getCacheEpoch, getInFlightPrefetch, safeFetchOnce, pauseBackgroundPreload, resumeBackgroundPreload, resolveClientCacheKey } = useAppGlobals();
  const getClientKey = useCallback((c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()), [resolveClientCacheKey]);

  const [invoicesClient, setInvoicesClient] = useState(initialClient);
  const latestInboxReqIdRef = useRef(0);
  const latestJobsReqIdRef = useRef(0);
  const latestPortalInvoicesReqIdRef = useRef(0);

  const isInvoiceAssigned = useCallback((invNo, clientObj) => {
    if (!invNo || !assignedAppIds) return false;
    const clean = String(invNo).trim().replace(/^#/, "");
    const cName = clientObj?.clientName || invoicesClient?.clientName || initialClient?.clientName;
    if (cName) {
      const norm = String(cName).trim().toLowerCase();
      return Boolean(
        assignedAppIds.has(`${norm}::${clean}`) ||
        assignedAppIds.has(`${norm}::${invNo}`) ||
        assignedAppIds.has(`${norm}::#${clean}`)
      );
    }
    return Boolean(assignedAppIds.has(invNo) || assignedAppIds.has(clean));
  }, [assignedAppIds, invoicesClient, initialClient]);

  const [invoicesInbox, setInvoicesInbox] = useState(() => {
    const cid = resolveClientCacheKey ? resolveClientCacheKey(initialClient) : String(initialClient?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "invoices_inbox");
      if (cached?.data?.inbox) {
        const cName = initialClient.clientName ? String(initialClient.clientName).trim().toLowerCase() : "";
        return (cached.data.inbox || []).filter(inv => {
          if (!inv?.invoiceNo) return false;
          const clean = String(inv.invoiceNo).trim().replace(/^#/, "");
          if (cName) {
            return !(
              assignedAppIds?.has(`${cName}::${clean}`) ||
              assignedAppIds?.has(`${cName}::${inv.invoiceNo}`) ||
              assignedAppIds?.has(`${cName}::#${clean}`)
            );
          }
          return !(assignedAppIds?.has(inv.invoiceNo) || assignedAppIds?.has(clean));
        });
      }
    }
    return [];
  });
  const [invoicesInboxLoading, setInvoicesInboxLoading] = useState(() => {
    if (initialClient) {
      const cid = resolveClientCacheKey ? resolveClientCacheKey(initialClient) : String(initialClient?.clientId || "").trim();
      if (!cid) return true;
      const cached = getCachedClientData(cid, "invoices_inbox");
      return !cached?.data?.inbox;
    }
    return false;
  });
  const [invoicesPlacing, setInvoicesPlacingState] = useState(null);
  const invoicesPlacingRef = useRef(null);

  const setInvoicesPlacing = useCallback((val) => {
    invoicesPlacingRef.current = val;
    setInvoicesPlacingState(val);
  }, []);

  const [invoicesJobs, setInvoicesJobs] = useState(() => {
    const cid = resolveClientCacheKey ? resolveClientCacheKey(initialClient) : String(initialClient?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "invoice_jobs_active");
      if (cached?.data?.jobs) return cached.data.jobs;
    }
    return null;
  });
  const [invoicesJobsLoading, setInvoicesJobsLoading] = useState(() => {
    const cid = resolveClientCacheKey ? resolveClientCacheKey(initialClient) : String(initialClient?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "invoice_jobs_active");
      return !cached?.data?.jobs;
    }
    return false;
  });
  const [invoicesShowAll, setInvoicesShowAll] = useState(false);
  const [invoicesSavingCell, setInvoicesSavingCell] = useState(null);
  const [invoicesEditSlot, setInvoicesEditSlot] = useState(null);
  const [invoicesNewJob, setInvoicesNewJob] = useState(null);
  const [portalInvoicesData, setPortalInvoicesData] = useState(() => {
    const cid = resolveClientCacheKey ? resolveClientCacheKey(initialClient) : String(initialClient?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "portal_invoices");
      if (cached?.data?._schemaV === 6 && Array.isArray(cached.data.invoices)) {
        return cached.data;
      }
    }
    return null;
  });
  const [portalInvoicesLoading, setPortalInvoicesLoading] = useState(false);
  const [portalInvoicesError, setPortalInvoicesError] = useState(null);
  const [hasAccountingIntegration, setHasAccountingIntegration] = useState(() => {
    const cid = resolveClientCacheKey ? resolveClientCacheKey(initialClient) : String(initialClient?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "invoice_jobs_active");
      if (cached?.data?.hasAccountingIntegration !== undefined) return Boolean(cached.data.hasAccountingIntegration);
      if (initialClient.hasAccountingIntegration !== undefined) return Boolean(initialClient.hasAccountingIntegration);
    }
    return false;
  });

  useEffect(() => {
    if (invoicesClient?.hasAccountingIntegration !== undefined) {
      setHasAccountingIntegration(Boolean(invoicesClient.hasAccountingIntegration));
    }
  }, [invoicesClient]);

  const loadInvoicesInbox = useCallback(async (client, bypassCache = false, silent = false, backgroundRefresh = false) => {
    const cid = getClientKey(client);
    if (!cid) return;
    const reqId = ++latestInboxReqIdRef.current;
    const cacheKey = "invoices_inbox";

    const cached = (!bypassCache && (!silent || backgroundRefresh)) ? getCachedClientData(cid, cacheKey) : null;
    if (cached?.data?.inbox) {
      const pruned = (cached.data.inbox || []).filter(inv => !isInvoiceAssigned(inv.invoiceNo, client));
      setInvoicesInbox(pruned);
      if (!silent) setInvoicesInboxLoading(false);
      if (!cached.isStale && !backgroundRefresh) return;
    } else if (!silent) {
      setInvoicesInboxLoading(true);
    }

    if (!bypassCache && !silent && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`inv_inbox_${cid}`);
      if (inFlight) {
        try {
          await inFlight;
          if (latestInboxReqIdRef.current !== reqId) return;
          const fresh = getCachedClientData(cid, cacheKey);
          if (fresh?.data?.inbox) {
            setInvoicesInbox((fresh.data.inbox || []).filter(inv => !isInvoiceAssigned(inv.invoiceNo, client)));
            setInvoicesInboxLoading(false);
            if (!backgroundRefresh) return;
          }
        } catch { }
      }
    }

    const requestBypassCache = Boolean(bypassCache || (backgroundRefresh && Boolean(cached?.data?.inbox)));
    const fetchEpoch = typeof getCacheEpoch === "function" ? getCacheEpoch() : null;
    try {
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_invoices_inbox", clientId: cid, clientName: client?.clientName || "", bypassCache: requestBypassCache }),
      });
      const data = await res.json();
      if (latestInboxReqIdRef.current !== reqId) return;
      if (data.success) {
        setCachedClientData(cid, cacheKey, data, fetchEpoch);
        const pruned = (data.inbox || []).filter(inv => !isInvoiceAssigned(inv.invoiceNo, client));
        setInvoicesInbox(pruned);
      }
    } catch (e) {
      if (latestInboxReqIdRef.current !== reqId) return;
      console.error("loadInvoicesInbox error:", e);
    } finally {
      if (!silent && latestInboxReqIdRef.current === reqId) setInvoicesInboxLoading(false);
    }
  }, [isInvoiceAssigned, getClientKey, getCachedClientData, setCachedClientData, getCacheEpoch, getInFlightPrefetch]);

  const loadInvoicesJobs = useCallback(async (client, showAll, silent = false, bypassCache = false) => {
    const cid = getClientKey(client);
    if (!cid) return;
    const reqId = ++latestJobsReqIdRef.current;

    if (client.hasAccountingIntegration !== undefined) {
      setHasAccountingIntegration(Boolean(client.hasAccountingIntegration));
    }

    const cacheKey = showAll ? "invoice_jobs_all" : "invoice_jobs_active";

    const cached = (!bypassCache && !silent) ? getCachedClientData(cid, cacheKey) : null;
    if (cached?.data?.jobs) {
      setInvoicesJobs(cached.data.jobs);
      if (cached.data.hasAccountingIntegration !== undefined) setHasAccountingIntegration(Boolean(cached.data.hasAccountingIntegration));
      else if (client.hasAccountingIntegration !== undefined) setHasAccountingIntegration(Boolean(client.hasAccountingIntegration));
      if (!silent) setInvoicesJobsLoading(false);
      if (!cached.isStale) return;
    } else if (!silent) {
      setInvoicesJobsLoading(true);
    }

    if (!bypassCache && !showAll && !silent && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`inv_jobs_${cid}`);
      if (inFlight) {
        try {
          await inFlight;
          if (latestJobsReqIdRef.current !== reqId) return;
          const fresh = getCachedClientData(cid, cacheKey);
          if (fresh?.data?.jobs) {
            setInvoicesJobs(fresh.data.jobs);
            if (fresh.data.hasAccountingIntegration !== undefined) setHasAccountingIntegration(Boolean(fresh.data.hasAccountingIntegration));
            else if (client.hasAccountingIntegration !== undefined) setHasAccountingIntegration(Boolean(client.hasAccountingIntegration));
            setInvoicesJobsLoading(false);
            return;
          }
        } catch { }
      }
    }

    const fetchEpoch = typeof getCacheEpoch === "function" ? getCacheEpoch() : null;
    try {
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_invoice_jobs", clientId: cid, clientName: client?.clientName || "", showAll: !!showAll, bypassCache }),
      });
      const data = await res.json();
      if (latestJobsReqIdRef.current !== reqId) return;
      if (data.success) {
        setCachedClientData(cid, cacheKey, data, fetchEpoch);
        setInvoicesJobs(data.jobs);
        if (data.hasAccountingIntegration !== undefined) {
          setHasAccountingIntegration(Boolean(data.hasAccountingIntegration));
        } else if (client.hasAccountingIntegration !== undefined) {
          setHasAccountingIntegration(Boolean(client.hasAccountingIntegration));
        }
      }
    } catch (e) {
      if (latestJobsReqIdRef.current !== reqId) return;
      console.error("loadInvoicesJobs error:", e);
    } finally {
      if (!silent && latestJobsReqIdRef.current === reqId) setInvoicesJobsLoading(false);
    }
  }, [getClientKey, getCachedClientData, setCachedClientData, getCacheEpoch, getInFlightPrefetch]);

  const loadPortalInvoices = useCallback(async (client, bypassCache = false, silent = false) => {
    const cid = getClientKey(client);
    if (!cid) return;
    const reqId = ++latestPortalInvoicesReqIdRef.current;
    const cacheKey = "portal_invoices";

    const cached = getCachedClientData(cid, cacheKey);
    if (!bypassCache && !silent) {
      if (cached?.data?._schemaV === 6 && Array.isArray(cached.data.invoices)) {
        setPortalInvoicesData(cached.data);
        setPortalInvoicesError(null);
        setPortalInvoicesLoading(false);
        if (!cached.isStale) return;
      } else {
        setPortalInvoicesLoading(true);
        setPortalInvoicesError(null);
      }
    } else if (!silent) {
      setPortalInvoicesLoading(true);
      setPortalInvoicesError(null);
    }

    const effectiveBypass = Boolean(bypassCache || cached?.isStale);
    const fetchEpoch = typeof getCacheEpoch === "function" ? getCacheEpoch() : null;
    const doNetworkFetch = async () => {
      const cachedKd = getCachedClientData(cid, "portal_key_data")?.data || getCachedClientData(cid, "jobs_All")?.data;
      const fallbackJobs = cachedKd?.jobs
        ? [...(cachedKd.jobs.confirmed || []), ...(cachedKd.jobs.pipeline || [])]
        : null;
      const omitMap = Boolean(fallbackJobs && fallbackJobs.length > 0);
      const url = `/api/portal/invoices?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(client?.clientName || "")}${omitMap ? "&omitJobsMap=1" : ""}${effectiveBypass ? `&bypassCache=true&_t=${Date.now()}` : ""}`;
      const res = await fetch(url);
      let data = null;
      try {
        data = await res.json();
      } catch (jsonErr) {
        if (!res.ok) throw new Error(`Server returned error (${res.status})`);
        throw jsonErr;
      }
      if (res.ok && data?.success && data?.data) {
        const hydrated = hydratePortalInvoicesPayload(data.data, { fallbackJobs });
        setCachedClientData(cid, cacheKey, hydrated, fetchEpoch);
        data = { ...data, data: hydrated };
      } else if (!res.ok || data?.success === false) {
        throw new Error(data?.error || "Failed to load invoices");
      }
      return data;
    };

    const shouldPauseManual = !silent && (effectiveBypass || typeof safeFetchOnce !== "function");
    if (shouldPauseManual) pauseBackgroundPreload?.();
    try {
      const rawRes =
        !effectiveBypass && typeof safeFetchOnce === "function"
          ? await safeFetchOnce(`portal_invoices_${cid}`, doNetworkFetch, !silent, { clientId: cid, dataType: cacheKey })
          : await doNetworkFetch();
      if (latestPortalInvoicesReqIdRef.current !== reqId) return;
      const freshData = getCachedClientData(cid, cacheKey)?.data || rawRes?.data || rawRes;
      if (freshData && (Array.isArray(freshData.invoices) || rawRes?.success)) {
        setPortalInvoicesData(freshData);
        setPortalInvoicesError(null);
      } else if (!silent) {
        setPortalInvoicesError(rawRes?.error || "Failed to load invoices");
      }
    } catch (e) {
      if (latestPortalInvoicesReqIdRef.current !== reqId) return;
      console.error("loadPortalInvoices error:", e);
      if (!silent) {
        setPortalInvoicesError(e?.message || "Failed to load invoices");
      }
    } finally {
      if (shouldPauseManual) resumeBackgroundPreload?.();
      if (!silent && latestPortalInvoicesReqIdRef.current === reqId) {
        setPortalInvoicesLoading(false);
      }
    }
  }, [getClientKey, getCachedClientData, setCachedClientData, getCacheEpoch, safeFetchOnce, pauseBackgroundPreload, resumeBackgroundPreload]);

  return {
    invoicesClient, setInvoicesClient,
    invoicesInbox, setInvoicesInbox,
    invoicesInboxLoading,
    invoicesPlacing, setInvoicesPlacing, invoicesPlacingRef,
    invoicesJobs, setInvoicesJobs,
    invoicesJobsLoading, setInvoicesJobsLoading,
    invoicesShowAll, setInvoicesShowAll,
    invoicesSavingCell, setInvoicesSavingCell,
    invoicesEditSlot, setInvoicesEditSlot,
    invoicesNewJob, setInvoicesNewJob,
    hasAccountingIntegration,
    portalInvoicesData, setPortalInvoicesData,
    portalInvoicesLoading,
    portalInvoicesError, setPortalInvoicesError,
    loadInvoicesInbox, loadInvoicesJobs, loadPortalInvoices
  };
}