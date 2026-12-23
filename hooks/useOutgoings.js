import { useState, useRef, useCallback } from "react";
import { useAppGlobals } from "./useAppGlobals";
import { resolveDefaultOutgoingsSubTab } from "../utils/contractorCategoriesHelpers";

export function useOutgoings(assignedAppIds, assignedByClient, setAssignedByClient, setAssignedAppIds, outgoingsPullPendingRef, initialClient = null, options = {}) {
  const { getCachedClientData, setCachedClientData, invalidateCachedClientData, getCacheEpoch, getInFlightPrefetch, resolveClientCacheKey } = useAppGlobals();
  const isModalOverlay = Boolean(options?.isModalOverlay);
  const getClientKey = useCallback(
    (c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()),
    [resolveClientCacheKey]
  );

  const hasValidContractors = (cData) =>
    Boolean(
      cData?.contractors &&
      cData?.months &&
      (cData.contractors.length === 0 || cData.contractors[0]?.deliveryPct !== undefined)
    );

  const initialUrlSubTabRef = useRef(undefined);
  if (initialUrlSubTabRef.current === undefined) {
    let urlSub = null;
    if (!isModalOverlay && typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      const sub = p.get("subtab");
      if (sub === "directCosts" || sub === "contractors") urlSub = sub;
    }
    initialUrlSubTabRef.current = urlSub;
  }

  const initialCid = getClientKey(initialClient);
  const initialCachedGrid = initialCid ? getCachedClientData(initialCid, "outgoings") : null;
  const initialOutgoingsData = hasValidContractors(initialCachedGrid?.data)
    ? {
        ...initialCachedGrid.data,
        clientId: initialCachedGrid.data.clientId || initialCid,
        directCostsMode: initialCachedGrid.data.directCostsMode || initialClient?.directCostsMode || "Contractors",
      }
    : null;

  const [outgoingsData, setOutgoingsData] = useState(() => initialOutgoingsData);
  const [outgoingsLoading, setOutgoingsLoading] = useState(() => {
    if (initialClient) {
      if (!initialCid) return true;
      return !initialOutgoingsData;
    }
    return false;
  });
  const getCurrentMonthIndex = (monthsList = []) => {
    const now = new Date();
    const curIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    return (monthsList || []).findIndex(m => (m.isoMonth || "").startsWith(curIso));
  };

  const computeDefaultMonthOffset = (monthsList = [], windowSize = 7) => {
    const list = monthsList || [];
    const currentIdx = getCurrentMonthIndex(list);
    if (currentIdx < 0) return 0;
    const maxOffset = Math.max(0, list.length - windowSize);
    return Math.max(0, Math.min(maxOffset, currentIdx - 3));
  };

  const activeClientKeyRef = useRef(initialCid);
  const tabResolvedClientKeyRef = useRef(
    initialCid && (initialOutgoingsData || initialUrlSubTabRef.current) ? initialCid : ""
  );
  const userSelectedSubTabClientKeyRef = useRef("");
  const consumedInitialUrlSubTabRef = useRef(Boolean(initialCid && initialUrlSubTabRef.current));

  const [outgoingsClient, setOutgoingsClientState] = useState(initialClient);
  const setOutgoingsClient = useCallback((nextClient) => {
    const nextKey = getClientKey(nextClient);
    if (activeClientKeyRef.current !== nextKey) {
      activeClientKeyRef.current = nextKey;
      tabResolvedClientKeyRef.current = "";
      userSelectedSubTabClientKeyRef.current = "";
    }
    setOutgoingsClientState(nextClient);
  }, [getClientKey]);
  const [outgoingsMonthOffset, setOutgoingsMonthOffset] = useState(() =>
    outgoingsData?.months ? computeDefaultMonthOffset(outgoingsData.months) : 0
  );
  const [outgoingsEditCell, setOutgoingsEditCell] = useState(null);
  const [directCostsEditSlot, setDirectCostsEditSlot] = useState(null);
  const isExpAssignedInSet = (exp, assignedSet) => {
    if (!assignedSet || assignedSet.size === 0) return false;
    const rawId = String(exp?.appId ?? "").trim();
    if (!rawId) return false;
    const cleanId = rawId.replace(/^#/, "");
    return (
      assignedSet.has(exp.appId) ||
      assignedSet.has(rawId) ||
      assignedSet.has(cleanId) ||
      assignedSet.has(cleanId.toLowerCase()) ||
      assignedSet.has(`#${cleanId}`)
    );
  };

  const [outgoingsInbox, setOutgoingsInbox] = useState(() => {
    const cid = resolveClientCacheKey ? resolveClientCacheKey(initialClient) : String(initialClient?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "outgoings_inbox");
      if (cached?.data?.inbox) {
        const serverAssigned = assignedByClient?.[initialClient.clientName] || new Set();
        const currentAssigned = new Set([...(assignedAppIds || []), ...serverAssigned]);
        return cached.data.inbox.filter((exp) => !isExpAssignedInSet(exp, currentAssigned));
      }
    }
    return [];
  });
  const [outgoingsInboxLoading, setOutgoingsInboxLoading] = useState(() => {
    if (initialClient) {
      const cid = resolveClientCacheKey ? resolveClientCacheKey(initialClient) : String(initialClient?.clientId || "").trim();
      if (!cid) return true;
      const cached = getCachedClientData(cid, "outgoings_inbox");
      return !cached?.data?.inbox;
    }
    return false;
  });
  const [outgoingsPlacing, setOutgoingsPlacingState] = useState(null);
  const outgoingsPlacingRef = useRef(null);
  const latestOutgoingsGridReqIdRef = useRef(0);
  const latestOutgoingsInboxReqIdRef = useRef(0);
  const latestDirectCostsJobsReqIdRef = useRef(0);

  const setOutgoingsPlacing = useCallback((val) => {
    outgoingsPlacingRef.current = val;
    setOutgoingsPlacingState(val);
  }, []);

  const [outgoingsEstimate, setOutgoingsEstimate] = useState(null);
  const [outgoingsNewVendor, setOutgoingsNewVendor] = useState(null);
  const [vendorsSubTab, setVendorsSubTabState] = useState(() =>
    resolveDefaultOutgoingsSubTab(initialOutgoingsData, initialUrlSubTabRef.current)
  );
  const setVendorsSubTab = useCallback((nextTab) => {
    const curCid = activeClientKeyRef.current;
    if (curCid) {
      userSelectedSubTabClientKeyRef.current = curCid;
      tabResolvedClientKeyRef.current = curCid;
    }
    consumedInitialUrlSubTabRef.current = true;
    setVendorsSubTabState(nextTab);
  }, []);
  const applyDefaultSubTabForClient = (cid, gridData) => {
    if (!cid || !gridData || !Array.isArray(gridData.contractors)) return;
    if (activeClientKeyRef.current && activeClientKeyRef.current !== cid) return;
    if (userSelectedSubTabClientKeyRef.current === cid) return;
    if (tabResolvedClientKeyRef.current === cid) return;
    const explicitUrlSub = consumedInitialUrlSubTabRef.current ? null : initialUrlSubTabRef.current;
    consumedInitialUrlSubTabRef.current = true;
    tabResolvedClientKeyRef.current = cid;
    setVendorsSubTabState(resolveDefaultOutgoingsSubTab(gridData, explicitUrlSub));
  };
  const [directCostsJobs, setDirectCostsJobs] = useState(() => {
    const cid = resolveClientCacheKey ? resolveClientCacheKey(initialClient) : String(initialClient?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "direct_costs_jobs_active");
      if (cached?.data?.jobs) return cached.data.jobs;
    }
    return null;
  });
  const [directCostsLoading, setDirectCostsLoading] = useState(false);
  const [directCostsShowAll, setDirectCostsShowAll] = useState(false);
  const [directCostsSavingCell, setDirectCostsSavingCell] = useState(null);
  const [outgoingsError, setOutgoingsError] = useState("");

  const loadOutgoings = async (client, bypassCache = false, silent = false, backgroundRefreshInbox = false) => {
    if (!client) return;
    const cid = getClientKey(client);
    const prevCid = getClientKey(outgoingsClient);
    if (prevCid !== cid) {
      setOutgoingsData(null);
      setOutgoingsInbox([]);
      setDirectCostsJobs(null);
      setDirectCostsShowAll(false);
    }
    setOutgoingsClient(client);
    if (!silent) setOutgoingsError("");
    if (!cid) {
      if (!silent) {
        setOutgoingsLoading(true);
        setOutgoingsInboxLoading(true);
      }
      return;
    }

    const gridReqId = ++latestOutgoingsGridReqIdRef.current;
    const inboxReqId = ++latestOutgoingsInboxReqIdRef.current;

    if (bypassCache) {
      if (typeof invalidateCachedClientData === "function") {
        invalidateCachedClientData(cid, "outgoings", { fromBroadcast: true });
        invalidateCachedClientData(cid, "outgoings_inbox", { fromBroadcast: true });
      }
    }

    // Check client cache for grid & inbox (0ms instant render)
    const cachedGrid = (!bypassCache && !silent) ? getCachedClientData(cid, "outgoings") : null;
    const cachedInbox = (!bypassCache && (!silent || backgroundRefreshInbox)) ? getCachedClientData(cid, "outgoings_inbox") : null;

    const hasGridCached = hasValidContractors(cachedGrid?.data);
    const hasInboxCached = Boolean(cachedInbox?.data?.inbox);

    if (hasGridCached) {
      const nextGridData = {
        clientId: cid,
        contractors: cachedGrid.data.contractors,
        contractorCategories: cachedGrid.data.contractorCategories || [],
        months: cachedGrid.data.months,
        directCostsMode: cachedGrid.data.directCostsMode || cachedInbox?.data?.directCostsMode || client?.directCostsMode || "Contractors",
        makingUpCos: cachedGrid.data.makingUpCos || null,
      };
      setOutgoingsData(nextGridData);
      applyDefaultSubTabForClient(cid, nextGridData);
      if (getCurrentMonthIndex(cachedGrid.data.months) >= 0) {
        setOutgoingsMonthOffset(computeDefaultMonthOffset(cachedGrid.data.months));
      }
      if (!silent) setOutgoingsLoading(false);
    } else if (!silent) {
      setOutgoingsLoading(true);
    }

    if (hasInboxCached) {
      const serverAssigned = assignedByClient[client.clientName] || new Set();
      const currentAssigned = new Set([...assignedAppIds, ...serverAssigned]);
      const freshInbox = (cachedInbox.data.inbox || []).filter(exp => !isExpAssignedInSet(exp, currentAssigned));
      setOutgoingsInbox(freshInbox);
      if (!silent) setOutgoingsInboxLoading(false);
    } else if (!silent) {
      setOutgoingsInboxLoading(true);
    }

    const needGridFetch = bypassCache || !hasGridCached || cachedGrid?.isStale;
    const needInboxFetch = bypassCache || !hasInboxCached || cachedInbox?.isStale || backgroundRefreshInbox;
    if (!needGridFetch && !needInboxFetch) return;

    const applyGridData = (gridData, fetchEpoch = null) => {
      if (gridData?.success) {
        const fresh = gridData.contractors || [];
        const cachedPayload = {
          ...gridData,
          contractors: fresh,
        };
        setCachedClientData(cid, "outgoings", cachedPayload, fetchEpoch);
        setOutgoingsData(prev => ({
          clientId: cid,
          contractors: fresh,
          contractorCategories:
            gridData.contractorCategories ||
            (prev?.clientId === cid ? prev?.contractorCategories : []) ||
            [],
          months: gridData.months,
          directCostsMode:
            gridData.directCostsMode ||
            (prev?.clientId === cid ? prev?.directCostsMode : null) ||
            client?.directCostsMode ||
            "Contractors",
          makingUpCos:
            gridData.makingUpCos ||
            (prev?.clientId === cid ? prev?.makingUpCos : null) ||
            null,
        }));
        applyDefaultSubTabForClient(cid, {
          contractors: fresh,
          contractorCategories: gridData.contractorCategories || [],
          directCostsMode: gridData.directCostsMode || client?.directCostsMode || "Contractors",
        });
        if (!silent) {
          if (getCurrentMonthIndex(gridData.months) >= 0) {
            setOutgoingsMonthOffset(computeDefaultMonthOffset(gridData.months));
          }
        }
      } else if (!hasGridCached && !silent) {
        setOutgoingsError(gridData?.error || "Failed to load expenses data.");
      }
    };

    const applyInboxData = (inboxData, fetchEpoch = null) => {
      if (!inboxData?.success) return;
      setCachedClientData(cid, "outgoings_inbox", inboxData, fetchEpoch);
      if (inboxData.directCostsMode) {
        setOutgoingsData(prev => prev ? { ...prev, directCostsMode: prev.directCostsMode || inboxData.directCostsMode } : prev);
      }
      if (inboxData.locked) {
        console.warn("Outgoings inbox: GAS lock active -", inboxData.lockMessage);
        const serverAssigned = assignedByClient[client.clientName] || new Set();
        const currentAssigned = new Set([...assignedAppIds, ...serverAssigned]);
        const freshInbox = (inboxData.inbox || []).filter(exp => !isExpAssignedInSet(exp, currentAssigned));
        setOutgoingsInbox(freshInbox);
      } else {
        const allInboxIds = new Set((inboxData.inbox || []).map(e => e.appId));

        // Preserve any recently assigned IDs still within their active localStorage TTL
        // so isAssigned(id, clientName) remains true for AlertSelectionView / AlertDetailView
        // even after DirComp's IMPORTRANGE removes the resolved expense from inboxData.inbox.
        const activeLocalAssignedIds = new Set();
        try {
          const stored = localStorage.getItem("pulse_assignedAppIds");
          if (stored) {
            const parsed = JSON.parse(stored);
            const now = Date.now();
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              for (const [k, exp] of Object.entries(parsed)) {
                if (typeof exp === "number" && (now - exp) < 15 * 60 * 1000) {
                  activeLocalAssignedIds.add(k);
                  const rawId = k.includes("::") ? k.split("::").pop() : k;
                  activeLocalAssignedIds.add(rawId);
                }
              }
            }
          }
        } catch { }

        const shouldKeepAssignedId = (id) => {
          const clean = String(id).replace(/^#/, "");
          return allInboxIds.has(id) || allInboxIds.has(clean) || activeLocalAssignedIds.has(id) || activeLocalAssignedIds.has(clean);
        };

        const prunedIdsToRemove = [];
        setAssignedByClient(prev => {
          const next = { ...prev };
          const existingIds = prev[client.clientName] || new Set();
          const pruned = new Set([...existingIds].filter(id => shouldKeepAssignedId(id)));
          if (pruned.size > 0) next[client.clientName] = pruned;
          else delete next[client.clientName];
          for (const id of existingIds) {
            if (!shouldKeepAssignedId(id)) {
              prunedIdsToRemove.push(id);
            }
          }
          return next;
        });

        setAssignedAppIds(prevGlobal => {
          const nextGlobal = new Set(prevGlobal);
          const cNorm = client.clientName ? String(client.clientName).trim().toLowerCase() : "";
          for (const id of prunedIdsToRemove) {
            nextGlobal.delete(id);
            const clean = String(id).replace(/^#/, "");
            nextGlobal.delete(clean);
            if (cNorm) nextGlobal.delete(`${cNorm}::${clean}`);
          }
          return nextGlobal;
        });

        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "prune_assigned_expenses",
            clientName: client.clientName,
            validAppIds: [...new Set([...allInboxIds, ...activeLocalAssignedIds])],
          }),
        }).catch(e => console.error("prune_assigned_expenses error:", e));

        const serverAssigned = assignedByClient[client.clientName] || new Set();
        const currentAssigned = new Set([
          ...Array.from(assignedAppIds).filter(id => shouldKeepAssignedId(id)),
          ...Array.from(serverAssigned).filter(id => shouldKeepAssignedId(id)),
        ]);
        const freshInbox = (inboxData.inbox || []).filter(exp => !isExpAssignedInSet(exp, currentAssigned));
        setOutgoingsInbox(freshInbox);
      }
    };

    const runGridTask = async () => {
      if (!needGridFetch) return;
      try {
        if (!bypassCache && typeof getInFlightPrefetch === "function") {
          const inFlightGrid = getInFlightPrefetch(`outgoings_${cid}`);
          if (inFlightGrid) {
            await inFlightGrid.catch(() => null);
            if (latestOutgoingsGridReqIdRef.current !== gridReqId) return;
            const freshGrid = getCachedClientData(cid, "outgoings");
            if (hasValidContractors(freshGrid?.data)) {
              applyGridData(freshGrid.data);
              return;
            }
          }
        }
        const gridFetchEpoch = typeof getCacheEpoch === "function" ? getCacheEpoch() : null;
        const gridRes = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "get_outgoings", clientId: cid, clientName: client?.clientName || "", bypassCache }),
        });
        const gridData = await gridRes.json().catch(() => ({ success: false, error: `Server returned status ${gridRes.status}` }));
        if (latestOutgoingsGridReqIdRef.current !== gridReqId) return;
        applyGridData(gridData, gridFetchEpoch);
      } catch (e) {
        if (latestOutgoingsGridReqIdRef.current !== gridReqId) return;
        console.error("loadOutgoings grid error:", e);
        if (!hasGridCached) setOutgoingsError(e?.message || "Network error while loading expenses.");
      } finally {
        if (latestOutgoingsGridReqIdRef.current === gridReqId) {
          setOutgoingsLoading(false);
        }
      }
    };

    const runInboxTask = async () => {
      if (!needInboxFetch) return;
      try {
        if (!bypassCache && typeof getInFlightPrefetch === "function") {
          const inFlightInbox = getInFlightPrefetch(`outgoings_inbox_${cid}`);
          if (inFlightInbox) {
            await inFlightInbox.catch(() => null);
            if (latestOutgoingsInboxReqIdRef.current !== inboxReqId) return;
            const freshInbox = getCachedClientData(cid, "outgoings_inbox");
            if (freshInbox?.data?.inbox) {
              applyInboxData(freshInbox.data);
              return;
            }
          }
        }
        const requestInboxBypass = Boolean(bypassCache || (backgroundRefreshInbox && hasInboxCached));
        const inboxFetchEpoch = typeof getCacheEpoch === "function" ? getCacheEpoch() : null;
        const inboxRes = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "get_outgoings_inbox", clientId: cid, clientName: client?.clientName || "", bypassCache: requestInboxBypass }),
        });
        const inboxData = await inboxRes.json().catch(() => ({ success: false, error: `Server returned status ${inboxRes.status}` }));
        if (latestOutgoingsInboxReqIdRef.current !== inboxReqId) return;
        applyInboxData(inboxData, inboxFetchEpoch);
      } catch (e) {
        if (latestOutgoingsInboxReqIdRef.current !== inboxReqId) return;
        console.error("loadOutgoings inbox error:", e);
      } finally {
        if (latestOutgoingsInboxReqIdRef.current === inboxReqId) {
          setOutgoingsInboxLoading(false);
        }
      }
    };

    await Promise.allSettled([runGridTask(), runInboxTask()]);
  };

  const loadDirectCostsJobs = async (client, showAll, bypassCache = false, silent = false) => {
    const cid = getClientKey(client);
    if (!cid) return;
    const reqId = ++latestDirectCostsJobsReqIdRef.current;
    const cacheKey = showAll ? "direct_costs_jobs_all" : "direct_costs_jobs_active";
    const cached = (!bypassCache && !silent) ? getCachedClientData(cid, cacheKey) : null;
    if (cached?.data?.jobs) {
      setDirectCostsJobs(cached.data.jobs);
      if (!silent) setDirectCostsLoading(false);
      if (!cached.isStale) return;
    } else if (!silent && (!directCostsJobs || directCostsJobs.length === 0)) {
      setDirectCostsLoading(true);
    }

    if (!bypassCache && !silent && !showAll && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`direct_costs_jobs_${cid}`);
      if (inFlight) {
        try {
          await inFlight;
          if (latestDirectCostsJobsReqIdRef.current !== reqId) return;
          const fresh = getCachedClientData(cid, cacheKey);
          if (fresh?.data?.jobs) {
            setDirectCostsJobs(fresh.data.jobs);
            setDirectCostsLoading(false);
            return;
          }
        } catch { }
      }
    }

    const fetchEpoch = typeof getCacheEpoch === "function" ? getCacheEpoch() : null;
    try {
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_direct_costs_jobs", clientId: cid, clientName: client?.clientName || "", showAll: !!showAll, bypassCache }),
      });
      const data = await res.json();
      if (latestDirectCostsJobsReqIdRef.current !== reqId) return;
      if (data.success) {
        setCachedClientData(cid, cacheKey, data, fetchEpoch);
        setDirectCostsJobs(data.jobs);
      }
    } catch (e) {
      if (latestDirectCostsJobsReqIdRef.current !== reqId) return;
      console.error("loadDirectCostsJobs error:", e);
    } finally {
      if (!silent && latestDirectCostsJobsReqIdRef.current === reqId) setDirectCostsLoading(false);
    }
  };

  return {
    outgoingsData, setOutgoingsData,
    outgoingsLoading, setOutgoingsLoading,
    outgoingsInboxLoading, setOutgoingsInboxLoading,
    outgoingsClient, setOutgoingsClient,
    outgoingsMonthOffset, setOutgoingsMonthOffset,
    outgoingsEditCell, setOutgoingsEditCell,
    directCostsEditSlot, setDirectCostsEditSlot,
    outgoingsInbox, setOutgoingsInbox,
    outgoingsPlacing, setOutgoingsPlacing, outgoingsPlacingRef,
    outgoingsEstimate, setOutgoingsEstimate,
    outgoingsNewVendor, setOutgoingsNewVendor,
    vendorsSubTab, setVendorsSubTab,
    directCostsJobs, setDirectCostsJobs,
    directCostsLoading, setDirectCostsLoading,
    directCostsShowAll, setDirectCostsShowAll,
    directCostsSavingCell, setDirectCostsSavingCell,
    outgoingsError, setOutgoingsError,
    loadOutgoings, loadDirectCostsJobs,
    invalidateCachedClientData
  };
}