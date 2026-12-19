import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from "react";
import { createPmaClientCacheStore } from "../utils/pmaClientCacheStore";
import {
  broadcastClientDataChanged,
  subscribeClientDataChanged,
  expandPmaInvalidationDataTypes,
} from "../utils/clientDataSync";

const AppGlobalsContext = createContext(null);

const UUID_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function AppGlobalsProvider({ children }) {
  const [user, setUser] = useState(() =>
    typeof window !== "undefined" ? (window.__PULSE_SESSION_USER__ || null) : null
  );

  const outgoingsPullPendingRef = useRef(null);
  const [allClientsMap, setAllClientsMap] = useState(() => {
    if (typeof window !== "undefined") {
      try {
        const stored = localStorage.getItem("pulse_cached_all_clients");
        if (stored) {
          const list = JSON.parse(stored);
          if (Array.isArray(list) && list.length > 0) {
            const missingUuid = list.some((c) => !c?.clientId || !UUID_KEY_RE.test(String(c.clientId).trim()));
            if (missingUuid) {
              localStorage.removeItem("pulse_cached_all_clients");
              return {};
            }
            const map = {};
            for (const c of list) {
              if (c.clientName) map[c.clientName] = c;
            }
            return map;
          }
        }
      } catch { }
    }
    return {};
  });

  const [managedClient, setManagedClientState] = useState(() => {
    if (typeof window !== "undefined") {
      try {
        const stored = localStorage.getItem("pma_managed_client");
        if (!stored) return null;
        const parsed = JSON.parse(stored);
        if (!parsed || !parsed.clientId || !UUID_KEY_RE.test(String(parsed.clientId).trim())) {
          localStorage.removeItem("pma_managed_client");
          return null;
        }
        return parsed;
      } catch { return null; }
    }
    return null;
  });

  const allClientsMapRef = useRef(allClientsMap);
  useEffect(() => {
    allClientsMapRef.current = allClientsMap;
  }, [allClientsMap]);

  const setManagedClient = useCallback((clientOrName) => {
    if (!clientOrName) {
      setManagedClientState(null);
      if (typeof window !== "undefined") {
        try { localStorage.removeItem("pma_managed_client"); } catch { }
      }
      return;
    }
    let clientObj = typeof clientOrName === "string" ? { clientName: clientOrName } : { ...clientOrName };
    const curMap = allClientsMapRef.current;
    if (curMap && clientObj.clientName && curMap[clientObj.clientName]) {
      clientObj = { ...curMap[clientObj.clientName], ...clientObj };
    }
    setManagedClientState(clientObj);
    if (typeof window !== "undefined") {
      try { localStorage.setItem("pma_managed_client", JSON.stringify(clientObj)); } catch { }
    }
  }, []);

  // Keep managedClient UUID and directCostsMode in sync with allClientsMap
  useEffect(() => {
    if (managedClient?.clientName && allClientsMap) {
      const targetName = managedClient.clientName.toLowerCase();
      const match = allClientsMap[managedClient.clientName] || Object.values(allClientsMap).find(c => c.clientName?.toLowerCase() === targetName);
      if (
        match &&
        (match.clientId !== managedClient.clientId ||
          (match.directCostsMode && match.directCostsMode !== managedClient.directCostsMode))
      ) {
        setManagedClientState(prev => {
          const next = prev ? ({ ...prev, ...match }) : match;
          if (typeof window !== "undefined") {
            try { localStorage.setItem("pma_managed_client", JSON.stringify(next)); } catch { }
          }
          return next;
        });
      }
    }
  }, [allClientsMap, managedClient?.clientName, managedClient?.clientId, managedClient?.directCostsMode]);

  // Optimistic assignment cache TTL: 15 minutes max to avoid permanent alert suppression
  const ASSIGNED_APP_ID_TTL_MS = 15 * 60 * 1000;

  const [assignedAppIds, setAssignedAppIds] = useState(() => {
    if (typeof window === "undefined") return new Set();
    try {
      const stored = localStorage.getItem("pulse_assignedAppIds");
      if (!stored) return new Set();
      const parsed = JSON.parse(stored);
      // Legacy unversioned flat array: wipe out immediately so stale IDs never suppress active alerts
      if (Array.isArray(parsed)) {
        try { localStorage.removeItem("pulse_assignedAppIds"); } catch { }
        return new Set();
      }
      if (parsed && typeof parsed === "object") {
        const now = Date.now();
        const validSet = new Set();
        const validMap = {};
        for (const [key, ts] of Object.entries(parsed)) {
          if (typeof ts === "number" && (now - ts < ASSIGNED_APP_ID_TTL_MS)) {
            validMap[key] = ts;
            const parts = key.split("::");
            const id = parts.length > 1 ? parts[1] : parts[0];
            const clean = id.replace(/^#/, "");
            validSet.add(key); // e.g. "anrpr::6550-2"
            validSet.add(id);
            validSet.add(clean);
            if (!isNaN(Number(clean)) && clean !== "") validSet.add(Number(clean));
          }
        }
        try { localStorage.setItem("pulse_assignedAppIds", JSON.stringify(validMap)); } catch { }
        return validSet;
      }
      return new Set();
    } catch { return new Set(); }
  });

  const [assignedByClient, setAssignedByClient] = useState({});

  useEffect(() => {
    if (typeof window === "undefined") return;
    const p = window.location.pathname || "";
    if (p.startsWith("/pulse") || p.startsWith("/portal")) return;
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "get_assigned_expenses" })
    })
      .then(r => r.json())
      .then(d => {
        if (d.success) {
          setAssignedByClient(Object.fromEntries(
            Object.entries(d.assignedByClient || {}).map(([k, v]) => [k, new Set(v)])
          ));
        }
      })
      .catch(e => console.error("get_assigned_expenses error:", e));
  }, []);

  const addAssignedAppId = (id, clientName) => {
    if (id === null || id === undefined || id === "") return;
    const rawId = String(id).trim();
    const cleanId = rawId.replace(/^#/, "");
    const now = Date.now();
    const cNorm = clientName ? String(clientName).trim().toLowerCase() : "";
    const scopedKey = cNorm ? `${cNorm}::${cleanId}` : cleanId;

    setAssignedAppIds(prev => {
      const next = new Set(prev);
      next.add(id);
      next.add(rawId);
      next.add(cleanId);
      next.add(scopedKey);
      if (cNorm) next.add(`${cNorm}::${rawId}`);
      if (!isNaN(Number(cleanId)) && cleanId !== "") next.add(Number(cleanId));

      try {
        let existingMap = {};
        const stored = localStorage.getItem("pulse_assignedAppIds");
        if (stored) {
          const parsed = JSON.parse(stored);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            existingMap = parsed;
          }
        }
        const pruned = {};
        for (const [k, ts] of Object.entries(existingMap)) {
          if (typeof ts === "number" && (now - ts < ASSIGNED_APP_ID_TTL_MS)) {
            pruned[k] = ts;
          }
        }
        pruned[scopedKey] = now;
        localStorage.setItem("pulse_assignedAppIds", JSON.stringify(pruned));
      } catch { }

      return next;
    });

    if (clientName) {
      const cKey = String(clientName).trim();
      setAssignedByClient(prev => {
        const existing = prev[cKey] || prev[clientName] || [];
        const clientSet = new Set([...existing, id, rawId, cleanId]);
        if (!isNaN(Number(cleanId)) && cleanId !== "") clientSet.add(Number(cleanId));
        return { ...prev, [cKey]: clientSet };
      });
      fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "mark_expense_assigned", clientName: cKey, appId: cleanId })
      })
        .catch(e => console.error("mark_expense_assigned error:", e));
    }
  };

  const removeAssignedAppId = (idOrIds, clientName) => {
    const idList = (Array.isArray(idOrIds) ? idOrIds : [idOrIds])
      .filter((v) => v !== null && v !== undefined && String(v).trim() !== "");
    if (idList.length === 0) return;

    const cNorm = clientName ? String(clientName).trim().toLowerCase() : "";
    const variants = new Set();
    const cleanVariants = new Set();
    for (const rawItem of idList) {
      const rawId = String(rawItem).trim();
      const cleanId = rawId.replace(/^#/, "");
      const lowerClean = cleanId.toLowerCase();
      cleanVariants.add(cleanId);
      cleanVariants.add(lowerClean);
      for (const v of [rawItem, rawId, cleanId, `#${cleanId}`, rawId.toLowerCase(), lowerClean, `#${lowerClean}`]) {
        variants.add(v);
        if (cNorm) variants.add(`${cNorm}::${v}`);
      }
      if (!isNaN(Number(cleanId)) && cleanId !== "") variants.add(Number(cleanId));
    }

    setAssignedAppIds(prev => {
      const next = new Set();
      for (const entry of prev) {
        if (variants.has(entry)) continue;
        if (typeof entry === "string") {
          const entryLower = entry.toLowerCase();
          const parts = entryLower.split("::");
          if (parts.length > 1) {
            const [eClient, eId] = parts;
            const eClean = eId.replace(/^#/, "");
            if ((!cNorm || eClient === cNorm) && cleanVariants.has(eClean)) continue;
          } else if (!cNorm && cleanVariants.has(entryLower.replace(/^#/, ""))) {
            continue;
          }
        }
        next.add(entry);
      }
      try {
        const stored = localStorage.getItem("pulse_assignedAppIds");
        if (stored) {
          const parsed = JSON.parse(stored);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const nextMap = {};
            const now = Date.now();
            for (const [k, ts] of Object.entries(parsed)) {
              if (typeof ts !== "number" || now - ts >= ASSIGNED_APP_ID_TTL_MS) continue;
              const kLower = k.toLowerCase();
              const parts = kLower.split("::");
              const kClient = parts.length > 1 ? parts[0] : "";
              const kClean = (parts.length > 1 ? parts[1] : parts[0]).replace(/^#/, "");
              if ((!cNorm || kClient === cNorm || !kClient) && cleanVariants.has(kClean)) continue;
              nextMap[k] = ts;
            }
            localStorage.setItem("pulse_assignedAppIds", JSON.stringify(nextMap));
          }
        }
      } catch { }
      return next;
    });

    if (clientName) {
      const cKey = String(clientName).trim();
      setAssignedByClient(prev => {
        const nextMap = { ...prev };
        for (const k of [cKey, clientName]) {
          if (nextMap[k]) {
            const filtered = new Set([...nextMap[k]].filter((v) => !variants.has(v) && !cleanVariants.has(String(v).trim().replace(/^#/, "").toLowerCase())));
            nextMap[k] = filtered;
          }
        }
        return nextMap;
      });
      const cleanIdList = [...new Set(idList.map((raw) => String(raw).trim().replace(/^#/, "")).filter(Boolean))];
      if (cleanIdList.length > 0 && typeof window !== "undefined") {
        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "remove_assigned_expense",
            clientName: cKey,
            appIds: cleanIdList,
          }),
        }).catch((e) => console.error("remove_assigned_expense error:", e));
      }
    }
  };

  const clearAssignedAppIds = () => {
    setAssignedAppIds(new Set());
    setAssignedByClient({});
    if (typeof window !== "undefined") {
      try { localStorage.removeItem("pulse_assignedAppIds"); } catch { }
    }
  };

  const [showDebugPanel, setShowDebugPanel] = useState(false);
  const [debugClientName, setDebugClientName] = useState("");
  const [debugResult, setDebugResult] = useState(null);
  const [debugLoading, setDebugLoading] = useState(false);

  const runDebug = async () => {
    try {
      setDebugLoading(true);
      setDebugResult(null);
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "debug_triage_state",
          clientName: debugClientName.trim() || undefined,
        }),
      });
      const data = await res.json();
      setDebugResult(data);
    } catch (e) {
      setDebugResult({ success: false, error: e.message });
    } finally {
      setDebugLoading(false);
    }
  };

  // ── PMA GLOBAL CLIENT DATA CACHE & PRIORITIZED BACKGROUND QUEUE ─────────
  const clientCacheStoreRef = useRef(null);
  if (!clientCacheStoreRef.current) {
    clientCacheStoreRef.current = createPmaClientCacheStore(12);
  }
  const inFlightPrefetchesRef = useRef(new Map());
  const inFlightMetaRef = useRef(new Map());
  const managedClientRef = useRef(managedClient);
  const queueRef = useRef([]);
  const queuedTaskMapRef = useRef(new Map());
  const isProcessingQueueRef = useRef(false);
  const activeClientIdRef = useRef(null);
  const foregroundActiveCountRef = useRef(0);
  const queueTimerRef = useRef(null);

  useEffect(() => {
    managedClientRef.current = managedClient;
  }, [managedClient]);

  const resolveClientCacheKey = useCallback((clientOrId) => {
    if (!clientOrId) return "";
    if (typeof clientOrId === "object") {
      if (clientOrId.clientId) return String(clientOrId.clientId).trim();
      const lower = String(clientOrId.clientName || clientOrId.name || "").trim().toLowerCase();
      if (lower && allClientsMapRef.current) {
        for (const c of Object.values(allClientsMapRef.current)) {
          if (c?.clientId && String(c.clientName || "").trim().toLowerCase() === lower) {
            return String(c.clientId).trim();
          }
        }
      }
      return "";
    }
    const str = String(clientOrId).trim();
    if (!str) return "";
    if (UUID_KEY_RE.test(str)) return str;
    const match = str.match(/\/d\/([a-zA-Z0-9-_]+)/);
    return match ? match[1] : str;
  }, []);

  const getCacheEpoch = useCallback(() => {
    return clientCacheStoreRef.current.getEpoch();
  }, []);

  const getCachedClientData = useCallback((targetClientId, dataType, maxAgeMs = 600000) => {
    if (!targetClientId || !dataType) return null;
    const cleanId = resolveClientCacheKey(targetClientId);
    return cleanId ? clientCacheStoreRef.current.get(cleanId, dataType, maxAgeMs) : null;
  }, [resolveClientCacheKey]);

  const setCachedClientData = useCallback((targetClientId, dataType, data, fetchEpoch = null) => {
    if (!targetClientId || !dataType || data === undefined) return;
    const cleanId = resolveClientCacheKey(targetClientId);
    if (cleanId) clientCacheStoreRef.current.set(cleanId, dataType, data, fetchEpoch);
  }, [resolveClientCacheKey]);

  const invalidateCachedClientData = useCallback((targetClientId, dataType = null, options = {}) => {
    if (!targetClientId) return;
    const cleanId = resolveClientCacheKey(targetClientId);
    if (!cleanId) return;
    const expandedTypes = expandPmaInvalidationDataTypes(dataType);
    clientCacheStoreRef.current.invalidate(cleanId, expandedTypes);

    const targetTypes = !expandedTypes
      ? null
      : new Set(expandedTypes);

    if (queueRef.current.length > 0) {
      queueRef.current = queueRef.current.filter((task) => {
        const match = task.clientId === cleanId && (!targetTypes || targetTypes.has(task.dataType));
        if (match) queuedTaskMapRef.current.delete(task.key);
        return !match;
      });
    }

    for (const [key, meta] of inFlightMetaRef.current.entries()) {
      if (meta?.clientId === cleanId && (!targetTypes || targetTypes.has(meta.dataType))) {
        inFlightPrefetchesRef.current.delete(key);
        inFlightMetaRef.current.delete(key);
      }
    }

    if (!options?.fromBroadcast) {
      let resolvedClientName =
        typeof targetClientId === "object"
          ? String(targetClientId?.clientName || targetClientId?.name || "").trim()
          : "";
      if (!resolvedClientName && allClientsMapRef.current) {
        const cleanLower = cleanId.toLowerCase();
        for (const c of Object.values(allClientsMapRef.current)) {
          if (
            String(c?.clientId || "").trim() === cleanId ||
            String(c?.clientName || "").trim().toLowerCase() === cleanLower
          ) {
            resolvedClientName = String(c.clientName || "").trim();
            break;
          }
        }
      }
      broadcastClientDataChanged({
        clientId: cleanId,
        clientName: resolvedClientName,
        scopes: expandedTypes || ["all"],
        source: "pma",
      });
    }
  }, [resolveClientCacheKey]);

  // ── SEQUENTIAL BACKGROUND QUEUE RUNNER ─────────────────────────────────────
  const runNextQueueTask = useCallback(async () => {
    if (isProcessingQueueRef.current) return;

    const currentClientId = activeClientIdRef.current;
    if (!currentClientId) {
      queueRef.current = [];
      queuedTaskMapRef.current.clear();
      return;
    }

    // If user is actively performing a foreground fetch, pause background tasks
    if (foregroundActiveCountRef.current > 0) {
      if (queueTimerRef.current) clearTimeout(queueTimerRef.current);
      queueTimerRef.current = setTimeout(() => {
        runNextQueueTask();
      }, 500);
      return;
    }

    if (queueRef.current.length === 0) {
      return;
    }

    isProcessingQueueRef.current = true;

    try {
      // Sort: highest priority first (2 = Core, 3 = Views, 4 = Deep Edit)
      queueRef.current.sort((a, b) => a.priority - b.priority);
      const task = queueRef.current.shift();
      if (!task) return;
      queuedTaskMapRef.current.delete(task.key);

      // Verify task still belongs to current active client
      if (task.clientId !== activeClientIdRef.current) {
        return;
      }

      // If data is already cached and fresh, skip it
      if (task.dataType) {
        const cached = getCachedClientData(task.clientId, task.dataType);
        if (cached && !cached.isStale) {
          return;
        }
      }

      // Execute this single task in isolation (zero concurrency = zero 429 quota exhaustion)
      const promise = (async () => {
        try {
          return await task.fetcher();
        } catch (err) {
          console.warn(`[Background Preload] Task failed for ${task.key}:`, err?.message);
        } finally {
          inFlightPrefetchesRef.current.delete(task.key);
          inFlightMetaRef.current.delete(task.key);
        }
      })();

      inFlightMetaRef.current.set(task.key, { clientId: task.clientId, dataType: task.dataType });
      inFlightPrefetchesRef.current.set(task.key, promise);
      await promise;
    } finally {
      isProcessingQueueRef.current = false;

      // If more tasks remain for the active client, schedule next one (immediately if client changed, or with 1.2s pacing gap)
      if (queueRef.current.length > 0 && activeClientIdRef.current) {
        if (queueTimerRef.current) clearTimeout(queueTimerRef.current);
        const delayMs = activeClientIdRef.current === currentClientId ? 1200 : 50;
        queueTimerRef.current = setTimeout(() => {
          runNextQueueTask();
        }, delayMs);
      }
    }
  }, [getCachedClientData]);

  const scheduleNextQueueTask = useCallback((delayMs = 100) => {
    if (queueTimerRef.current) clearTimeout(queueTimerRef.current);
    queueTimerRef.current = setTimeout(() => {
      runNextQueueTask();
    }, delayMs);
  }, [runNextQueueTask]);

  const pauseBackgroundPreload = useCallback(() => {
    foregroundActiveCountRef.current += 1;
    if (queueTimerRef.current) {
      clearTimeout(queueTimerRef.current);
      queueTimerRef.current = null;
    }
  }, []);

  const resumeBackgroundPreload = useCallback(() => {
    foregroundActiveCountRef.current = Math.max(0, foregroundActiveCountRef.current - 1);
    if (foregroundActiveCountRef.current === 0 && queueRef.current.length > 0 && activeClientIdRef.current) {
      scheduleNextQueueTask(250);
    }
  }, [scheduleNextQueueTask]);

  // ── INSTANT USER PRIORITY PROMOTION ────────────────────────────────────────
  // When a user navigates to ANY screen, this immediately promotes any queued task
  // to run INSTANTLY with maximum priority while pausing the background runner.
  const getInFlightPrefetch = useCallback((key) => {
    // 1. Is it currently in flight right now?
    if (inFlightPrefetchesRef.current.has(key)) {
      return inFlightPrefetchesRef.current.get(key);
    }

    // 2. Is it waiting in the background queue? Promote and execute NOW!
    const queuedTask = queuedTaskMapRef.current.get(key);
    if (queuedTask) {
      queuedTaskMapRef.current.delete(key);
      queueRef.current = queueRef.current.filter((t) => t.key !== key);

      foregroundActiveCountRef.current++;
      const promise = (async () => {
        try {
          return await queuedTask.fetcher();
        } catch (err) {
          console.warn(`[Promoted Fetch Error] ${key}:`, err?.message);
          throw err;
        } finally {
          inFlightPrefetchesRef.current.delete(key);
          inFlightMetaRef.current.delete(key);
          foregroundActiveCountRef.current = Math.max(0, foregroundActiveCountRef.current - 1);
          // Resume remaining background tasks after foreground fetch completes
          scheduleNextQueueTask();
        }
      })();

      inFlightMetaRef.current.set(key, { clientId: queuedTask.clientId, dataType: queuedTask.dataType });
      inFlightPrefetchesRef.current.set(key, promise);
      return promise;
    }

    return null;
  }, [scheduleNextQueueTask]);

  const safeFetchOnce = useCallback((key, fetcher, isPriority = false) => {
    if (inFlightPrefetchesRef.current.has(key)) {
      return inFlightPrefetchesRef.current.get(key);
    }

    if (queuedTaskMapRef.current.has(key)) {
      queuedTaskMapRef.current.delete(key);
      queueRef.current = queueRef.current.filter((t) => t.key !== key);
    }

    if (isPriority) {
      foregroundActiveCountRef.current++;
    }

    const p = (async () => {
      try {
        return await fetcher();
      } catch (err) {
        console.warn(`[PMA Fetch Warning] ${key}:`, err?.message);
        throw err;
      } finally {
        inFlightPrefetchesRef.current.delete(key);
        if (isPriority) {
          foregroundActiveCountRef.current = Math.max(0, foregroundActiveCountRef.current - 1);
          scheduleNextQueueTask();
        }
      }
    })();

    inFlightPrefetchesRef.current.set(key, p);
    return p;
  }, [scheduleNextQueueTask]);

  const prioritizeFetch = useCallback(async (key, fetcher, targetClientId = null, dataType = null) => {
    if (targetClientId && dataType) {
      const cached = getCachedClientData(targetClientId, dataType);
      if (cached && !cached.isStale) return cached.data;
    }
    const inFlight = getInFlightPrefetch(key);
    if (inFlight) return await inFlight;

    foregroundActiveCountRef.current++;
    const p = (async () => {
      try {
        return await fetcher();
      } catch (err) {
        console.warn(`[Prioritize Fetch Error] ${key}:`, err?.message);
        throw err;
      } finally {
        inFlightPrefetchesRef.current.delete(key);
        foregroundActiveCountRef.current = Math.max(0, foregroundActiveCountRef.current - 1);
        scheduleNextQueueTask();
      }
    })();

    inFlightPrefetchesRef.current.set(key, p);
    return await p;
  }, [getCachedClientData, getInFlightPrefetch, scheduleNextQueueTask]);

  // ── BACKGROUND PRELOADER (SEQUENTIAL & PACED) ──────────────────────────────
  const preloadClientData = useCallback((client) => {
    const cid = resolveClientCacheKey(client);
    if (!cid) return;
    const clientName = client?.clientName || "";

    // Set active client and reset any previous client's queue
    activeClientIdRef.current = cid;
    if (queueTimerRef.current) clearTimeout(queueTimerRef.current);
    queueRef.current = [];
    queuedTaskMapRef.current.clear();

    const enqueue = (key, priority, dataType, fetcher) => {
      const cached = getCachedClientData(cid, dataType);
      if (cached && !cached.isStale) return;
      if (inFlightPrefetchesRef.current.has(key)) return;

      const task = {
        key,
        priority,
        clientId: cid,
        dataType,
        fetcher
      };
      queueRef.current.push(task);
      queuedTaskMapRef.current.set(key, task);
    };

    // ── PRIORITY 1 & 2: Core screens (Jobs, Contractors, Invoices, Retainers)
    const jobsKey = `jobs_${cid}`;
    const jobsFetcher = async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/key-data?clientId=${encodeURIComponent(cid)}${clientName ? `&clientName=${encodeURIComponent(clientName)}` : ""}&type=jobs`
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
      const payload = d?.data && typeof d.data === "object" ? d.data : d;
      if (!payload?.jobs) {
        throw new Error("Invalid jobs payload returned by server.");
      }
      if (d?.success) setCachedClientData(cid, "jobs_All", payload, fetchEpoch);
      return payload;
    };
    enqueue(jobsKey, 1, "jobs_All", jobsFetcher);

    enqueue(`outgoings_${cid}`, 2, "outgoings", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_outgoings", clientId: cid, clientName })
      });
      const d = await res.json();
      if (d.success) setCachedClientData(cid, "outgoings", d, fetchEpoch);
      return d;
    });

    enqueue(`outgoings_inbox_${cid}`, 2, "outgoings_inbox", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_outgoings_inbox", clientId: cid, clientName })
      });
      const d = await res.json();
      if (d.success) setCachedClientData(cid, "outgoings_inbox", d, fetchEpoch);
      return d;
    });

    enqueue(`direct_costs_jobs_${cid}`, 2, "direct_costs_jobs_active", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_direct_costs_jobs", clientId: cid, clientName, showAll: false })
      });
      const d = await res.json();
      if (d.success) setCachedClientData(cid, "direct_costs_jobs_active", d, fetchEpoch);
      return d;
    });

    enqueue(`inv_jobs_${cid}`, 2, "invoice_jobs_active", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_invoice_jobs", clientId: cid, clientName, showAll: false })
      });
      const d = await res.json();
      if (d.success) setCachedClientData(cid, "invoice_jobs_active", d, fetchEpoch);
      return d;
    });

    enqueue(`inv_inbox_${cid}`, 2, "invoices_inbox", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_invoices_inbox", clientId: cid, clientName })
      });
      const d = await res.json();
      if (d.success) setCachedClientData(cid, "invoices_inbox", d, fetchEpoch);
      return d;
    });

    // ── PRIORITY 3: Pulse Views (Payload, Performance, Key Data, Cashflow, Budget Overview)
    enqueue(`portal_payload_${cid}`, 3, "portal_payload", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/payload?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success && d.payload) {
        setCachedClientData(cid, "portal_payload", d.payload, fetchEpoch);
        if (d.performanceData) {
          setCachedClientData(cid, "portal_perf", d.performanceData, fetchEpoch);
        }
      }
      return d;
    });

    enqueue(`portal_perf_${cid}`, 3, "portal_perf", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/performance?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success && d.data) setCachedClientData(cid, "portal_perf", d.data, fetchEpoch);
      return d;
    });

    enqueue(`portal_key_${cid}`, 3, "portal_key_data", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/key-data?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success && d.data) setCachedClientData(cid, "portal_key_data", d.data, fetchEpoch);
      return d;
    });

    enqueue(`portal_cash_${cid}`, 3, "portal_cash", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/cash?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success && d.data) setCachedClientData(cid, "portal_cash", d.data, fetchEpoch);
      return d;
    });

    enqueue(`portal_budget_${cid}`, 3, "portal_budget", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/budget?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success && d.data) setCachedClientData(cid, "portal_budget", d.data, fetchEpoch);
      return d;
    });

    // ── PRIORITY 4: Deep Edit Screens (Salaries, Expenses, New Business to Find, Budget, Cash)
    enqueue(`salaries_${cid}`, 4, "salaries", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/pma/salaries?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success) setCachedClientData(cid, "salaries", d, fetchEpoch);
      return d;
    });

    enqueue(`expenses_${cid}`, 4, "expenses", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/pma/expenses?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success) setCachedClientData(cid, "expenses", d, fetchEpoch);
      return d;
    });

    enqueue(`nbtofind_${cid}`, 4, "nbtofind", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/pma/nbtofind?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success) setCachedClientData(cid, "nbtofind", d, fetchEpoch);
      return d;
    });

    enqueue(`budget_${cid}`, 4, "budget", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "get_client_view_data",
          clientId: cid,
          clientName: clientName || undefined,
          tab: "budget",
        }),
      });
      const d = await res.json();
      if (d.success) setCachedClientData(cid, "budget", d, fetchEpoch);
      return d;
    });

    enqueue(`cash_${cid}`, 4, "cash", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/pma/cash?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success) setCachedClientData(cid, "cash", d, fetchEpoch);
      return d;
    });

    enqueue(`vat_${cid}`, 4, "vat", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/pma/vat?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success) setCachedClientData(cid, "vat", d, fetchEpoch);
      return d;
    });

    // Start sequential processing loop after initial PMA page load has settled (1.8s)
    // so PMA Home Page alert counts and active user requests get 100% uncontested priority.
    scheduleNextQueueTask(1800);
  }, [resolveClientCacheKey, getCacheEpoch, getCachedClientData, setCachedClientData, scheduleNextQueueTask]);

  // Automatically trigger background preloading whenever managedClient changes
  const prevManagedClientIdRef = useRef(null);
  useEffect(() => {
    const cid = resolveClientCacheKey(managedClient);
    if (cid) {
      prevManagedClientIdRef.current = cid;
      preloadClientData(managedClient);
    } else if (prevManagedClientIdRef.current) {
      prevManagedClientIdRef.current = null;
      activeClientIdRef.current = null;
      if (queueTimerRef.current) clearTimeout(queueTimerRef.current);
      queueRef.current = [];
      queuedTaskMapRef.current.clear();
    }
  }, [managedClient, resolveClientCacheKey, preloadClientData]);

  // Cross-tab sync: invalidate PMA client cache when another tab (Pulse or PMA) mutates client data
  useEffect(() => {
    return subscribeClientDataChanged((event) => {
      const cleanId =
        resolveClientCacheKey({ clientId: event?.clientId, clientName: event?.clientName }) ||
        String(event?.clientId || "").trim();
      if (cleanId) {
        invalidateCachedClientData(cleanId, null, { fromBroadcast: true });
      }
    });
  }, [resolveClientCacheKey, invalidateCachedClientData]);

  const value = {
    user, setUser,
    assignedAppIds, setAssignedAppIds,
    assignedByClient, setAssignedByClient,
    addAssignedAppId,
    removeAssignedAppId,
    clearAssignedAppIds,
    outgoingsPullPendingRef,
    allClientsMap, setAllClientsMap,
    showDebugPanel, setShowDebugPanel,
    debugClientName, setDebugClientName,
    debugResult, setDebugResult,
    debugLoading, setDebugLoading,
    runDebug,
    managedClient, setManagedClient,
    getCacheEpoch,
    getCachedClientData,
    setCachedClientData,
    invalidateCachedClientData,
    preloadClientData,
    getInFlightPrefetch,
    safeFetchOnce,
    prioritizeFetch,
    pauseBackgroundPreload,
    resumeBackgroundPreload,
    resolveClientCacheKey
  };

  return (
    <AppGlobalsContext.Provider value={value}>
      {children}
    </AppGlobalsContext.Provider>
  );
}

export function useAppGlobals() {
  const context = useContext(AppGlobalsContext);
  if (!context) {
    throw new Error("useAppGlobals must be used within an AppGlobalsProvider");
  }
  return context;
}

export function useOptionalAppGlobals() {
  return useContext(AppGlobalsContext) || {};
}