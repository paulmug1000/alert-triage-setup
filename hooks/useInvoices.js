import { useState, useRef, useCallback, useEffect } from "react";
import { useAppGlobals } from "./useAppGlobals";

export function useInvoices(assignedAppIds, initialClient = null) {
  const { getCachedClientData, setCachedClientData, getCacheEpoch, getInFlightPrefetch, cleanSheetId } = useAppGlobals();

  const [invoicesClient, setInvoicesClient] = useState(initialClient);
  const latestInboxReqIdRef = useRef(0);
  const latestJobsReqIdRef = useRef(0);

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
    if (initialClient?.clientSheetId) {
      const cleanId = cleanSheetId ? cleanSheetId(initialClient.clientSheetId) : initialClient.clientSheetId;
      const cached = getCachedClientData(cleanId, "invoices_inbox");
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
      if (!initialClient.clientSheetId) return true;
      const cleanId = cleanSheetId ? cleanSheetId(initialClient.clientSheetId) : initialClient.clientSheetId;
      const cached = getCachedClientData(cleanId, "invoices_inbox");
      return !cached?.data?.inbox;
    }
    return false;
  });
  const [invoicesPlacing, setInvoicesPlacingState] = useState(null);
  const invoicesPlacingRef = useRef(null);

  const setInvoicesPlacing = (val) => {
    invoicesPlacingRef.current = val;
    setInvoicesPlacingState(val);
  };

  const [invoicesJobs, setInvoicesJobs] = useState(() => {
    if (initialClient?.clientSheetId) {
      const cleanId = cleanSheetId ? cleanSheetId(initialClient.clientSheetId) : initialClient.clientSheetId;
      const cached = getCachedClientData(cleanId, "invoice_jobs_active");
      if (cached?.data?.jobs) return cached.data.jobs;
    }
    return null;
  });
  const [invoicesJobsLoading, setInvoicesJobsLoading] = useState(() => {
    if (initialClient?.clientSheetId) {
      const cleanId = cleanSheetId ? cleanSheetId(initialClient.clientSheetId) : initialClient.clientSheetId;
      const cached = getCachedClientData(cleanId, "invoice_jobs_active");
      return !cached?.data?.jobs;
    }
    return false;
  });
  const [invoicesShowAll, setInvoicesShowAll] = useState(false);
  const [invoicesSavingCell, setInvoicesSavingCell] = useState(null);
  const [invoicesEditSlot, setInvoicesEditSlot] = useState(null);
  const [invoicesNewJob, setInvoicesNewJob] = useState(null);
  const [hasAccountingIntegration, setHasAccountingIntegration] = useState(() => {
    if (initialClient?.clientSheetId) {
      const cleanId = cleanSheetId ? cleanSheetId(initialClient.clientSheetId) : initialClient.clientSheetId;
      const cached = getCachedClientData(cleanId, "invoice_jobs_active");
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
    if (!client?.clientSheetId) return;
    const reqId = ++latestInboxReqIdRef.current;
    const cacheKey = "invoices_inbox";
    const cleanMasterId = client.masterSheetId ? (cleanSheetId ? cleanSheetId(client.masterSheetId) : String(client.masterSheetId).replace(/.*\/d\/([a-zA-Z0-9-_]+).*/, "$1")) : null;

    const cached = (!bypassCache && (!silent || backgroundRefresh)) ? getCachedClientData(client.clientSheetId, cacheKey) : null;
    if (cached?.data?.inbox) {
      const pruned = (cached.data.inbox || []).filter(inv => !isInvoiceAssigned(inv.invoiceNo, client));
      setInvoicesInbox(pruned);
      if (!silent) setInvoicesInboxLoading(false);
      if (!cached.isStale && !backgroundRefresh) return;
    } else if (!silent) {
      setInvoicesInboxLoading(true);
    }

    if (!bypassCache && !silent && cleanMasterId && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`inv_inbox_${cleanMasterId}`);
      if (inFlight) {
        try {
          await inFlight;
          if (latestInboxReqIdRef.current !== reqId) return;
          const fresh = getCachedClientData(client.clientSheetId, cacheKey);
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
        body: JSON.stringify({ action: "get_invoices_inbox", clientSheetId: client.clientSheetId, masterSheetId: client.masterSheetId, bypassCache: requestBypassCache }),
      });
      const data = await res.json();
      if (latestInboxReqIdRef.current !== reqId) return;
      if (data.success) {
        setCachedClientData(client.clientSheetId, cacheKey, data, fetchEpoch);
        const pruned = (data.inbox || []).filter(inv => !isInvoiceAssigned(inv.invoiceNo, client));
        setInvoicesInbox(pruned);
      }
    } catch (e) {
      if (latestInboxReqIdRef.current !== reqId) return;
      console.error("loadInvoicesInbox error:", e);
    } finally {
      if (!silent && latestInboxReqIdRef.current === reqId) setInvoicesInboxLoading(false);
    }
  }, [isInvoiceAssigned, cleanSheetId, getCachedClientData, setCachedClientData, getCacheEpoch, getInFlightPrefetch]);

  const loadInvoicesJobs = useCallback(async (client, showAll, silent = false, bypassCache = false) => {
    if (!client?.clientSheetId) return;
    const reqId = ++latestJobsReqIdRef.current;

    if (client.hasAccountingIntegration !== undefined) {
      setHasAccountingIntegration(Boolean(client.hasAccountingIntegration));
    }

    const cacheKey = showAll ? "invoice_jobs_all" : "invoice_jobs_active";
    const cleanId = cleanSheetId ? cleanSheetId(client.clientSheetId) : String(client.clientSheetId).replace(/.*\/d\/([a-zA-Z0-9-_]+).*/, "$1");

    const cached = (!bypassCache && !silent) ? getCachedClientData(client.clientSheetId, cacheKey) : null;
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
      const inFlight = getInFlightPrefetch(`inv_jobs_${cleanId}`);
      if (inFlight) {
        try {
          await inFlight;
          if (latestJobsReqIdRef.current !== reqId) return;
          const fresh = getCachedClientData(client.clientSheetId, cacheKey);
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
        body: JSON.stringify({ action: "get_invoice_jobs", clientSheetId: client.clientSheetId, showAll: !!showAll, bypassCache }),
      });
      const data = await res.json();
      if (latestJobsReqIdRef.current !== reqId) return;
      if (data.success) {
        setCachedClientData(client.clientSheetId, cacheKey, data, fetchEpoch);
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
  }, [cleanSheetId, getCachedClientData, setCachedClientData, getCacheEpoch, getInFlightPrefetch]);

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
    loadInvoicesInbox, loadInvoicesJobs
  };
}