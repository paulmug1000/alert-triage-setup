import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from "react";
import { createPmaClientCacheStore } from "../utils/pmaClientCacheStore";

const AppGlobalsContext = createContext(null);

export function AppGlobalsProvider({ children }) {
  const AUTOMATION_COMMANDER_SHEET_ID = "default";
  const [automationCommanderSheetId] = useState(AUTOMATION_COMMANDER_SHEET_ID);
  const [user, setUser] = useState(() =>
    typeof window !== "undefined" ? (window.__PULSE_SESSION_USER__ || null) : null
  );

  const outgoingsPullPendingRef = useRef(null);
  const [allClientsMap, setAllClientsMap] = useState(() => {
    if (typeof window !== "undefined") {
      try {
        const sessionUser = window.__PULSE_SESSION_USER__;
        const isSysAdmin = Boolean(
          !sessionUser?.isReadOnly &&
          (sessionUser?.isAdmin || sessionUser?.role === "Admin")
        );
        const stored = localStorage.getItem("pulse_cached_all_clients");
        if (stored) {
          const list = JSON.parse(stored);
          if (Array.isArray(list) && list.length > 0) {
            const hasLegacyRawId = Boolean(sessionUser) && !isSysAdmin && list.some(
              (c) =>
                (c?.clientSheetId && !String(c.clientSheetId).startsWith("ws_")) ||
                (c?.masterSheetId && !String(c.masterSheetId).startsWith("ws_"))
            );
            if (hasLegacyRawId) {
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
        const sessionUser = window.__PULSE_SESSION_USER__;
        const isSysAdmin = Boolean(
          !sessionUser?.isReadOnly &&
          (sessionUser?.isAdmin || sessionUser?.role === "Admin")
        );
        const stored = localStorage.getItem("pma_managed_client");
        if (!stored) return null;
        const parsed = JSON.parse(stored);
        if (
          Boolean(sessionUser) &&
          !isSysAdmin &&
          parsed &&
          ((parsed.clientSheetId && !String(parsed.clientSheetId).startsWith("ws_")) ||
            (parsed.masterSheetId && !String(parsed.masterSheetId).startsWith("ws_")))
        ) {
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

  // Keep managedClient sheet IDs and directCostsMode in sync with allClientsMap
  useEffect(() => {
    if (managedClient?.clientName && allClientsMap) {
      const targetName = managedClient.clientName.toLowerCase();
      const match = allClientsMap[managedClient.clientName] || Object.values(allClientsMap).find(c => c.clientName?.toLowerCase() === targetName);
      if (
        match &&
        (match.clientSheetId !== managedClient.clientSheetId ||
          match.masterSheetId !== managedClient.masterSheetId ||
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
  }, [allClientsMap, managedClient?.clientName, managedClient?.clientSheetId, managedClient?.masterSheetId, managedClient?.directCostsMode]);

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
      body: JSON.stringify({ action: "get_assigned_expenses", automationCommanderSheetId })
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
  }, [automationCommanderSheetId]);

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
        body: JSON.stringify({ action: "mark_expense_assigned", automationCommanderSheetId, clientName: cKey, appId: cleanId })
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
            automationCommanderSheetId,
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
          automationCommanderSheetId,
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

  const cleanSheetId = useCallback((idOrUrl) => {
    if (!idOrUrl) return "";
    const str = String(idOrUrl).trim();
    const match = str.match(/\/d\/([a-zA-Z0-9-_]+)/);
    return match ? match[1] : str;
  }, []);

  const getCacheEpoch = useCallback(() => {
    return clientCacheStoreRef.current.getEpoch();
  }, []);

  const getCachedClientData = useCallback((clientSheetId, dataType, maxAgeMs = 600000) => {
    if (!clientSheetId || !dataType) return null;
    const cleanId = cleanSheetId(clientSheetId);
    return clientCacheStoreRef.current.get(cleanId, dataType, maxAgeMs);
  }, [cleanSheetId]);

  const setCachedClientData = useCallback((clientSheetId, dataType, data, fetchEpoch = null) => {
    if (!clientSheetId || !dataType || data === undefined) return;
    const cleanId = cleanSheetId(clientSheetId);
    clientCacheStoreRef.current.set(cleanId, dataType, data, fetchEpoch);
  }, [cleanSheetId]);

  const invalidateCachedClientData = useCallback((clientSheetId, dataType = null) => {
    if (!clientSheetId) return;
    const cleanId = cleanSheetId(clientSheetId);
    clientCacheStoreRef.current.invalidate(cleanId, dataType);

    const targetTypes = !dataType
      ? null
      : new Set(Array.isArray(dataType) ? dataType : [dataType]);

    if (queueRef.current.length > 0) {
      queueRef.current = queueRef.current.filter((task) => {
        const match = task.clientSheetId === cleanId && (!targetTypes || targetTypes.has(task.dataType));
        if (match) queuedTaskMapRef.current.delete(task.key);
        return !match;
      });
    }

    for (const [key, meta] of inFlightMetaRef.current.entries()) {
      if (meta?.clientSheetId === cleanId && (!targetTypes || targetTypes.has(meta.dataType))) {
        inFlightPrefetchesRef.current.delete(key);
        inFlightMetaRef.current.delete(key);
      }
    }
  }, [cleanSheetId]);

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
      if (task.clientSheetId !== activeClientIdRef.current) {
        return;
      }

      // If data is already cached and fresh, skip it
      if (task.dataType) {
        const cached = getCachedClientData(task.clientSheetId, task.dataType);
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

      inFlightMetaRef.current.set(task.key, { clientSheetId: task.clientSheetId, dataType: task.dataType });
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

      inFlightMetaRef.current.set(key, { clientSheetId: queuedTask.clientSheetId, dataType: queuedTask.dataType });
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

  const prioritizeFetch = useCallback(async (key, fetcher, clientSheetId = null, dataType = null) => {
    if (clientSheetId && dataType) {
      const cached = getCachedClientData(clientSheetId, dataType);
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
    if (!client?.clientSheetId) return;
    const cleanClientId = cleanSheetId(client.clientSheetId);
    const cleanMasterId = client.masterSheetId ? cleanSheetId(client.masterSheetId) : null;
    const clientName = client.clientName || "";

    // Set active client and reset any previous client's queue
    activeClientIdRef.current = cleanClientId;
    if (queueTimerRef.current) clearTimeout(queueTimerRef.current);
    queueRef.current = [];
    queuedTaskMapRef.current.clear();

    const enqueue = (key, priority, dataType, fetcher) => {
      const cached = getCachedClientData(cleanClientId, dataType);
      if (cached && !cached.isStale) return;
      if (inFlightPrefetchesRef.current.has(key)) return;

      const task = {
        key,
        priority,
        clientSheetId: cleanClientId,
        dataType,
        fetcher
      };
      queueRef.current.push(task);
      queuedTaskMapRef.current.set(key, task);
    };

    // ── PRIORITY 1 & 2: Core screens (Jobs, Contractors, Invoices, Retainers)
    const jobsKey = `jobs_${cleanClientId}`;
    const jobsFetcher = async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_all_client_jobs", clientSheetId: cleanClientId, tabName: "All" })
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
      if (d.success) setCachedClientData(cleanClientId, "jobs_All", d, fetchEpoch);
      return d;
    };
    enqueue(jobsKey, 1, "jobs_All", jobsFetcher);

    enqueue(`outgoings_${cleanClientId}`, 2, "outgoings", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_outgoings", clientSheetId: cleanClientId })
      });
      const d = await res.json();
      if (d.success) setCachedClientData(cleanClientId, "outgoings", d, fetchEpoch);
      return d;
    });

    if (cleanMasterId) {
      enqueue(`outgoings_inbox_${cleanMasterId}`, 2, "outgoings_inbox", async () => {
        const fetchEpoch = getCacheEpoch();
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "get_outgoings_inbox", clientSheetId: cleanClientId, masterSheetId: cleanMasterId })
        });
        const d = await res.json();
        if (d.success) setCachedClientData(cleanClientId, "outgoings_inbox", d, fetchEpoch);
        return d;
      });
    }

    enqueue(`direct_costs_jobs_${cleanClientId}`, 2, "direct_costs_jobs_active", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_direct_costs_jobs", clientSheetId: cleanClientId, showAll: false })
      });
      const d = await res.json();
      if (d.success) setCachedClientData(cleanClientId, "direct_costs_jobs_active", d, fetchEpoch);
      return d;
    });

    enqueue(`inv_jobs_${cleanClientId}`, 2, "invoice_jobs_active", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_invoice_jobs", clientSheetId: cleanClientId, showAll: false })
      });
      const d = await res.json();
      if (d.success) setCachedClientData(cleanClientId, "invoice_jobs_active", d, fetchEpoch);
      return d;
    });

    if (cleanMasterId) {
      enqueue(`inv_inbox_${cleanMasterId}`, 2, "invoices_inbox", async () => {
        const fetchEpoch = getCacheEpoch();
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "get_invoices_inbox", clientSheetId: cleanClientId, masterSheetId: cleanMasterId })
        });
        const d = await res.json();
        if (d.success) setCachedClientData(cleanClientId, "invoices_inbox", d, fetchEpoch);
        return d;
      });
    }

    enqueue(`retainer_jobs_${cleanClientId}`, 2, "retainer_jobs", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_retainer_jobs", clientSheetId: cleanClientId })
      });
      const d = await res.json();
      if (d.success) setCachedClientData(cleanClientId, "retainer_jobs", d, fetchEpoch);
      return d;
    });

    // ── PRIORITY 3: Pulse Views (Payload, Performance, Key Data, Cashflow, Budget Overview)
    enqueue(`portal_payload_${cleanClientId}`, 3, "portal_payload", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/payload?clientSheetId=${encodeURIComponent(cleanClientId)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success && d.payload) {
        setCachedClientData(cleanClientId, "portal_payload", d.payload, fetchEpoch);
        if (d.performanceData) {
          setCachedClientData(cleanClientId, "portal_perf", d.performanceData, fetchEpoch);
        }
      }
      return d;
    });

    enqueue(`portal_perf_${cleanClientId}`, 3, "portal_perf", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/performance?clientSheetId=${encodeURIComponent(cleanClientId)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success && d.data) setCachedClientData(cleanClientId, "portal_perf", d.data, fetchEpoch);
      return d;
    });

    enqueue(`portal_key_${cleanClientId}`, 3, "portal_key_data", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/key-data?clientSheetId=${encodeURIComponent(cleanClientId)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success && d.data) setCachedClientData(cleanClientId, "portal_key_data", d.data, fetchEpoch);
      return d;
    });

    enqueue(`portal_cash_${cleanClientId}`, 3, "portal_cash", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/cash?clientSheetId=${encodeURIComponent(cleanClientId)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success && d.data) setCachedClientData(cleanClientId, "portal_cash", d.data, fetchEpoch);
      return d;
    });

    enqueue(`portal_budget_${cleanClientId}`, 3, "portal_budget", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/budget?clientSheetId=${encodeURIComponent(cleanClientId)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success && d.data) setCachedClientData(cleanClientId, "portal_budget", d.data, fetchEpoch);
      return d;
    });

    // ── PRIORITY 4: Deep Edit Screens (Salaries, Expenses, New Business to Find, Budget, Cash)
    if (cleanMasterId) {
      enqueue(`salaries_${cleanClientId}`, 4, "salaries", async () => {
        const fetchEpoch = getCacheEpoch();
        const res = await fetch(
          `/api/pma/salaries?clientName=${encodeURIComponent(clientName)}&masterSheetId=${encodeURIComponent(cleanMasterId)}&clientSheetId=${encodeURIComponent(cleanClientId)}`
        );
        const d = await res.json();
        if (d.success) setCachedClientData(cleanClientId, "salaries", d, fetchEpoch);
        return d;
      });
    }

    enqueue(`expenses_${cleanClientId}`, 4, "expenses", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/pma/expenses?clientName=${encodeURIComponent(clientName)}&clientSheetId=${encodeURIComponent(cleanClientId)}`
      );
      const d = await res.json();
      if (d.success) setCachedClientData(cleanClientId, "expenses", d, fetchEpoch);
      return d;
    });

    enqueue(`nbtofind_${cleanClientId}`, 4, "nbtofind", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/pma/nbtofind?clientName=${encodeURIComponent(clientName)}&clientSheetId=${encodeURIComponent(cleanClientId)}`
      );
      const d = await res.json();
      if (d.success) setCachedClientData(cleanClientId, "nbtofind", d, fetchEpoch);
      return d;
    });

    enqueue(`budget_${cleanClientId}`, 4, "budget", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "get_client_view_data",
          clientSheetId: cleanClientId,
          masterSheetId: cleanMasterId || undefined,
          clientName: clientName || undefined,
          tab: "budget",
        }),
      });
      const d = await res.json();
      if (d.success) setCachedClientData(cleanClientId, "budget", d, fetchEpoch);
      return d;
    });

    enqueue(`cash_${cleanClientId}`, 4, "cash", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/pma/cash?clientName=${encodeURIComponent(clientName)}&clientSheetId=${encodeURIComponent(cleanClientId)}`
      );
      const d = await res.json();
      if (d.success) setCachedClientData(cleanClientId, "cash", d, fetchEpoch);
      return d;
    });

    enqueue(`vat_${cleanClientId}`, 4, "vat", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/pma/vat?clientName=${encodeURIComponent(clientName)}&clientSheetId=${encodeURIComponent(cleanClientId)}`
      );
      const d = await res.json();
      if (d.success) setCachedClientData(cleanClientId, "vat", d, fetchEpoch);
      return d;
    });

    // Start sequential processing loop after initial PMA page load has settled (1.8s)
    // so PMA Home Page alert counts and active user requests get 100% uncontested priority.
    scheduleNextQueueTask(1800);
  }, [cleanSheetId, getCacheEpoch, getCachedClientData, setCachedClientData, scheduleNextQueueTask]);

  // Automatically trigger background preloading whenever managedClient changes
  const prevManagedClientIdRef = useRef(null);
  useEffect(() => {
    if (managedClient?.clientSheetId) {
      prevManagedClientIdRef.current = managedClient.clientSheetId;
      preloadClientData(managedClient);
    } else if (prevManagedClientIdRef.current) {
      prevManagedClientIdRef.current = null;
      activeClientIdRef.current = null;
      if (queueTimerRef.current) clearTimeout(queueTimerRef.current);
      queueRef.current = [];
      queuedTaskMapRef.current.clear();
    }
  }, [managedClient, preloadClientData]);

  const value = {
    user, setUser,
    automationCommanderSheetId,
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
    cleanSheetId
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