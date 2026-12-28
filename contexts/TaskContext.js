import React, { createContext, useContext, useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useTasks as useBaseTasks } from '../hooks/useTasks';
import { computeSnoozePresetIso } from '../utils/helpers';

const TaskContext = createContext();

export function TaskProvider({ children, managedClient }) {
  const taskState = useBaseTasks();
  const inFlightLoadRef = useRef(null);
  const inFlightCountRef = useRef(null);
  const lastFetchedAtRef = useRef(0);
  const notesSeqRef = useRef(0);
  const notesAbortRef = useRef(null);
  const lastManagedClientRef = useRef(String(managedClient?.clientName || "").trim());

  const [navTaskCount, setNavTaskCount] = useState(0);
  const [snoozedTaskCount, setSnoozedTaskCount] = useState(0);
  const [otherActiveTaskCount, setOtherActiveTaskCount] = useState(0);
  const [otherSnoozedTaskCount, setOtherSnoozedTaskCount] = useState(0);
  const [resolvedTaskCount, setResolvedTaskCount] = useState(0);
  const [tasksLoadedAt, setTasksLoadedAt] = useState(0);
  const [alertNotesByKey, setAlertNotesByKey] = useState({});

  const openSnoozeModal = useCallback((alert, isProactive = false, isInfo = false, editSnoozeMeta = null) => {
    taskState.setTaskModalAlert(alert);
    taskState.setTaskModalIsProactive(isProactive);
    taskState.setTaskModalIsInfo(isInfo);
    taskState.setTaskModalNote("");
    taskState.setSnoozeModalEditMeta(editSnoozeMeta || null);
    let defaultDate = "";
    let defaultTime = "07:00";
    if (editSnoozeMeta?.snoozedUntil) {
      const d = new Date(editSnoozeMeta.snoozedUntil);
      if (!Number.isNaN(d.getTime())) {
        defaultDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        defaultTime = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
      }
    }
    if (!defaultDate) {
      const oneWeek = computeSnoozePresetIso("1_week");
      defaultDate = oneWeek ? oneWeek.slice(0, 10) : "";
    }
    taskState.setTaskModalSnoozeDate(defaultDate);
    taskState.setTaskModalSnoozeTime(defaultTime);
    taskState.setShowTaskModal(true);
    taskState.setTaskActionError("");
  }, [taskState]);

  const openCreateTaskModal = openSnoozeModal;

  const openAlertNotesModal = useCallback((target, isProactive = false, isInfo = false) => {
    if (!target) return;
    if (isProactive || isInfo) {
      taskState.setNotesModalTarget({
        ...target,
        isProactive: Boolean(isProactive || target.isProactive),
        isInfo: Boolean(isInfo || target.isInfo || target.isNoAction),
      });
      return;
    }
    taskState.setNotesModalTarget(target);
  }, [taskState]);

  const updateLocalAlertNotes = useCallback((keys, notes) => {
    const keyList = (Array.isArray(keys) ? keys : [keys]).filter(Boolean);
    if (keyList.length === 0) return;
    setAlertNotesByKey((prev) => {
      const next = { ...prev };
      for (const k of keyList) {
        next[k] = Array.isArray(notes) ? notes : [];
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const nextClient = String(managedClient?.clientName || "").trim();
    if (lastManagedClientRef.current !== nextClient) {
      lastManagedClientRef.current = nextClient;
      notesSeqRef.current += 1;
      if (notesAbortRef.current) {
        notesAbortRef.current.abort();
        notesAbortRef.current = null;
      }
      setAlertNotesByKey({});
    }
  }, [managedClient?.clientName]);

  useEffect(() => () => {
    if (notesAbortRef.current) {
      notesAbortRef.current.abort();
      notesAbortRef.current = null;
    }
  }, []);

  const loadClientAlertNotes = useCallback(async (clientName) => {
    const cleanClient = String(clientName || "").trim();
    if (!cleanClient) return;
    const seq = ++notesSeqRef.current;
    if (notesAbortRef.current) {
      notesAbortRef.current.abort();
    }
    const controller = new AbortController();
    notesAbortRef.current = controller;
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({ action: "get_alert_notes", clientName: cleanClient }),
      });
      const data = await res.json().catch(() => ({}));
      if (notesSeqRef.current !== seq) return;
      if (res.ok && data?.success) {
        setAlertNotesByKey((prev) => ({
          ...prev,
          ...(data.notesByHash || {}),
          ...(data.notesByAlertKey || {}),
        }));
      }
    } catch (err) {
      if (err?.name === "AbortError") return;
    }
  }, []);

  const getAlertNotesForItem = useCallback((alert) => {
    if (!alert) return [];
    const fp = alert.fingerprintHash || "";
    const aKey = alert.alertKey || alert.proactiveAlertKey || "";
    if (fp && Array.isArray(alertNotesByKey[fp])) return alertNotesByKey[fp];
    if (aKey && Array.isArray(alertNotesByKey[aKey])) return alertNotesByKey[aKey];
    if (Array.isArray(alert.alertNotes)) return alert.alertNotes;
    if (Array.isArray(alert.notes)) return alert.notes;
    return [];
  }, [alertNotesByKey]);

  const applyCountsFromResponse_ = useCallback((data) => {
    if (typeof data?.count === "number") {
      setSnoozedTaskCount(data.count);
    } else if (data?.counts) {
      setNavTaskCount(data.counts.active || 0);
      setSnoozedTaskCount(data.counts.snoozed || 0);
      setOtherActiveTaskCount(data.counts.otherActive || 0);
      setOtherSnoozedTaskCount(data.counts.otherSnoozed || 0);
      setResolvedTaskCount(data.counts.resolved || 0);
    }
  }, []);

  const lastFetchedClientRef = useRef("");
  const countSeqRef = useRef(0);
  const loadSeqRef = useRef(0);

  const refreshTaskCount = useCallback(async (bypassCache = false) => {
    const clientKey = `${managedClient?.clientId || ""}::${managedClient?.clientName || ""}`;
    if (!bypassCache && inFlightLoadRef.current && inFlightLoadRef.current._reqKey === `snoozed:${managedClient?.clientId || managedClient?.clientName || ""}`) {
      return inFlightLoadRef.current;
    }
    if (
      !bypassCache &&
      lastFetchedClientRef.current === clientKey &&
      Date.now() - lastFetchedAtRef.current < 5000
    ) {
      return;
    }
    if (inFlightCountRef.current && inFlightCountRef.current._clientKey === clientKey && !bypassCache) {
      return inFlightCountRef.current;
    }
    const seq = ++countSeqRef.current;
    const p = /** @type {any} */ ((async () => {
      try {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "get_snoozed_alerts",
            ...(managedClient?.clientId ? { clientId: managedClient.clientId } : {}),
            clientName: managedClient?.clientName || "",
            countsOnly: true,
          }),
        });
        const data = await res.json();
        if (seq !== countSeqRef.current) return;
        if (data.success) {
          applyCountsFromResponse_(data);
          lastFetchedAtRef.current = Date.now();
          lastFetchedClientRef.current = clientKey;
        }
      } catch (e) {
        console.error("Failed to load snoozed alert count:", e);
      } finally {
        if (inFlightCountRef.current === p) inFlightCountRef.current = null;
      }
    })());
    p._clientKey = clientKey;
    inFlightCountRef.current = p;
    return p;
  }, [managedClient?.clientId, managedClient?.clientName, applyCountsFromResponse_]);

  const {
    setTasks,
    setTasksLoading,
    setTaskActionError
  } = taskState;

  const loadTasks = useCallback(async (_filter = "snoozed", bypassCache = false) => {
    const clientKey = `${managedClient?.clientId || ""}::${managedClient?.clientName || ""}`;
    const reqKey = `snoozed:${managedClient?.clientId || managedClient?.clientName || ""}`;
    if (!bypassCache && inFlightLoadRef.current && inFlightLoadRef.current._reqKey === reqKey) {
      return inFlightLoadRef.current;
    }
    const seq = ++loadSeqRef.current;
    // Invalidate any in-flight countsOnly call so it cannot overwrite newer counts from loadTasks
    ++countSeqRef.current;
    const p = /** @type {any} */ ((async () => {
      try {
        setTasksLoading(true);
        setTaskActionError("");
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "get_snoozed_alerts",
            ...(managedClient?.clientId ? { clientId: managedClient.clientId } : {}),
            clientName: managedClient?.clientName || "",
          }),
        });
        const data = await res.json();
        if (seq !== loadSeqRef.current) return;
        if (data.success) {
          setTasks(data.snoozedAlerts || []);
          applyCountsFromResponse_(data);
          lastFetchedAtRef.current = Date.now();
          lastFetchedClientRef.current = clientKey;
        } else {
          setTaskActionError(data.error || "Failed to load snoozed alerts");
        }
        setTasksLoadedAt(Date.now());
      } catch (e) {
        if (seq === loadSeqRef.current) setTaskActionError(e.message);
      } finally {
        if (seq === loadSeqRef.current) setTasksLoading(false);
        if (inFlightLoadRef.current === p) inFlightLoadRef.current = null;
      }
    })());
    p._reqKey = reqKey;
    inFlightLoadRef.current = p;
    return p;
  }, [managedClient?.clientId, managedClient?.clientName, setTasks, setTasksLoading, setTaskActionError, applyCountsFromResponse_]);

  useEffect(() => {
    refreshTaskCount(false);
  }, [managedClient?.clientId, managedClient?.clientName, refreshTaskCount]);

  useEffect(() => {
    const FIVE_MINUTES = 5 * 60 * 1000;
    const interval = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      refreshTaskCount(false);
    }, FIVE_MINUTES);
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        const elapsed = Date.now() - (lastFetchedAtRef.current || 0);
        if (elapsed >= FIVE_MINUTES) {
          refreshTaskCount(false);
        }
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      clearInterval(interval);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [refreshTaskCount]);

  const value = useMemo(() => ({
    ...taskState,
    navTaskCount, setNavTaskCount,
    snoozedTaskCount, setSnoozedTaskCount,
    otherActiveTaskCount, setOtherActiveTaskCount,
    otherSnoozedTaskCount, setOtherSnoozedTaskCount,
    resolvedTaskCount, setResolvedTaskCount,
    tasksLoadedAt, setTasksLoadedAt,
    loadTasks,
    openSnoozeModal,
    openCreateTaskModal,
    openAlertNotesModal,
    alertNotesByKey,
    loadClientAlertNotes,
    updateLocalAlertNotes,
    getAlertNotesForItem,
    refreshTaskCount
  }), [
    taskState,
    navTaskCount,
    snoozedTaskCount,
    otherActiveTaskCount,
    otherSnoozedTaskCount,
    resolvedTaskCount,
    tasksLoadedAt,
    loadTasks,
    openSnoozeModal,
    openCreateTaskModal,
    openAlertNotesModal,
    alertNotesByKey,
    loadClientAlertNotes,
    updateLocalAlertNotes,
    getAlertNotesForItem,
    refreshTaskCount
  ]);

  return (
    <TaskContext.Provider value={value}>
      {children}
    </TaskContext.Provider>
  );
}

export const useTasks = () => useContext(TaskContext);