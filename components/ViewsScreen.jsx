import React, { useState, useEffect, useCallback, useRef } from "react";
import Spinner from "./Spinner";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import EditClientSelector from "./EditClientSelector";
import PerformanceFYView from "./portal/PerformanceFYView";
import CashflowView from "./portal/CashflowView";
import PortalOutgoingsView from "./portal/PortalOutgoingsView";
import PortalSalariesView from "./portal/PortalSalariesView";
import PortalNBToFindView from "./portal/PortalNBToFindView";
import BudgetView from "./portal/BudgetView";
import { subscribeClientDataChanged, doesSyncEventMatchClient } from "../utils/clientDataSync";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";

const VIEWS_STALE_AFTER_MS = 45000;
const SWR_FOLLOWUP_DELAY_MS = 1500;

const TABS = [
  { id: "fyPerformance", label: "FY performance" },
  { id: "cashflow", label: "Cashflow forecast" },
  { id: "contractors", label: "Contractors" },
  { id: "expenses", label: "Expenses" },
  { id: "salaries", label: "Salaries" },
  { id: "dividends", label: "Dividends" },
  { id: "nbToFind", label: "New business to find" },
  { id: "budgetOverview", label: "Budget overview" },
];

export default function ViewsScreen({
  allClients,
  styles,
  isAdmin: propIsAdmin,
  managedClient,
  onClearManagedClient,
  activeTab: propActiveTab,
  onSelectTab,
  initialClient,
  onSelectClient,
}) {
  const { user } = useAuth();
  const isAdmin = propIsAdmin !== undefined ? propIsAdmin : (!user?.isReadOnly && !!(user?.isAdmin || user?.role === "Admin"));
  const { getCachedClientData, setCachedClientData, invalidateCachedClientData, getInFlightPrefetch, resolveClientCacheKey } = useAppGlobals();
  const getClientId = useCallback(
    (c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()),
    [resolveClientCacheKey]
  );

  const [selectedClient, setSelectedClient] = useState(() => {
    const target = managedClient || initialClient;
    if (target) {
      return (allClients || []).find((c) => c.clientName?.toLowerCase() === target.clientName?.toLowerCase()) || target;
    }
    return null;
  });
  const [internalActiveTab, setInternalActiveTab] = useState("fyPerformance");
  const activeTab = propActiveTab || internalActiveTab;
  const setActiveTab = (tabId) => {
    setInternalActiveTab(tabId);
    onSelectTab?.(tabId);
  };
  const activeTabLabel = TABS.find((t) => t.id === activeTab)?.label || "Client views";

  // Data Caches by clientId
  const [payloadCache, setPayloadCache] = useState({});
  const [perfCache, setPerfCache] = useState({});
  const [cashCache, setCashCache] = useState({});
  const [keyDataCache, setKeyDataCache] = useState({});
  const [budgetCache, setBudgetCache] = useState({});
  const [directCostsCache, setDirectCostsCache] = useState({});
  const cacheRef = useRef({
    payload: {},
    perf: {},
    cash: {},
    keyData: {},
    budget: {},
    directCosts: {},
  });
  const cacheMetaRef = useRef({
    payload: {},
    perf: {},
    cash: {},
    keyData: {},
    budget: {},
    directCosts: {},
  });
  const pendingCrossTabSyncRef = useRef(false);
  const swrFollowUpTimersRef = useRef({});
  const selectedClientRef = useRef(selectedClient);
  selectedClientRef.current = selectedClient;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;

  const clearAllSwrTimers = useCallback(() => {
    const timers = swrFollowUpTimersRef.current || {};
    for (const k of Object.keys(timers)) {
      if (timers[k]) clearTimeout(timers[k]);
      delete timers[k];
    }
  }, []);

  useEffect(() => {
    return () => {
      clearAllSwrTimers();
    };
  }, [clearAllSwrTimers]);

  const scheduleViewsSwrFollowUp = useCallback((bucket, cid, client, fetcherFn) => {
    if (!bucket || !cid || !client || typeof fetcherFn !== "function") return;
    const tKey = `${bucket}:${cid}`;
    if (swrFollowUpTimersRef.current[tKey]) {
      clearTimeout(swrFollowUpTimersRef.current[tKey]);
    }
    swrFollowUpTimersRef.current[tKey] = setTimeout(() => {
      delete swrFollowUpTimersRef.current[tKey];
      if (getClientId(selectedClientRef.current) !== cid) return;
      fetcherFn(client, false, true, { forceNetwork: true, isSwrFollowUp: true });
    }, SWR_FOLLOWUP_DELAY_MS);
  }, [getClientId]);

  // Loading States
  const [loadingPayload, setLoadingPayload] = useState(false);
  const [loadingPerf, setLoadingPerf] = useState(false);
  const [loadingCash, setLoadingCash] = useState(false);
  const [loadingKeyData, setLoadingKeyData] = useState(false);
  const [loadingBudget, setLoadingBudget] = useState(false);
  const [loadingDirectCosts, setLoadingDirectCosts] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);

  // Error States
  const [payloadError, setPayloadError] = useState(null);
  const [perfError, setPerfError] = useState(null);
  const [cashError, setCashError] = useState(null);
  const [keyDataError, setKeyDataError] = useState(null);
  const [budgetError, setBudgetError] = useState(null);
  const [directCostsError, setDirectCostsError] = useState(null);

  // Auto-select managedClient or initialClient when active
  useEffect(() => {
    const target = managedClient || initialClient;
    if (target) {
      const match = (allClients || []).find((c) => c.clientName?.toLowerCase() === target.clientName?.toLowerCase()) || target;
      setSelectedClient(match);
    }
  }, [managedClient, initialClient, allClients]);

  const handleBackToClients = () => {
    if (managedClient && onClearManagedClient) {
      onClearManagedClient();
    } else {
      setSelectedClient(null);
      onSelectClient?.(null);
      if (typeof window !== "undefined") {
        sessionStorage.removeItem("pma_views_client");
      }
    }
  };

  const handleSelectClient = (client) => {
    setSelectedClient(client);
    onSelectClient?.(client);
    if (client && typeof window !== "undefined") {
      sessionStorage.setItem("pma_views_client", client.clientName);
    }
  };

  // --- API DATA FETCHERS ---
  const fetchPayload = useCallback(async (client, bypassCache = false, silent = false, options = {}) => {
    const cid = getClientId(client);
    if (!cid) return;

    const forceNetwork = Boolean(options?.forceNetwork);
    const localCached = !bypassCache ? cacheRef.current.payload[cid] : null;
    const localTs = cacheMetaRef.current.payload[cid] || 0;
    const localFresh = Boolean(localCached && localTs > 0 && Date.now() - localTs < VIEWS_STALE_AFTER_MS);
    if (!forceNetwork && localFresh) {
      setPayloadCache((prev) => (prev[cid] === localCached ? prev : { ...prev, [cid]: localCached }));
      if (!silent) setLoadingPayload(false);
      return localCached;
    }

    const globalEntry = !bypassCache ? getCachedClientData(cid, "portal_payload", VIEWS_STALE_AFTER_MS) : null;
    if (!forceNetwork && globalEntry && !globalEntry.isStale) {
      cacheRef.current.payload[cid] = globalEntry.data;
      cacheMetaRef.current.payload[cid] = globalEntry.timestamp || Date.now();
      setPayloadCache((prev) => (prev[cid] === globalEntry.data ? prev : { ...prev, [cid]: globalEntry.data }));
      if (!silent) setLoadingPayload(false);
      return globalEntry.data;
    }

    const staleSeed = localCached || globalEntry?.data || null;
    if (staleSeed) {
      cacheRef.current.payload[cid] = staleSeed;
      setPayloadCache((prev) => (prev[cid] === staleSeed ? prev : { ...prev, [cid]: staleSeed }));
    }
    const effectiveSilent = Boolean(silent || staleSeed);

    if (!effectiveSilent) {
      setLoadingPayload(true);
      setPayloadError(null);
    }

    if (!bypassCache && !forceNetwork && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`portal_payload_${cid}`);
      if (inFlight) {
        try {
          await inFlight;
          const fresh = getCachedClientData(cid, "portal_payload", VIEWS_STALE_AFTER_MS);
          if (fresh && !fresh.isStale) {
            cacheRef.current.payload[cid] = fresh.data;
            cacheMetaRef.current.payload[cid] = fresh.timestamp || Date.now();
            setPayloadCache((prev) => (prev[cid] === fresh.data ? prev : { ...prev, [cid]: fresh.data }));
            if (!effectiveSilent) setLoadingPayload(false);
            return fresh.data;
          }
        } catch { }
      }
    }

    try {
      const url = `/api/portal/payload?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? `&bypassCache=true&_t=${Date.now()}` : ""}`;
      const res = await fetch(url);
      const data = await res.json();
      if (data.success && data.payload) {
        cacheRef.current.payload[cid] = data.payload;
        setCachedClientData(cid, "portal_payload", data.payload);
        setPayloadCache((prev) => ({ ...prev, [cid]: data.payload }));
        if (data.staleRevalidating && !bypassCache && !options?.isSwrFollowUp) {
          cacheMetaRef.current.payload[cid] = 0;
          scheduleViewsSwrFollowUp("payload", cid, client, fetchPayload);
        } else {
          cacheMetaRef.current.payload[cid] = Date.now();
        }
        return data.payload;
      }
    } catch (err) {
      console.error("Payload fetch error:", err);
      if (!effectiveSilent) setPayloadError(err.message || "Failed to load client payload");
    } finally {
      if (!effectiveSilent) setLoadingPayload(false);
    }
  }, [getClientId, getCachedClientData, setCachedClientData, getInFlightPrefetch, scheduleViewsSwrFollowUp]);

  const fetchPerformance = useCallback(async (client, bypassCache = false, silent = false, options = {}) => {
    const cid = getClientId(client);
    if (!cid) return;

    const forceNetwork = Boolean(options?.forceNetwork);
    const localCached = !bypassCache ? cacheRef.current.perf[cid] : null;
    const localTs = cacheMetaRef.current.perf[cid] || 0;
    const localFresh = Boolean(localCached && localTs > 0 && Date.now() - localTs < VIEWS_STALE_AFTER_MS);
    if (!forceNetwork && localFresh) {
      setPerfCache((prev) => (prev[cid] === localCached ? prev : { ...prev, [cid]: localCached }));
      if (!silent) setLoadingPerf(false);
      return localCached;
    }

    const globalEntry = !bypassCache ? getCachedClientData(cid, "portal_perf", VIEWS_STALE_AFTER_MS) : null;
    if (!forceNetwork && globalEntry && !globalEntry.isStale) {
      cacheRef.current.perf[cid] = globalEntry.data;
      cacheMetaRef.current.perf[cid] = globalEntry.timestamp || Date.now();
      setPerfCache((prev) => (prev[cid] === globalEntry.data ? prev : { ...prev, [cid]: globalEntry.data }));
      if (!silent) setLoadingPerf(false);
      return globalEntry.data;
    }

    const staleSeed = localCached || globalEntry?.data || null;
    if (staleSeed) {
      cacheRef.current.perf[cid] = staleSeed;
      setPerfCache((prev) => (prev[cid] === staleSeed ? prev : { ...prev, [cid]: staleSeed }));
    }
    const effectiveSilent = Boolean(silent || staleSeed);

    if (!effectiveSilent) {
      setLoadingPerf(true);
      setPerfError(null);
    }

    if (!bypassCache && !forceNetwork && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`portal_perf_${cid}`);
      if (inFlight) {
        try {
          await inFlight;
          const fresh = getCachedClientData(cid, "portal_perf", VIEWS_STALE_AFTER_MS);
          if (fresh && !fresh.isStale) {
            cacheRef.current.perf[cid] = fresh.data;
            cacheMetaRef.current.perf[cid] = fresh.timestamp || Date.now();
            setPerfCache((prev) => (prev[cid] === fresh.data ? prev : { ...prev, [cid]: fresh.data }));
            if (!effectiveSilent) setLoadingPerf(false);
            return fresh.data;
          }
        } catch { }
      }
    }

    try {
      const url = `/api/portal/performance?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? `&bypassCache=true&_t=${Date.now()}` : ""}`;
      const res = await fetch(url);
      const data = await res.json();
      if (data.success && data.data) {
        cacheRef.current.perf[cid] = data.data;
        setCachedClientData(cid, "portal_perf", data.data);
        setPerfCache((prev) => ({ ...prev, [cid]: data.data }));
        if (data.staleRevalidating && !bypassCache && !options?.isSwrFollowUp) {
          cacheMetaRef.current.perf[cid] = 0;
          scheduleViewsSwrFollowUp("perf", cid, client, fetchPerformance);
        } else {
          cacheMetaRef.current.perf[cid] = Date.now();
        }
        return data.data;
      } else if (!effectiveSilent) {
        throw new Error(data.error || "Failed to load performance data");
      }
    } catch (err) {
      console.error("Performance fetch error:", err);
      if (!effectiveSilent) setPerfError(err.message || "Failed to load performance data");
    } finally {
      if (!effectiveSilent) setLoadingPerf(false);
    }
  }, [getClientId, getCachedClientData, setCachedClientData, getInFlightPrefetch, scheduleViewsSwrFollowUp]);

  const fetchCashflow = useCallback(async (client, bypassCache = false, silent = false, options = {}) => {
    const cid = getClientId(client);
    if (!cid) return;

    const forceNetwork = Boolean(options?.forceNetwork);
    const localCached = !bypassCache ? cacheRef.current.cash[cid] : null;
    const localTs = cacheMetaRef.current.cash[cid] || 0;
    const localFresh = Boolean(localCached && localTs > 0 && Date.now() - localTs < VIEWS_STALE_AFTER_MS);
    if (!forceNetwork && localFresh) {
      setCashCache((prev) => (prev[cid] === localCached ? prev : { ...prev, [cid]: localCached }));
      if (!silent) setLoadingCash(false);
      return localCached;
    }

    const globalEntry = !bypassCache ? getCachedClientData(cid, "portal_cash", VIEWS_STALE_AFTER_MS) : null;
    if (!forceNetwork && globalEntry && !globalEntry.isStale) {
      cacheRef.current.cash[cid] = globalEntry.data;
      cacheMetaRef.current.cash[cid] = globalEntry.timestamp || Date.now();
      setCashCache((prev) => (prev[cid] === globalEntry.data ? prev : { ...prev, [cid]: globalEntry.data }));
      if (!silent) setLoadingCash(false);
      return globalEntry.data;
    }

    const staleSeed = localCached || globalEntry?.data || null;
    if (staleSeed) {
      cacheRef.current.cash[cid] = staleSeed;
      setCashCache((prev) => (prev[cid] === staleSeed ? prev : { ...prev, [cid]: staleSeed }));
    }
    const effectiveSilent = Boolean(silent || staleSeed);

    if (!effectiveSilent) {
      setLoadingCash(true);
      setCashError(null);
    }

    if (!bypassCache && !forceNetwork && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`portal_cash_${cid}`);
      if (inFlight) {
        try {
          await inFlight;
          const fresh = getCachedClientData(cid, "portal_cash", VIEWS_STALE_AFTER_MS);
          if (fresh && !fresh.isStale) {
            cacheRef.current.cash[cid] = fresh.data;
            cacheMetaRef.current.cash[cid] = fresh.timestamp || Date.now();
            setCashCache((prev) => (prev[cid] === fresh.data ? prev : { ...prev, [cid]: fresh.data }));
            if (!effectiveSilent) setLoadingCash(false);
            return fresh.data;
          }
        } catch { }
      }
    }

    try {
      const url = `/api/portal/cash?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? `&bypassCache=true&_t=${Date.now()}` : ""}`;
      const res = await fetch(url);
      const data = await res.json();
      if (data.success && data.data) {
        cacheRef.current.cash[cid] = data.data;
        setCachedClientData(cid, "portal_cash", data.data);
        setCashCache((prev) => ({ ...prev, [cid]: data.data }));
        if (data.staleRevalidating && !bypassCache && !options?.isSwrFollowUp) {
          cacheMetaRef.current.cash[cid] = 0;
          scheduleViewsSwrFollowUp("cash", cid, client, fetchCashflow);
        } else {
          cacheMetaRef.current.cash[cid] = Date.now();
        }
        return data.data;
      } else if (!effectiveSilent) {
        throw new Error(data.error || "Failed to load cashflow data");
      }
    } catch (err) {
      console.error("Cashflow fetch error:", err);
      if (!effectiveSilent) setCashError(err.message || "Failed to load cashflow data");
    } finally {
      if (!effectiveSilent) setLoadingCash(false);
    }
  }, [getClientId, getCachedClientData, setCachedClientData, getInFlightPrefetch, scheduleViewsSwrFollowUp]);

  const fetchKeyData = useCallback(async (client, bypassCache = false, silent = false, options = {}) => {
    const cid = getClientId(client);
    if (!cid) return;

    const forceNetwork = Boolean(options?.forceNetwork);
    const localCached = !bypassCache ? cacheRef.current.keyData[cid] : null;
    const localTs = cacheMetaRef.current.keyData[cid] || 0;
    const localFresh = Boolean(localCached && localTs > 0 && Date.now() - localTs < VIEWS_STALE_AFTER_MS);
    if (!forceNetwork && localFresh) {
      setKeyDataCache((prev) => (prev[cid] === localCached ? prev : { ...prev, [cid]: localCached }));
      if (!silent) setLoadingKeyData(false);
      return localCached;
    }

    const globalEntry = !bypassCache ? getCachedClientData(cid, "portal_key_data", VIEWS_STALE_AFTER_MS) : null;
    if (!forceNetwork && globalEntry && !globalEntry.isStale) {
      cacheRef.current.keyData[cid] = globalEntry.data;
      cacheMetaRef.current.keyData[cid] = globalEntry.timestamp || Date.now();
      setKeyDataCache((prev) => (prev[cid] === globalEntry.data ? prev : { ...prev, [cid]: globalEntry.data }));
      if (!silent) setLoadingKeyData(false);
      return globalEntry.data;
    }

    const staleSeed = localCached || globalEntry?.data || null;
    if (staleSeed) {
      cacheRef.current.keyData[cid] = staleSeed;
      setKeyDataCache((prev) => (prev[cid] === staleSeed ? prev : { ...prev, [cid]: staleSeed }));
    }
    const effectiveSilent = Boolean(silent || staleSeed);

    if (!effectiveSilent) {
      setLoadingKeyData(true);
      setKeyDataError(null);
    }

    if (!bypassCache && !forceNetwork && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`portal_key_${cid}`);
      if (inFlight) {
        try {
          await inFlight;
          const fresh = getCachedClientData(cid, "portal_key_data", VIEWS_STALE_AFTER_MS);
          if (fresh && !fresh.isStale) {
            cacheRef.current.keyData[cid] = fresh.data;
            cacheMetaRef.current.keyData[cid] = fresh.timestamp || Date.now();
            setKeyDataCache((prev) => (prev[cid] === fresh.data ? prev : { ...prev, [cid]: fresh.data }));
            if (!effectiveSilent) setLoadingKeyData(false);
            return fresh.data;
          }
        } catch { }
      }
    }

    try {
      const url = `/api/portal/key-data?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? `&bypassCache=true&_t=${Date.now()}` : ""}`;
      const res = await fetch(url);
      const data = await res.json();
      if (data.success && data.data) {
        cacheRef.current.keyData[cid] = data.data;
        setCachedClientData(cid, "portal_key_data", data.data);
        setKeyDataCache((prev) => ({ ...prev, [cid]: data.data }));
        if (data.staleRevalidating && !bypassCache && !options?.isSwrFollowUp) {
          cacheMetaRef.current.keyData[cid] = 0;
          scheduleViewsSwrFollowUp("keyData", cid, client, fetchKeyData);
        } else {
          cacheMetaRef.current.keyData[cid] = Date.now();
        }
        return data.data;
      } else if (!effectiveSilent) {
        throw new Error(data.error || "Failed to load key data");
      }
    } catch (err) {
      console.error("Key data fetch error:", err);
      if (!effectiveSilent) setKeyDataError(err.message || "Failed to load key data");
    } finally {
      if (!effectiveSilent) setLoadingKeyData(false);
    }
  }, [getClientId, getCachedClientData, setCachedClientData, getInFlightPrefetch, scheduleViewsSwrFollowUp]);

  const fetchBudget = useCallback(async (client, bypassCache = false, silent = false, options = {}) => {
    const cid = getClientId(client);
    if (!cid) return;

    const forceNetwork = Boolean(options?.forceNetwork);
    const localCached = !bypassCache ? cacheRef.current.budget[cid] : null;
    const localTs = cacheMetaRef.current.budget[cid] || 0;
    const localFresh = Boolean(localCached && localTs > 0 && Date.now() - localTs < VIEWS_STALE_AFTER_MS);
    if (!forceNetwork && localFresh) {
      setBudgetCache((prev) => (prev[cid] === localCached ? prev : { ...prev, [cid]: localCached }));
      if (!silent) setLoadingBudget(false);
      return localCached;
    }

    const globalEntry = !bypassCache ? getCachedClientData(cid, "portal_budget", VIEWS_STALE_AFTER_MS) : null;
    if (!forceNetwork && globalEntry && !globalEntry.isStale) {
      cacheRef.current.budget[cid] = globalEntry.data;
      cacheMetaRef.current.budget[cid] = globalEntry.timestamp || Date.now();
      setBudgetCache((prev) => (prev[cid] === globalEntry.data ? prev : { ...prev, [cid]: globalEntry.data }));
      if (!silent) setLoadingBudget(false);
      return globalEntry.data;
    }

    const staleSeed = localCached || globalEntry?.data || null;
    if (staleSeed) {
      cacheRef.current.budget[cid] = staleSeed;
      setBudgetCache((prev) => (prev[cid] === staleSeed ? prev : { ...prev, [cid]: staleSeed }));
    }
    const effectiveSilent = Boolean(silent || staleSeed);

    if (!effectiveSilent) {
      setLoadingBudget(true);
      setBudgetError(null);
    }

    if (!bypassCache && !forceNetwork && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`portal_budget_${cid}`);
      if (inFlight) {
        try {
          await inFlight;
          const fresh = getCachedClientData(cid, "portal_budget", VIEWS_STALE_AFTER_MS);
          if (fresh && !fresh.isStale) {
            cacheRef.current.budget[cid] = fresh.data;
            cacheMetaRef.current.budget[cid] = fresh.timestamp || Date.now();
            setBudgetCache((prev) => (prev[cid] === fresh.data ? prev : { ...prev, [cid]: fresh.data }));
            if (!effectiveSilent) setLoadingBudget(false);
            return fresh.data;
          }
        } catch { }
      }
    }
    try {
      const url = `/api/portal/budget?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? `&bypassCache=true&_t=${Date.now()}` : ""}`;
      const res = await fetch(url);
      const data = await res.json();
      if (data.success && data.data) {
        cacheRef.current.budget[cid] = data.data;
        setCachedClientData(cid, "portal_budget", data.data);
        setBudgetCache((prev) => ({ ...prev, [cid]: data.data }));
        if (data.staleRevalidating && !bypassCache && !options?.isSwrFollowUp) {
          cacheMetaRef.current.budget[cid] = 0;
          scheduleViewsSwrFollowUp("budget", cid, client, fetchBudget);
        } else {
          cacheMetaRef.current.budget[cid] = Date.now();
        }
        return data.data;
      } else if (!effectiveSilent) {
        throw new Error(data.error || "Failed to load budget data");
      }
    } catch (err) {
      console.error("Budget fetch error:", err);
      if (!effectiveSilent) setBudgetError(err.message || "Failed to load budget data");
    } finally {
      if (!effectiveSilent) setLoadingBudget(false);
    }
  }, [getClientId, getCachedClientData, setCachedClientData, getInFlightPrefetch, scheduleViewsSwrFollowUp]);

  const fetchDirectCosts = useCallback(async (client, bypassCache = false, silent = false, options = {}) => {
    const cid = getClientId(client);
    if (!cid) return;

    const forceNetwork = Boolean(options?.forceNetwork);
    const localCached = !bypassCache ? cacheRef.current.directCosts[cid] : null;
    const localTs = cacheMetaRef.current.directCosts[cid] || 0;
    const localFresh = Boolean(localCached && localTs > 0 && Date.now() - localTs < VIEWS_STALE_AFTER_MS);
    if (!forceNetwork && localFresh) {
      setDirectCostsCache((prev) => (prev[cid] === localCached ? prev : { ...prev, [cid]: localCached }));
      if (!silent) setLoadingDirectCosts(false);
      return localCached;
    }

    if (localCached) {
      setDirectCostsCache((prev) => (prev[cid] === localCached ? prev : { ...prev, [cid]: localCached }));
    }
    const effectiveSilent = Boolean(silent || localCached);

    if (!effectiveSilent) {
      setLoadingDirectCosts(true);
      setDirectCostsError(null);
    }

    try {
      const url = `/api/portal/direct-costs?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? `&bypassCache=true&_t=${Date.now()}` : ""}`;
      const res = await fetch(url);
      const data = await res.json();
      if (data.success && data.data) {
        cacheRef.current.directCosts[cid] = data.data;
        setDirectCostsCache((prev) => ({ ...prev, [cid]: data.data }));
        if (data.staleRevalidating && !bypassCache && !options?.isSwrFollowUp) {
          cacheMetaRef.current.directCosts[cid] = 0;
          scheduleViewsSwrFollowUp("directCosts", cid, client, fetchDirectCosts);
        } else {
          cacheMetaRef.current.directCosts[cid] = Date.now();
        }
        return data.data;
      } else if (!effectiveSilent) {
        throw new Error(data.error || "Failed to load direct costs");
      }
    } catch (err) {
      console.error("Direct costs fetch error:", err);
      if (!effectiveSilent) setDirectCostsError(err.message || "Failed to load direct costs");
    } finally {
      if (!effectiveSilent) setLoadingDirectCosts(false);
    }
  }, [getClientId, scheduleViewsSwrFollowUp]);

  // Load needed data based on active tab and selected client
  useEffect(() => {
    if (!getClientId(selectedClient)) return;

    // Always fetch payload for currency symbol & settings
    fetchPayload(selectedClient);

    if (activeTab === "fyPerformance") {
      fetchPerformance(selectedClient);
      fetchKeyData(selectedClient);
    } else if (activeTab === "cashflow") {
      fetchCashflow(selectedClient);
      fetchKeyData(selectedClient);
    } else if (activeTab === "budgetOverview") {
      fetchBudget(selectedClient);
      fetchPerformance(selectedClient);
      fetchKeyData(selectedClient);
    } else if (
      ["contractors", "expenses", "salaries", "dividends", "nbToFind"].includes(activeTab)
    ) {
      fetchKeyData(selectedClient);
      if (activeTab === "nbToFind") {
        fetchPerformance(selectedClient);
      }
      if (activeTab === "contractors") {
        fetchDirectCosts(selectedClient);
      }
    }
  }, [selectedClient, activeTab, getClientId, fetchPayload, fetchPerformance, fetchCashflow, fetchKeyData, fetchBudget, fetchDirectCosts]);

  const invalidateLocalClientMeta = useCallback((cid) => {
    if (!cid) return;
    for (const bucket of Object.keys(cacheMetaRef.current)) {
      if (cacheMetaRef.current[bucket]) {
        cacheMetaRef.current[bucket][cid] = 0;
      }
    }
  }, []);

  const handleRefreshCurrentView = useCallback(async (tabOverride, { silent = false, serverBypass = true } = {}) => {
    const client = selectedClientRef.current;
    if (!client) return;
    const cid = getClientId(client);
    const tab = typeof tabOverride === "string" ? tabOverride : activeTabRef.current;
    if (!silent) setIsRefreshing(true);
    if (!silent && serverBypass && cid) {
      invalidateLocalClientMeta(cid);
      invalidateCachedClientData?.(client, "views");
    }
    const minSpin = silent ? Promise.resolve() : new Promise((r) => setTimeout(r, 600));
    const fetchOpts = { forceNetwork: true };
    try {
      const tasks = [minSpin, fetchPayload(client, serverBypass, silent, fetchOpts)];
      if (tab === "fyPerformance") {
        tasks.push(
          fetchPerformance(client, serverBypass, silent, fetchOpts),
          fetchKeyData(client, serverBypass, silent, fetchOpts)
        );
      } else if (tab === "cashflow") {
        tasks.push(
          fetchCashflow(client, serverBypass, silent, fetchOpts),
          fetchKeyData(client, serverBypass, silent, fetchOpts)
        );
      } else if (tab === "budgetOverview") {
        tasks.push(
          fetchBudget(client, serverBypass, silent, fetchOpts),
          fetchPerformance(client, serverBypass, silent, fetchOpts),
          fetchKeyData(client, serverBypass, silent, fetchOpts)
        );
      } else if (["contractors", "expenses", "salaries", "dividends", "nbToFind"].includes(tab)) {
        tasks.push(fetchKeyData(client, serverBypass, silent, fetchOpts));
        if (tab === "nbToFind") {
          tasks.push(fetchPerformance(client, serverBypass, silent, fetchOpts));
        }
        if (tab === "contractors") {
          tasks.push(fetchDirectCosts(client, serverBypass, silent, fetchOpts));
        }
      }
      await Promise.all(tasks);
    } finally {
      if (!silent) setIsRefreshing(false);
    }
  }, [getClientId, invalidateLocalClientMeta, invalidateCachedClientData, fetchPayload, fetchPerformance, fetchCashflow, fetchKeyData, fetchBudget, fetchDirectCosts]);

  useEffect(() => {
    let debounceTimer = null;
    const unsubscribe = subscribeClientDataChanged((event) => {
      const activeClient = selectedClientRef.current;
      const cid = getClientId(activeClient);
      if (!cid || !doesSyncEventMatchClient(event, { clientId: cid, clientName: activeClient?.clientName })) {
        return;
      }
      invalidateLocalClientMeta(cid);
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          handleRefreshCurrentView(activeTabRef.current, { silent: true, serverBypass: true });
        }, 250);
      } else {
        pendingCrossTabSyncRef.current = true;
      }
    });
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubscribe();
    };
  }, [getClientId, invalidateLocalClientMeta, handleRefreshCurrentView]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const handleCrossTabResume = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (!pendingCrossTabSyncRef.current) return;
      pendingCrossTabSyncRef.current = false;
      handleRefreshCurrentView(activeTabRef.current, { silent: true, serverBypass: true });
    };
    window.addEventListener("focus", handleCrossTabResume);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleCrossTabResume);
    }
    return () => {
      window.removeEventListener("focus", handleCrossTabResume);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleCrossTabResume);
      }
    };
  }, [handleRefreshCurrentView]);

  useFocusRevalidate({
    enabled: Boolean(getClientId(selectedClient)),
    resetKey: `${getClientId(selectedClient)}_${activeTab}`,
    canRevalidate: () => !isRefreshing && !loadingPayload && !loadingPerf && !loadingCash && !loadingKeyData && !loadingBudget && !loadingDirectCosts,
    onRevalidate: () => {
      pendingCrossTabSyncRef.current = false;
      handleRefreshCurrentView(activeTab, { silent: true, serverBypass: false });
    },
  });

  const cid = getClientId(selectedClient);
  const payload = cid ? (payloadCache[cid] || getCachedClientData(cid, "portal_payload")?.data) : null;
  const perfData = cid ? (perfCache[cid] || getCachedClientData(cid, "portal_perf")?.data) : null;
  const cashData = cid ? (cashCache[cid] || getCachedClientData(cid, "portal_cash")?.data) : null;
  const keyData = cid ? (keyDataCache[cid] || getCachedClientData(cid, "portal_key_data")?.data) : null;
  const budgetData = cid ? (budgetCache[cid] || getCachedClientData(cid, "portal_budget")?.data) : null;
  const directCostsData = cid ? (directCostsCache[cid] || null) : null;

  const isPassThroughMode = Boolean(
    payload?.clientInfo?.mode === "Income" ||
    payload?.mode === "Income" ||
    String(
      payload?.clientInfo?.directCostsMode ||
      payload?.directCostsMode ||
      directCostsData?.directCostsMode ||
      "Contractors"
    ).toLowerCase().includes("pass")
  );

  const rawSymbol =
    payload?.clientInfo?.currencySymbol ||
    payload?.currencySymbol ||
    keyData?.currencySymbol ||
    perfData?.currencySymbol ||
    selectedClient?.currencySymbol ||
    "£";
  const currencySymbol =
    rawSymbol === "EUR" ? "€" : rawSymbol === "GBP" ? "£" : rawSymbol === "USD" ? "$" : rawSymbol;

  const thousandsSeparator =
    payload?.clientInfo?.thousandsSeparator ||
    payload?.thousandsSeparator ||
    keyData?.thousandsSeparator ||
    perfData?.thousandsSeparator ||
    selectedClient?.thousandsSeparator ||
    (currencySymbol === "€" ? "." : ",");

  const isCurrentViewLoading =
    activeTab === "fyPerformance"
      ? (loadingPerf && !perfData) || (loadingPayload && !payload)
      : activeTab === "cashflow"
        ? (loadingCash && !cashData) || (loadingPayload && !payload)
        : activeTab === "budgetOverview"
          ? ((loadingBudget && !budgetData) || (loadingPerf && !perfData) || (loadingPayload && !payload))
          : ((loadingKeyData && !keyData) || (loadingPayload && !payload));

  const showExpansionBreakdowns =
    (perfData?.showExpansionBreakdowns ??
      cashData?.showExpansionBreakdowns ??
      keyData?.showExpansionBreakdowns) !== false;

  return (
    <div className="pma-page-container" style={{ width: "100%", maxWidth: "100%", margin: "0 auto", padding: "20px 32px 60px", boxSizing: "border-box", fontFamily: "var(--font-pulse-sans)" }}>
      {/* Top Header & Client Chooser Bar */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: "20px",
          flexWrap: "wrap",
          gap: "14px",
          background: "#ffffff",
          padding: "16px 20px",
          borderRadius: "8px",
          border: "1px solid #e2e8f0",
          boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
          {selectedClient && !managedClient && (allClients || []).length > 1 && (
            <button
              type="button"
              onClick={handleBackToClients}
              style={{
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                cursor: "pointer",
                padding: "6px 12px",
                fontSize: "16px",
                color: "#475569",
                lineHeight: 1,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                transition: "all 0.15s ease",
                boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = "#f1f5f9";
                e.currentTarget.style.borderColor = "#94a3b8";
                e.currentTarget.style.color = "#0f172a";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = "#ffffff";
                e.currentTarget.style.borderColor = "#cbd5e1";
                e.currentTarget.style.color = "#475569";
              }}
              title="Back to client list"
            >
              ←
            </button>
          )}
          <div>
            <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#1e293b", display: "flex", alignItems: "center", gap: "8px" }}>
              <span>{activeTabLabel}</span>
            </h1>
            {selectedClient && (
              <div style={{ margin: "3px 0 0", fontSize: "14px", fontWeight: 600, color: "#0047AB" }}>
                {selectedClient.clientName}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Client Selection Screen (when no client chosen) */}
      {!selectedClient && (
        <EditClientSelector
          clients={allClients || []}
          loading={(allClients || []).length === 0}
          onSelectClient={(c) => handleSelectClient(c)}
          title="Select a client to view their dashboard:"
        />
      )}

      {/* Main Container Area */}
      {selectedClient && (
        <div style={{ background: "#ffffff", borderRadius: "12px", border: "1px solid #e2e8f0", boxShadow: "0 2px 8px rgba(0,0,0,0.04)", overflow: "visible" }}>
          {/* View Content Display */}
          <div className="pma-views-content-inner">
            {(() => {
              const tabRefreshFailure = {
                fyPerformance: { hasData: Boolean(perfData), isLoading: loadingPerf || loadingKeyData || isRefreshing, error: perfError || keyDataError },
                cashflow: { hasData: Boolean(cashData), isLoading: loadingCash || loadingKeyData || isRefreshing, error: cashError || keyDataError },
                budgetOverview: { hasData: Boolean(budgetData), isLoading: loadingBudget || loadingPerf || isRefreshing, error: budgetError || perfError },
                contractors: { hasData: Boolean(keyData), isLoading: loadingKeyData || loadingDirectCosts || isRefreshing, error: keyDataError || directCostsError },
                expenses: { hasData: Boolean(keyData), isLoading: loadingKeyData || isRefreshing, error: keyDataError },
                salaries: { hasData: Boolean(keyData), isLoading: loadingKeyData || isRefreshing, error: keyDataError },
                dividends: { hasData: Boolean(keyData), isLoading: loadingKeyData || isRefreshing, error: keyDataError },
                nbToFind: { hasData: Boolean(keyData), isLoading: loadingKeyData || loadingPerf || isRefreshing, error: keyDataError || perfError },
              }[activeTab];
              if (!tabRefreshFailure || !tabRefreshFailure.hasData || !tabRefreshFailure.error || tabRefreshFailure.isLoading) {
                return null;
              }
              const cleanErr = isAdmin ? String(tabRefreshFailure.error) : sanitizeSpreadsheetTerms(String(tabRefreshFailure.error));
              return (
                <div
                  role="alert"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "12px",
                    flexWrap: "wrap",
                    padding: "10px 14px",
                    marginBottom: "12px",
                    borderRadius: "8px",
                    background: "#fef2f2",
                    border: "1px solid #fecaca",
                    color: "#991b1b",
                    fontSize: "0.875rem",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0, flex: "1 1 260px" }}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true">
                      <circle cx="12" cy="12" r="10" />
                      <line x1="12" y1="8" x2="12" y2="12" />
                      <line x1="12" y1="16" x2="12.01" y2="16" />
                    </svg>
                    <span style={{ lineHeight: 1.4 }}>
                      <strong>Unable to refresh latest figures</strong> — showing previously loaded data ({cleanErr}).
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleRefreshCurrentView(activeTab)}
                    style={{
                      background: "#ffffff",
                      color: "#991b1b",
                      border: "1px solid #fca5a5",
                      borderRadius: "6px",
                      padding: "5px 12px",
                      fontSize: "0.8125rem",
                      fontWeight: 600,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    Try again
                  </button>
                </div>
              );
            })()}
            {activeTab === "fyPerformance" && (
              <PerformanceFYView
                key={cid || "fyPerformance"}
                clientName={selectedClient.clientName || "Client"}
                data={perfData}
                keyData={keyData}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                isLoading={loadingPerf || loadingKeyData || isRefreshing}
                error={perfError}
                onRefresh={() => handleRefreshCurrentView("fyPerformance")}
                isSenior={false}
                showExpansionBreakdowns={showExpansionBreakdowns}
                showKpis={false}
              />
            )}

            {activeTab === "cashflow" && (
              <CashflowView
                key={cid || "cashflow"}
                clientName={selectedClient.clientName || "Client"}
                data={cashData}
                keyData={keyData}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                isLoading={loadingCash || loadingKeyData || isRefreshing}
                error={cashError}
                onRefresh={() => handleRefreshCurrentView("cashflow")}
                isSenior={false}
                showExpansionBreakdowns={showExpansionBreakdowns}
                showKpis={false}
              />
            )}

            {activeTab === "contractors" && (
              <PortalOutgoingsView
                key={`${cid}_contractors`}
                category="contractors"
                clientName={selectedClient.clientName || "Client"}
                clientId={cid}
                data={keyData}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                isLoading={loadingKeyData || isRefreshing}
                error={keyDataError}
                onRefresh={() => handleRefreshCurrentView("contractors")}
                directCostsData={directCostsData}
                loadingDirectCosts={loadingDirectCosts || isRefreshing}
                directCostsError={directCostsError}
                onRefreshDirectCosts={() => fetchDirectCosts(selectedClient, true)}
                isPassThroughMode={isPassThroughMode}
                isReadOnly={Boolean(user?.isReadOnly)}
                isAdmin={Boolean(isAdmin)}
                showKpis={false}
              />
            )}

            {activeTab === "expenses" && (
              <PortalOutgoingsView
                key={`${cid}_expenses`}
                category="expenses"
                clientName={selectedClient.clientName || "Client"}
                clientId={cid}
                data={keyData}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                isLoading={loadingKeyData || isRefreshing}
                error={keyDataError}
                onRefresh={() => handleRefreshCurrentView("expenses")}
                isReadOnly={Boolean(user?.isReadOnly)}
                isAdmin={Boolean(isAdmin)}
                showKpis={false}
              />
            )}

            {activeTab === "budgetOverview" && (
              <BudgetView
                key={cid || "budgetOverview"}
                clientName={selectedClient.clientName || "Client"}
                data={budgetData}
                allFYData={perfData}
                keyData={keyData}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                isLoading={loadingBudget || loadingPerf || loadingKeyData || isRefreshing}
                error={budgetError || perfError}
                onRefresh={() => handleRefreshCurrentView("budgetOverview")}
                showExpansionBreakdowns={showExpansionBreakdowns}
                showKpis={false}
              />
            )}

            {activeTab === "salaries" && (
              <PortalSalariesView
                key={cid || "salaries"}
                clientName={selectedClient.clientName || "Client"}
                clientId={cid}
                data={keyData}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                isLoading={loadingKeyData || isRefreshing}
                error={keyDataError}
                onRefresh={() => handleRefreshCurrentView("salaries")}
                isReadOnly={Boolean(user?.isReadOnly)}
                showKpis={false}
              />
            )}

            {activeTab === "dividends" && (
              <PortalOutgoingsView
                key={`${cid}_dividends`}
                category="dividends"
                clientName={selectedClient.clientName || "Client"}
                clientId={cid}
                data={keyData}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                isLoading={loadingKeyData || isRefreshing}
                error={keyDataError}
                onRefresh={() => handleRefreshCurrentView("dividends")}
                isReadOnly={Boolean(user?.isReadOnly)}
                isAdmin={Boolean(isAdmin)}
                showKpis={false}
              />
            )}

            {activeTab === "nbToFind" && (
              <PortalNBToFindView
                key={cid || "nbToFind"}
                clientName={selectedClient.clientName || "Client"}
                clientId={cid}
                data={keyData}
                performanceData={perfData}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                isLoading={loadingKeyData || loadingPerf || isRefreshing}
                error={keyDataError || perfError}
                onRefresh={() => handleRefreshCurrentView("nbToFind")}
                isReadOnly={Boolean(user?.isReadOnly)}
                showKpis={false}
              />
            )}
          </div>
        </div>
      )}

      <style jsx>{`
        .pma-views-content-inner {
          padding: 20px 48px;
        }
        @media (orientation: landscape) and (max-width: 1024px) {
          .pma-views-content-inner {
            padding: 20px 40px;
          }
        }
        @media (max-width: 768px) and (orientation: portrait) {
          .pma-views-content-inner {
            padding: 14px;
          }
        }
      `}</style>
    </div>
  );
}
