import { useState, useCallback, useEffect, useRef } from "react";

const STORAGE_KEY_PREFIX = "pulse_activity_swr_v1:";

function getScopedActivityStoragePrefix() {
  if (typeof window === "undefined") return STORAGE_KEY_PREFIX;
  try {
    const raw = localStorage.getItem("pma_user");
    const parsed = raw ? JSON.parse(raw) : window.__PULSE_SESSION_USER__;
    const email = String(parsed?.email || "").trim().toLowerCase();
    const role = String(parsed?.role || "").trim().toLowerCase();
    if (email) return `${STORAGE_KEY_PREFIX}${email}:${role}:`;
  } catch { }
  return "";
}

function hasRenderableEvents(data, clientScope = "ALL") {
  if (!data || typeof data !== "object") return false;
  if (clientScope && clientScope !== "ALL") {
    return Array.isArray(data.clients?.[clientScope]?.events) && data.clients[clientScope].events.length > 0;
  }
  if (Array.isArray(data.allEvents) && data.allEvents.length > 0) return true;
  return Object.values(data.clients || {}).some(
    (c) => Array.isArray(c?.events) && c.events.length > 0
  );
}

function prepareCompactActivitySnapshot(data, targetClient) {
  if (!data) return null;
  // If targetClient is not ALL, store in unified schema matching localStorage reader
  if (targetClient && targetClient !== "ALL") {
    const rawEvents = data.clients?.[targetClient]?.events || data.events || [];
    const events = rawEvents.slice(0, 50).map(e => ({
      id: e.id,
      timestamp: e.timestamp,
      timestampMs: e.timestampMs,
      relativeTime: e.relativeTime,
      clientName: e.clientName,
      category: e.category,
      source: e.source,
      action: e.action,
      summary: e.summary,
      isRoutine: e.isRoutine,
      userEmail: e.userEmail,
      author: e.author,
      ...(typeof e.isAdminActivity === "boolean" ? { isAdminActivity: e.isAdminActivity } : {}),
      structuredDetails: e.structuredDetails ? {
        type: e.structuredDetails.type,
        pmaAction: e.structuredDetails.pmaAction,
        pulseAction: e.structuredDetails.pulseAction
      } : undefined
    }));
    return {
      clients: {
        [targetClient]: {
          totalEvents: data.clients?.[targetClient]?.totalEvents || data.totalEvents || events.length,
          events,
        },
      },
      allEvents: [],
      cachedAt: data.cachedAt,
    };
  }

  // ALL clients: compact each client's latest events for instant card rendering
  const compactClients = {};
  for (const [cName, cInfo] of Object.entries(data.clients || {})) {
    compactClients[cName] = {
      totalEvents: cInfo.totalEvents || (cInfo.events || []).length,
      events: (cInfo.events || []).slice(0, 20).map(e => ({
        id: e.id,
        timestamp: e.timestamp,
        timestampMs: e.timestampMs,
        relativeTime: e.relativeTime,
        clientName: e.clientName,
        category: e.category,
        source: e.source,
        action: e.action,
        summary: e.summary,
        isRoutine: e.isRoutine,
        userEmail: e.userEmail,
        author: e.author,
        ...(typeof e.isAdminActivity === "boolean" ? { isAdminActivity: e.isAdminActivity } : {}),
        structuredDetails: e.structuredDetails ? {
          type: e.structuredDetails.type,
          pmaAction: e.structuredDetails.pmaAction,
          pulseAction: e.structuredDetails.pulseAction
        } : undefined
      }))
    };
  }

  return {
    clients: compactClients,
    allEvents: (data.allEvents || []).slice(0, 50).map(e => ({
      id: e.id,
      timestamp: e.timestamp,
      timestampMs: e.timestampMs,
      relativeTime: e.relativeTime,
      clientName: e.clientName,
      category: e.category,
      source: e.source,
      action: e.action,
      summary: e.summary,
      isRoutine: e.isRoutine,
      userEmail: e.userEmail,
      author: e.author,
      ...(typeof e.isAdminActivity === "boolean" ? { isAdminActivity: e.isAdminActivity } : {})
    })),
    cachedAt: data.cachedAt
  };
}

export function useActivity(allOutgoingsClients) {
  // 1. Synchronous 0ms load from localStorage on very first mount
  const [activityData, setActivityData] = useState(() => {
    if (typeof window === "undefined") return { clients: {}, allEvents: [], cachedAt: null };
    try {
      const prefix = getScopedActivityStoragePrefix();
      const saved = prefix ? localStorage.getItem(`${prefix}ALL:normal`) : null;
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && (parsed.allEvents?.length > 0 || Object.keys(parsed.clients || {}).length > 0)) {
          return parsed;
        }
      }
    } catch {
      // LocalStorage fallback
    }
    return { clients: {}, allEvents: [], cachedAt: null };
  });

  const [selectedClient, setSelectedClient] = useState("ALL");
  const [includeRoutine, setIncludeRoutine] = useState(false);
  const [excludeAdmin, setExcludeAdmin] = useState(false);
  const [selectedEventType, setSelectedEventType] = useState("all");
  const [isLoading, setIsLoading] = useState(() => !hasRenderableEvents(activityData, "ALL"));
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [expandedEvents, setExpandedEvents] = useState(new Set());

  // Keep live references so loadActivity can stay completely stable
  const activityDataRef = useRef(activityData);
  activityDataRef.current = activityData;
  const selectedClientRef = useRef(selectedClient);
  selectedClientRef.current = selectedClient;
  const includeRoutineRef = useRef(includeRoutine);
  includeRoutineRef.current = includeRoutine;
  const selectedEventTypeRef = useRef(selectedEventType);
  selectedEventTypeRef.current = selectedEventType;
  const allOutgoingsClientsRef = useRef(allOutgoingsClients);
  allOutgoingsClientsRef.current = allOutgoingsClients;
  const latestActivityReqIdRef = useRef(0);

  // 2. Load cached data from localStorage when client or routine filter changes (only when unfiltered)
  useEffect(() => {
    if (selectedEventTypeRef.current && selectedEventTypeRef.current !== "all") return;
    try {
      const prefix = getScopedActivityStoragePrefix();
      const storageKey = prefix ? `${prefix}${selectedClient}:${includeRoutine ? "routine" : "normal"}` : "";
      const saved = storageKey ? localStorage.getItem(storageKey) : null;
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && (parsed.allEvents?.length > 0 || Object.keys(parsed.clients || {}).length > 0)) {
          setActivityData(parsed);
        }
      }
    } catch {
      // LocalStorage access fallback
    }
  }, [selectedClient, includeRoutine]);

  const toggleExpand = useCallback((eventId) => {
    setExpandedEvents((prev) => {
      const next = new Set(prev);
      if (next.has(eventId)) {
        next.delete(eventId);
      } else {
        next.add(eventId);
      }
      return next;
    });
  }, []);

  const loadActivity = useCallback(
    async (options = {}) => {
      const reqId = ++latestActivityReqIdRef.current;
      const currentSelectedClient = selectedClientRef.current;
      const currentIncludeRoutine = includeRoutineRef.current;
      const currentClients = allOutgoingsClientsRef.current;
      const currentData = activityDataRef.current;

      const targetClient = options.clientName !== undefined ? options.clientName : currentSelectedClient;
      const targetRoutine = options.includeRoutine !== undefined ? options.includeRoutine : currentIncludeRoutine;
      const targetEventType = String(
        options.eventType !== undefined ? options.eventType : selectedEventTypeRef.current || "all"
      ).trim().toLowerCase() || "all";
      const isForce = !!options.forceRefresh;

      try {
        const hasExistingForTarget = hasRenderableEvents(currentData, targetClient);
        if (!hasExistingForTarget) {
          setIsLoading(true);
          setIsRefreshing(false);
        } else {
          setIsRefreshing(true);
        }

        setError("");

        const payload = {
          action: "get_activity",
          clientName: targetClient,
          includeRoutine: targetRoutine,
          eventType: targetEventType,
          forceRefresh: isForce,
          clients: (currentClients || []).map(c => ({
            ...(c.clientId ? { clientId: c.clientId } : {}),
            clientName: c.clientName,
          }))
        };

        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });

        const json = await res.json();
        if (latestActivityReqIdRef.current !== reqId) return null;
        if (!json.success) {
          throw new Error(json.error || "Failed to load activity");
        }

        let updatedData;
        if (targetClient && targetClient !== "ALL") {
          // Single client response (compute synchronously from ref so snapshot & return value are defined under React 18 batching)
          const clientResult = json.data || {};
          const prev = activityDataRef.current || { clients: {}, allEvents: [], cachedAt: null };
          updatedData = {
            ...prev,
            clients: {
              ...(prev.clients || {}),
              [targetClient]: {
                events: clientResult.events || [],
                totalEvents: clientResult.totalEvents || 0
              }
            },
            cachedAt: clientResult.cachedAt || prev.cachedAt || new Date().toISOString()
          };
          setActivityData(updatedData);
        } else {
          // All clients response
          updatedData = json.data || { clients: {}, allEvents: [], cachedAt: null };
          setActivityData(updatedData);
        }


        // Save compact snapshot to persistent localStorage ONLY for unfiltered ("all") views
        if (targetEventType === "all") {
          try {
            if (updatedData) {
              const prefix = getScopedActivityStoragePrefix();
              if (prefix) {
                const storageKey = `${prefix}${targetClient}:${targetRoutine ? "routine" : "normal"}`;
                const compactSnapshot = prepareCompactActivitySnapshot(updatedData, targetClient);
                localStorage.setItem(storageKey, JSON.stringify(compactSnapshot));
              }
            }
          } catch {
            // Local storage quota or unavailable fallback
          }
        }

        return updatedData;
      } catch (err) {
        if (latestActivityReqIdRef.current !== reqId) return null;
        console.error("loadActivity error:", err);
        setError(err.message || "Failed to load activity feed");
      } finally {
        if (latestActivityReqIdRef.current === reqId) {
          setIsLoading(false);
          setIsRefreshing(false);
        }
      }
    },
    []
  );

  return {
    activityData,
    selectedClient,
    setSelectedClient,
    includeRoutine,
    setIncludeRoutine,
    excludeAdmin,
    setExcludeAdmin,
    selectedEventType,
    setSelectedEventType,
    isLoading,
    isRefreshing,
    error,
    expandedEvents,
    toggleExpand,
    loadActivity
  };
}
