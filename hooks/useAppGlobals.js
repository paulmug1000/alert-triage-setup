import React, { createContext, useContext, useState, useEffect, useRef, useCallback, useMemo } from "react";
import { createPmaClientCacheStore, readScopedLocalCache, writeScopedLocalCache } from "../utils/pmaClientCacheStore";
import { resolveNextManagedClient } from "../utils/managedClientState";
import {
  broadcastClientDataChanged,
  subscribeClientDataChanged,
  expandPmaInvalidationDataTypes,
} from "../utils/clientDataSync";
import {
  hydratePortalKeyDataPayload,
  hydratePortalInvoicesPayload,
  hydratePortalDirectCostsPayload,
} from "../utils/portalPayloadCompact";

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
        const sessionUser = window.__PULSE_SESSION_USER__ || null;
        const list = readScopedLocalCache("pulse_cached_all_clients", sessionUser, {
          requireSysAdminMatch: true,
        });
        if (Array.isArray(list) && list.length > 0) {
          const isFullAdmin = Boolean(sessionUser?.isAdmin || sessionUser?.role === "Admin");
          const missingUuid = list.some((c) => !c?.clientId || !UUID_KEY_RE.test(String(c.clientId).trim()));
          if (missingUuid) {
            localStorage.removeItem("pulse_cached_all_clients");
            return {};
          }
          const assignedSet = Array.isArray(sessionUser?.assignedClients)
            ? new Set(sessionUser.assignedClients.map((n) => String(n || "").trim().toLowerCase()))
            : null;
          const hasWildcard = Boolean(assignedSet?.has("*"));
          const map = {};
          for (const c of list) {
            if (!c?.clientName) continue;
            if (sessionUser && !isFullAdmin && !hasWildcard) {
              if (!assignedSet?.has(String(c.clientName).trim().toLowerCase())) continue;
            }
            map[c.clientName] = c;
          }
          return map;
        }
      } catch { }
    }
    return {};
  });

  const [managedClient, setManagedClientState] = useState(() => {
    if (typeof window !== "undefined") {
      try {
        const sessionUser = window.__PULSE_SESSION_USER__ || null;
        const parsed = readScopedLocalCache("pma_managed_client", sessionUser, {
          requireSysAdminMatch: true,
        });
        const hasValidName = typeof parsed?.clientName === "string" && parsed.clientName.trim().length > 0;
        if (!parsed || !hasValidName || !parsed.clientId || !UUID_KEY_RE.test(String(parsed.clientId).trim())) {
          localStorage.removeItem("pma_managed_client");
          return null;
        }
        const isFullAdmin = Boolean(sessionUser?.isAdmin || sessionUser?.role === "Admin");
        if (sessionUser && !isFullAdmin) {
          const assignedSet = Array.isArray(sessionUser?.assignedClients)
            ? new Set(sessionUser.assignedClients.map((n) => String(n || "").trim().toLowerCase()))
            : null;
          const hasWildcard = Boolean(assignedSet?.has("*"));
          if (!hasWildcard && !assignedSet?.has(parsed.clientName.trim().toLowerCase())) {
            localStorage.removeItem("pma_managed_client");
            return null;
          }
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
    setManagedClientState((prev) => {
      const next = resolveNextManagedClient(prev, clientOrName, allClientsMapRef.current);
      if (!next) {
        if (typeof window !== "undefined") {
          try { localStorage.removeItem("pma_managed_client"); } catch { }
        }
        return null;
      }
      if (next === prev) return prev;
      if (typeof window !== "undefined") {
        try { writeScopedLocalCache("pma_managed_client", user || window.__PULSE_SESSION_USER__, next); } catch { }
      }
      return next;
    });
  }, [user]);

  // Keep managedClient UUID, name, directCostsMode, and Wave 10 dual direct-cost flags in sync with allClientsMap
  useEffect(() => {
    if ((managedClient?.clientName || managedClient?.clientId) && allClientsMap) {
      const targetId = String(managedClient.clientId || "").trim();
      const targetName = String(managedClient.clientName || "").toLowerCase();
      const match =
        (managedClient.clientName && Object.prototype.hasOwnProperty.call(allClientsMap, managedClient.clientName)
          ? allClientsMap[managedClient.clientName]
          : null) ||
        Object.values(allClientsMap).find(
          (c) =>
            (targetId && String(c?.clientId || "").trim() === targetId) ||
            (targetName && c?.clientName?.toLowerCase() === targetName)
        );
      if (match) {
        const w10Changed =
          typeof match.wave10DirectCostsActive === "boolean" &&
          match.wave10DirectCostsActive !== managedClient.wave10DirectCostsActive;
        const dualV2Changed =
          typeof match.isDualDirectCostsV2 === "boolean" &&
          match.isDualDirectCostsV2 !== managedClient.isDualDirectCostsV2;
        const contrChanged =
          typeof match.useDirectContractorCosts === "boolean" &&
          match.useDirectContractorCosts !== managedClient.useDirectContractorCosts;
        const ptChanged =
          typeof match.useDirectPassthroughCosts === "boolean" &&
          match.useDirectPassthroughCosts !== managedClient.useDirectPassthroughCosts;
        if (
          match.clientId !== managedClient.clientId ||
          (match.clientName && match.clientName !== managedClient.clientName) ||
          (match.directCostsMode && match.directCostsMode !== managedClient.directCostsMode) ||
          w10Changed ||
          dualV2Changed ||
          contrChanged ||
          ptChanged
        ) {
          setManagedClientState((prev) => {
            const next = prev ? ({ ...prev, ...match }) : match;
            if (typeof window !== "undefined") {
              try { writeScopedLocalCache("pma_managed_client", user || window.__PULSE_SESSION_USER__, next); } catch { }
            }
            return next;
          });
        }
      }
    }
  }, [
    allClientsMap,
    managedClient?.clientName,
    managedClient?.clientId,
    managedClient?.directCostsMode,
    managedClient?.wave10DirectCostsActive,
    managedClient?.isDualDirectCostsV2,
    managedClient?.useDirectContractorCosts,
    managedClient?.useDirectPassthroughCosts,
    user,
  ]);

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

  const addAssignedAppId = useCallback((id, clientName) => {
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
  }, [ASSIGNED_APP_ID_TTL_MS]);

  const removeAssignedAppId = useCallback((idOrIds, clientName) => {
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
  }, [ASSIGNED_APP_ID_TTL_MS]);

  const clearAssignedAppIds = useCallback(() => {
    setAssignedAppIds(new Set());
    setAssignedByClient({});
    if (typeof window !== "undefined") {
      try { localStorage.removeItem("pulse_assignedAppIds"); } catch { }
    }
  }, []);

  // ── PMA GLOBAL CLIENT DATA CACHE & PRIORITIZED BACKGROUND QUEUE ─────────
  const clientCacheStoreRef = useRef(null);
  if (!clientCacheStoreRef.current) {
    clientCacheStoreRef.current = createPmaClientCacheStore(20);
  }
  const inFlightPrefetchesRef = useRef(new Map());
  const inFlightMetaRef = useRef(new Map());
  const managedClientRef = useRef(managedClient);
  const queueRef = useRef([]);
  const queuedTaskMapRef = useRef(new Map());
  const activeBgCountRef = useRef(0);
  const activeClientIdRef = useRef(null);
  const foregroundActiveCountRef = useRef(0);
  const queueTimerRef = useRef(null);

  const isPortalSurfacePath = () => {
    if (typeof window === "undefined") return false;
    const p = window.location.pathname || "";
    return p.startsWith("/pulse") || p.startsWith("/portal");
  };

  const purgeClientCacheStore = useCallback(() => {
    clientCacheStoreRef.current = createPmaClientCacheStore(20);
    queueRef.current = [];
    queuedTaskMapRef.current.clear();
    inFlightPrefetchesRef.current.clear();
    inFlightMetaRef.current.clear();
    if (queueTimerRef.current) {
      clearTimeout(queueTimerRef.current);
      queueTimerRef.current = null;
    }
  }, []);

  // Keep AppGlobalsProvider user state synced with useAuth across both /pma and /pulse
  const prevUserScopeRef = useRef(null);
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onSessionStateChanged = (event) => {
      const detail = event?.detail || {};
      const nextUser = detail.authenticated && detail.user && typeof detail.user === "object"
        ? detail.user
        : null;
      const nextEmail = String(nextUser?.email || "").trim().toLowerCase();
      const prevEmail = String(prevUserScopeRef.current || "").split("::")[0];
      if (!detail.authenticated || !nextUser || (prevEmail && nextEmail !== prevEmail)) {
        purgeClientCacheStore();
        setManagedClientState(null);
        setAllClientsMap({});
        try { localStorage.removeItem("pma_managed_client"); } catch { }
        try { localStorage.removeItem("pulse_assignedAppIds"); } catch { }
      }
      setUser(nextUser);
    };
    const onMobileAuthComplete = (event) => {
      const nextUser = event?.detail?.user && typeof event.detail.user === "object"
        ? event.detail.user
        : null;
      const nextEmail = String(nextUser?.email || "").trim().toLowerCase();
      const prevEmail = String(prevUserScopeRef.current || "").split("::")[0];
      purgeClientCacheStore();
      if (!nextUser || (prevEmail && nextEmail !== prevEmail)) {
        setManagedClientState(null);
        setAllClientsMap({});
        try { localStorage.removeItem("pma_managed_client"); } catch { }
        try { localStorage.removeItem("pulse_assignedAppIds"); } catch { }
      }
      setUser(nextUser);
    };
    window.addEventListener("pulse:session-state-changed", onSessionStateChanged);
    window.addEventListener("pulse:mobile-auth-complete", onMobileAuthComplete);
    return () => {
      window.removeEventListener("pulse:session-state-changed", onSessionStateChanged);
      window.removeEventListener("pulse:mobile-auth-complete", onMobileAuthComplete);
    };
  }, [purgeClientCacheStore]);

  // Clear all cached client data whenever the authenticated user changes or logs out
  useEffect(() => {
    const nextScope = user?.email ? `${String(user.email).trim().toLowerCase()}::${String(user.role || "")}` : "";
    if (prevUserScopeRef.current !== null && prevUserScopeRef.current !== nextScope) {
      purgeClientCacheStore();
    }
    prevUserScopeRef.current = nextScope;
  }, [user?.email, user?.role, purgeClientCacheStore]);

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

  // ── SEQUENTIAL BACKGROUND QUEUE RUNNER (MAX 1, 350MS GAP) ───────────────────
  const MAX_BG_CONCURRENCY = 1;

  const runNextQueueTask = useCallback(() => {
    if (isPortalSurfacePath()) {
      queueRef.current = [];
      queuedTaskMapRef.current.clear();
      return;
    }

    const currentClientId = activeClientIdRef.current;
    if (!currentClientId) {
      queueRef.current = [];
      queuedTaskMapRef.current.clear();
      return;
    }

    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      if (queueTimerRef.current) clearTimeout(queueTimerRef.current);
      queueTimerRef.current = setTimeout(() => {
        runNextQueueTask();
      }, 600);
      return;
    }

    // If user is actively performing a foreground fetch, pause background tasks
    if (foregroundActiveCountRef.current > 0) {
      if (queueTimerRef.current) clearTimeout(queueTimerRef.current);
      queueTimerRef.current = setTimeout(() => {
        runNextQueueTask();
      }, 400);
      return;
    }

    if (queueRef.current.length === 0 || activeBgCountRef.current >= MAX_BG_CONCURRENCY) {
      return;
    }

    // Sort: highest priority first (1 = Jobs, 2 = Core unified views, 3 = Views & Commissions, 4 = Deep Edit)
    queueRef.current.sort((a, b) => a.priority - b.priority);

    const launchSingleTask = (task) => {
      if (!task || task.clientId !== activeClientIdRef.current) return false;
      if (task.dataType) {
        const cached = getCachedClientData(task.clientId, task.dataType);
        if (cached && !cached.isStale) return false;
      }
      if (task.dataType === "jobs_All") {
        const fullKey = getCachedClientData(task.clientId, "portal_key_data");
        if ((fullKey && !fullKey.isStale) || inFlightPrefetchesRef.current.has(`portal_key_${task.clientId}`)) {
          return false;
        }
      }
      if (inFlightPrefetchesRef.current.has(task.key)) return false;

      activeBgCountRef.current += 1;
      const promise = (async () => {
        try {
          return await task.fetcher();
        } catch (err) {
          console.warn(`[Background Preload] Task failed for ${task.key}:`, err?.message);
        } finally {
          inFlightPrefetchesRef.current.delete(task.key);
          inFlightMetaRef.current.delete(task.key);
          activeBgCountRef.current = Math.max(0, activeBgCountRef.current - 1);
          if (queueRef.current.length > 0 && activeClientIdRef.current && activeBgCountRef.current < MAX_BG_CONCURRENCY) {
            if (queueTimerRef.current) clearTimeout(queueTimerRef.current);
            const delayMs = activeClientIdRef.current === currentClientId ? 350 : 50;
            queueTimerRef.current = setTimeout(() => {
              runNextQueueTask();
            }, delayMs);
          }
        }
      })();

      inFlightMetaRef.current.set(task.key, { clientId: task.clientId, dataType: task.dataType });
      inFlightPrefetchesRef.current.set(task.key, promise);
      return true;
    };

    while (queueRef.current.length > 0 && activeBgCountRef.current < MAX_BG_CONCURRENCY) {
      const task = queueRef.current.shift();
      if (!task) break;
      queuedTaskMapRef.current.delete(task.key);
      launchSingleTask(task);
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
      scheduleNextQueueTask(400);
    }
  }, [scheduleNextQueueTask]);

  // ── INSTANT USER PRIORITY PROMOTION ────────────────────────────────────────
  // When a user navigates to ANY screen, this immediately promotes any queued task
  // to run INSTANTLY with maximum priority while pausing the background runner.
  const getInFlightPrefetch = useCallback((key) => {
    // 1. Is it currently in flight right now?
    if (inFlightPrefetchesRef.current.has(key)) {
      const existing = inFlightPrefetchesRef.current.get(key);
      if (existing && !existing._fgTracked) {
        existing._fgTracked = true;
        foregroundActiveCountRef.current += 1;
        if (queueTimerRef.current) {
          clearTimeout(queueTimerRef.current);
          queueTimerRef.current = null;
        }
        existing.finally(() => {
          foregroundActiveCountRef.current = Math.max(0, foregroundActiveCountRef.current - 1);
          if (foregroundActiveCountRef.current === 0 && queueRef.current.length > 0 && activeClientIdRef.current) {
            scheduleNextQueueTask(400);
          }
        });
      }
      return existing;
    }

    // 2. Is it waiting in the background queue? Promote and execute NOW!
    const queuedTask = queuedTaskMapRef.current.get(key);
    if (queuedTask) {
      queuedTaskMapRef.current.delete(key);
      queueRef.current = queueRef.current.filter((t) => t.key !== key);

      foregroundActiveCountRef.current += 1;
      if (queueTimerRef.current) {
        clearTimeout(queueTimerRef.current);
        queueTimerRef.current = null;
      }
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
          // Resume remaining background tasks after foreground fetch completes and paints
          if (foregroundActiveCountRef.current === 0 && queueRef.current.length > 0 && activeClientIdRef.current) {
            scheduleNextQueueTask(400);
          }
        }
      })();

      /** @type {any} */ (promise)._fgTracked = true;
      inFlightMetaRef.current.set(key, { clientId: queuedTask.clientId, dataType: queuedTask.dataType });
      inFlightPrefetchesRef.current.set(key, promise);
      return promise;
    }

    return null;
  }, [scheduleNextQueueTask]);

  const hasActiveInFlightFetch = useCallback((key) => {
    return inFlightPrefetchesRef.current.has(key);
  }, []);

  const safeFetchOnce = useCallback((key, fetcher, isPriority = false, meta = null) => {
    if (isPriority) {
      const promoted = getInFlightPrefetch(key);
      if (promoted) return promoted;
    } else if (inFlightPrefetchesRef.current.has(key)) {
      return inFlightPrefetchesRef.current.get(key);
    }

    if (queuedTaskMapRef.current.has(key)) {
      queuedTaskMapRef.current.delete(key);
      queueRef.current = queueRef.current.filter((t) => t.key !== key);
    }

    if (isPriority) {
      foregroundActiveCountRef.current += 1;
      if (queueTimerRef.current) {
        clearTimeout(queueTimerRef.current);
        queueTimerRef.current = null;
      }
    }

    const p = /** @type {any} */ ((async () => {
      try {
        return await fetcher();
      } catch (err) {
        console.warn(`[PMA Fetch Warning] ${key}:`, err?.message);
        throw err;
      } finally {
        inFlightPrefetchesRef.current.delete(key);
        inFlightMetaRef.current.delete(key);
        if (isPriority) {
          foregroundActiveCountRef.current = Math.max(0, foregroundActiveCountRef.current - 1);
          if (foregroundActiveCountRef.current === 0 && queueRef.current.length > 0 && activeClientIdRef.current) {
            scheduleNextQueueTask(400);
          }
        }
      }
    })());

    p._fgTracked = Boolean(isPriority);
    if (meta && typeof meta === "object") {
      inFlightMetaRef.current.set(key, meta);
    }
    inFlightPrefetchesRef.current.set(key, p);
    return p;
  }, [getInFlightPrefetch, scheduleNextQueueTask]);

  const prioritizeFetch = useCallback(async (key, fetcher, targetClientId = null, dataType = null) => {
    if (targetClientId && dataType) {
      const cached = getCachedClientData(targetClientId, dataType);
      if (cached && !cached.isStale) return cached.data;
    }
    const inFlight = getInFlightPrefetch(key);
    if (inFlight) return await inFlight;

    foregroundActiveCountRef.current++;
    const p = /** @type {any} */ ((async () => {
      try {
        return await fetcher();
      } catch (err) {
        console.warn(`[Prioritize Fetch Error] ${key}:`, err?.message);
        throw err;
      } finally {
        inFlightPrefetchesRef.current.delete(key);
        inFlightMetaRef.current.delete(key);
        foregroundActiveCountRef.current = Math.max(0, foregroundActiveCountRef.current - 1);
        scheduleNextQueueTask();
      }
    })());

    if (targetClientId && dataType) {
      inFlightMetaRef.current.set(key, { clientId: targetClientId, dataType });
    }
    inFlightPrefetchesRef.current.set(key, p);
    return await p;
  }, [getCachedClientData, getInFlightPrefetch, scheduleNextQueueTask]);

  // ── BACKGROUND PRELOADER (PACED & UNIFIED WITH PORTAL/PMA VIEWS) ───────────
  const preloadClientData = useCallback((client) => {
    if (isPortalSurfacePath()) return;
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

    // ── PRIORITY 1: Jobs (skip when full portal_key_data is already fresh or in flight)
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
      if (payload?.jobs && !Array.isArray(payload.jobs.all)) {
        payload.jobs = {
          ...payload.jobs,
          all: [...(payload.jobs.confirmed || []), ...(payload.jobs.pipeline || [])],
        };
      }
      if (!payload?.jobs) {
        throw new Error("Invalid jobs payload returned by server.");
      }
      if (d?.success) setCachedClientData(cid, "jobs_All", payload, fetchEpoch);
      return payload;
    };
    const existingFullKey = getCachedClientData(cid, "portal_key_data");
    if ((!existingFullKey || existingFullKey.isStale) && !inFlightPrefetchesRef.current.has(`portal_key_${cid}`)) {
      enqueue(jobsKey, 1, "jobs_All", jobsFetcher);
    }

    // ── PRIORITY 2: Unified PMA/Portal Core Views (Key Data first, then Invoices & Direct Costs)
    enqueue(`portal_key_${cid}`, 2, "portal_key_data", async () => {
      const fetchEpoch = getCacheEpoch();
      const cachedJobsForKey = getCachedClientData(cid, "jobs_All");
      const canOmitJobs = Boolean(cachedJobsForKey && !cachedJobsForKey.isStale && cachedJobsForKey.data?.jobs);
      const res = await fetch(
        `/api/portal/key-data?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}${canOmitJobs ? "&omitJobs=1" : ""}`
      );
      const d = await res.json();
      if (d.success && d.data) {
        if (!d.data.jobs && canOmitJobs && cachedJobsForKey?.data?.jobs) {
          d.data = { ...d.data, jobs: cachedJobsForKey.data.jobs };
        }
        d.data = hydratePortalKeyDataPayload(d.data);
        setCachedClientData(cid, "portal_key_data", d.data, fetchEpoch);
        const existingJobs = getCachedClientData(cid, "jobs_All");
        if (d.data?.jobs && (!existingJobs || existingJobs.isStale)) {
          setCachedClientData(cid, "jobs_All", d.data, fetchEpoch);
        }
        if (d.data?.outgoings) {
          setCachedClientData(cid, "portal_key_outgoings", d.data, fetchEpoch);
        }
        if (d.data?.nbtofind) {
          setCachedClientData(cid, "portal_key_nbtofind", d.data, fetchEpoch);
        }
      }
      return d;
    });

    enqueue(`portal_invoices_${cid}`, 2, "portal_invoices", async () => {
      const fetchEpoch = getCacheEpoch();
      const cachedKd = getCachedClientData(cid, "portal_key_data")?.data || getCachedClientData(cid, "jobs_All")?.data;
      const fallbackJobs = cachedKd?.jobs
        ? [...(cachedKd.jobs.confirmed || []), ...(cachedKd.jobs.pipeline || [])]
        : null;
      const omitMap = Boolean(fallbackJobs && fallbackJobs.length > 0);
      const res = await fetch(
        `/api/portal/invoices?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}${omitMap ? "&omitJobsMap=1" : ""}`
      );
      const d = await res.json();
      if (d.success && d.data) {
        const hydrated = hydratePortalInvoicesPayload(d.data, { fallbackJobs });
        setCachedClientData(cid, "portal_invoices", hydrated, fetchEpoch);
        return { ...d, data: hydrated };
      }
      return d;
    });

    enqueue(`portal_direct_costs_${cid}`, 2, "portal_direct_costs", async () => {
      const fetchEpoch = getCacheEpoch();
      const cachedKd = getCachedClientData(cid, "portal_key_data")?.data || getCachedClientData(cid, "jobs_All")?.data;
      const fallbackJobs = cachedKd?.jobs
        ? [...(cachedKd.jobs.confirmed || []), ...(cachedKd.jobs.pipeline || [])]
        : null;
      const omitMap = Boolean(fallbackJobs && fallbackJobs.length > 0);
      const res = await fetch(
        `/api/portal/direct-costs?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}${omitMap ? "&omitJobsMap=1" : ""}`
      );
      const d = await res.json();
      if (d.success && d.data) {
        const hydrated = hydratePortalDirectCostsPayload(d.data, { fallbackJobs });
        setCachedClientData(cid, "portal_direct_costs", hydrated, fetchEpoch);
        return { ...d, data: hydrated };
      }
      return d;
    });

    // ── PRIORITY 3: Pulse Views & Commissions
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

    enqueue(`pma_commissions_${cid}`, 3, "pma_commissions", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/pma/commissions?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success) setCachedClientData(cid, "pma_commissions", d, fetchEpoch);
      return d;
    });

    // ── PRIORITY 4: Deep Edit Screens & Secondary View Helpers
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

    enqueue(`portal_lead_source_${cid}`, 4, "portal_lead_source", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/lead-source-analysis?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success && d.data) setCachedClientData(cid, "portal_lead_source", d.data, fetchEpoch);
      return d;
    });

    enqueue(`portal_cash_weekly_${cid}`, 4, "portal_cash_weekly", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/cash-weekly?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success && d.data) setCachedClientData(cid, "portal_cash_weekly", d.data, fetchEpoch);
      return d;
    });

    enqueue(`portal_payment_stats_${cid}`, 4, "portal_payment_stats", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/customer-payment-stats?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success) setCachedClientData(cid, "portal_payment_stats", d, fetchEpoch);
      return d;
    });

    enqueue(`portal_scenarios_${cid}`, 4, "portal_scenarios", async () => {
      const fetchEpoch = getCacheEpoch();
      const res = await fetch(
        `/api/portal/scenarios?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(clientName)}`
      );
      const d = await res.json();
      if (d.success && Array.isArray(d.scenarios)) setCachedClientData(cid, "portal_scenarios", d.scenarios, fetchEpoch);
      return d;
    });

    // Start sequential processing loop after initial PMA page load has settled (1.5s)
    // so PMA Home Page alert counts and active user requests get 100% uncontested priority.
    scheduleNextQueueTask(1500);
  }, [resolveClientCacheKey, getCacheEpoch, getCachedClientData, setCachedClientData, scheduleNextQueueTask]);

  // Automatically trigger background preloading whenever managedClient changes (never on /pulse or /portal)
  const prevManagedClientIdRef = useRef(null);
  useEffect(() => {
    if (isPortalSurfacePath()) return;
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
        const scopes = Array.isArray(event?.scopes) && event.scopes.length > 0 ? event.scopes : null;
        invalidateCachedClientData(cleanId, scopes, { fromBroadcast: true });
      }
    });
  }, [resolveClientCacheKey, invalidateCachedClientData]);

  const value = useMemo(() => ({
    user, setUser,
    assignedAppIds, setAssignedAppIds,
    assignedByClient, setAssignedByClient,
    addAssignedAppId,
    removeAssignedAppId,
    clearAssignedAppIds,
    outgoingsPullPendingRef,
    allClientsMap, setAllClientsMap,
    managedClient, setManagedClient,
    getCacheEpoch,
    getCachedClientData,
    setCachedClientData,
    invalidateCachedClientData,
    preloadClientData,
    getInFlightPrefetch,
    hasActiveInFlightFetch,
    safeFetchOnce,
    prioritizeFetch,
    pauseBackgroundPreload,
    resumeBackgroundPreload,
    resolveClientCacheKey
  }), [
    user,
    assignedAppIds,
    assignedByClient,
    addAssignedAppId,
    removeAssignedAppId,
    clearAssignedAppIds,
    allClientsMap,
    managedClient,
    setManagedClient,
    getCacheEpoch,
    getCachedClientData,
    setCachedClientData,
    invalidateCachedClientData,
    preloadClientData,
    getInFlightPrefetch,
    hasActiveInFlightFetch,
    safeFetchOnce,
    prioritizeFetch,
    pauseBackgroundPreload,
    resumeBackgroundPreload,
    resolveClientCacheKey
  ]);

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