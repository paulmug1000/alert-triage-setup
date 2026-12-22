import { useState, useRef, useEffect, useCallback } from "react";
import {
  ALERT_EXIT_HIGHLIGHT_MS,
  ALERT_EXIT_TOTAL_MS,
  TRIAGE_DETAIL_EXIT_HIGHLIGHT_MS,
  TRIAGE_DETAIL_EXIT_TOTAL_MS,
  ALERT_UPDATED_PULSE_MS,
  ALERT_EXIT_THEMES,
  collectAlertExitKeys,
  getAlertExitState,
} from "../utils/alertExitAnimation";
import { toast } from "../utils/toastManager";

export function useAlertExitMap() {
  const [exitingAlerts, setExitingAlerts] = useState(() => new Map());
  const [updatedPulseKeys, setUpdatedPulseKeys] = useState(() => new Set());
  const exitingAlertsRef = useRef(exitingAlerts);
  const timersRef = useRef(new Set());
  const tokenSeqRef = useRef(0);

  useEffect(() => {
    exitingAlertsRef.current = exitingAlerts;
  }, [exitingAlerts]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const id of timers) {
        clearTimeout(id);
      }
      timers.clear();
    };
  }, []);

  const scheduleTimer = useCallback((fn, delayMs) => {
    const id = setTimeout(() => {
      timersRef.current.delete(id);
      fn();
    }, delayMs);
    timersRef.current.add(id);
    return id;
  }, []);

  const cancelTimer = useCallback((id) => {
    if (id === undefined || id === null) return;
    clearTimeout(id);
    timersRef.current.delete(id);
  }, []);

  const isAlertExiting = useCallback((target, extra = {}) => {
    return getAlertExitState(exitingAlertsRef.current, target, extra?.fallbackKey) !== null;
  }, []);

  const clearAlertExit = useCallback((keys, token = null) => {
    const keyList = Array.isArray(keys) ? keys : collectAlertExitKeys(keys);
    if (keyList.length === 0) return;
    setExitingAlerts((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const k of keyList) {
        if (!next.has(k)) continue;
        if (token !== null && next.get(k)?.token !== token) continue;
        next.delete(k);
        changed = true;
      }
      if (!changed) return prev;
      exitingAlertsRef.current = next;
      return next;
    });
  }, []);

  const clearAllAlertExits = useCallback(() => {
    for (const id of timersRef.current) {
      clearTimeout(id);
    }
    timersRef.current.clear();
    const empty = new Map();
    exitingAlertsRef.current = empty;
    setExitingAlerts(empty);
    setUpdatedPulseKeys(new Set());
  }, []);

  const beginAlertExit = useCallback(
    (targets, { kind = "actioned", label = "" } = {}) => {
      const keys = collectAlertExitKeys(targets);
      const token = ++tokenSeqRef.current;
      if (keys.length === 0) {
        return { keys: [], token, cancel: () => {} };
      }

      setExitingAlerts((prev) => {
        const next = new Map(prev);
        for (const k of keys) {
          next.set(k, { kind, phase: "highlight", label, token });
        }
        exitingAlertsRef.current = next;
        return next;
      });

      const collapseTimer = scheduleTimer(() => {
        setExitingAlerts((prev) => {
          let changed = false;
          const next = new Map(prev);
          for (const k of keys) {
            const cur = next.get(k);
            if (!cur || cur.token !== token || cur.phase === "collapsing") continue;
            next.set(k, { ...cur, phase: "collapsing" });
            changed = true;
          }
          if (!changed) return prev;
          exitingAlertsRef.current = next;
          return next;
        });
      }, ALERT_EXIT_HIGHLIGHT_MS);

      const cancel = () => {
        cancelTimer(collapseTimer);
        clearAlertExit(keys, token);
      };

      return { keys, token, cancel };
    },
    [scheduleTimer, cancelTimer, clearAlertExit]
  );

  const animateAlertExit = useCallback(
    (
      targets,
      { kind = "actioned", label = "", toastMessage = null, toastType = null, onComplete = null } = {}
    ) => {
      const { keys, token } = beginAlertExit(targets, { kind, label });

      if (toastMessage) {
        const method = toastType || (kind === "skipped" ? "info" : "success");
        const fn = typeof toast[method] === "function" ? toast[method] : toast.success;
        fn(toastMessage, { id: "alert-action-feedback", duration: 3000 });
      }

      return new Promise((resolve) => {
        scheduleTimer(() => {
          clearAlertExit(keys, token);
          if (typeof onComplete === "function") {
            onComplete();
          }
          resolve();
        }, ALERT_EXIT_TOTAL_MS);
      });
    },
    [beginAlertExit, clearAlertExit, scheduleTimer]
  );

  const pulseUpdatedAlerts = useCallback(
    (targets) => {
      const keys = collectAlertExitKeys(targets);
      if (keys.length === 0) return;

      setUpdatedPulseKeys((prev) => {
        const next = new Set(prev);
        for (const k of keys) next.add(k);
        return next;
      });

      scheduleTimer(() => {
        setUpdatedPulseKeys((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const k of keys) {
            if (next.delete(k)) changed = true;
          }
          return changed ? next : prev;
        });
      }, ALERT_UPDATED_PULSE_MS);
    },
    [scheduleTimer]
  );

  return {
    exitingAlerts,
    updatedPulseKeys,
    isAlertExiting,
    beginAlertExit,
    clearAlertExit,
    clearAllAlertExits,
    animateAlertExit,
    pulseUpdatedAlerts,
  };
}

export function useTriageCardExit() {
  const [triageCardExit, setTriageCardExit] = useState(null);
  const triageCardExitRef = useRef(null);
  const timersRef = useRef(new Set());
  const tokenSeqRef = useRef(0);

  useEffect(() => {
    triageCardExitRef.current = triageCardExit;
  }, [triageCardExit]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const id of timers) {
        clearTimeout(id);
      }
      timers.clear();
    };
  }, []);

  const resetTriageCardExit = useCallback(() => {
    tokenSeqRef.current += 1;
    for (const id of timersRef.current) {
      clearTimeout(id);
    }
    timersRef.current.clear();
    triageCardExitRef.current = null;
    setTriageCardExit(null);
  }, []);

  const animateTriageCardExit = useCallback(
    ({ kind = "actioned", label = "", toastMessage = null, toastType = null, onComplete = null } = {}) => {
      const theme = ALERT_EXIT_THEMES[kind] || ALERT_EXIT_THEMES.actioned;
      const token = ++tokenSeqRef.current;
      const initial = {
        kind: ALERT_EXIT_THEMES[kind] ? kind : "actioned",
        phase: "highlight",
        label: label || theme.defaultLabel,
        theme,
      };
      triageCardExitRef.current = initial;
      setTriageCardExit(initial);

      if (toastMessage) {
        const method = toastType || (kind === "skipped" ? "info" : "success");
        const fn = typeof toast[method] === "function" ? toast[method] : toast.success;
        fn(toastMessage, { id: "alert-action-feedback", duration: 3000 });
      }

      return new Promise((resolve) => {
        const collapseId = setTimeout(() => {
          timersRef.current.delete(collapseId);
          if (tokenSeqRef.current !== token) return;
          setTriageCardExit((prev) => {
            if (!prev) return prev;
            const next = { ...prev, phase: "collapsing" };
            triageCardExitRef.current = next;
            return next;
          });
        }, TRIAGE_DETAIL_EXIT_HIGHLIGHT_MS);
        timersRef.current.add(collapseId);

        const doneId = setTimeout(() => {
          timersRef.current.delete(doneId);
          if (tokenSeqRef.current !== token) {
            resolve();
            return;
          }
          triageCardExitRef.current = null;
          setTriageCardExit(null);
          if (typeof onComplete === "function") {
            onComplete();
          }
          resolve();
        }, TRIAGE_DETAIL_EXIT_TOTAL_MS);
        timersRef.current.add(doneId);
      });
    },
    []
  );

  return {
    triageCardExit,
    animateTriageCardExit,
    resetTriageCardExit,
  };
}
