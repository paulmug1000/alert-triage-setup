import { useState, useCallback, useRef } from "react";

export function useSettings(automationCommanderSheetId) {
  const [settingsData, setSettingsData] = useState(null);
  const [settingsLoading, setSettingsLoading] = useState(false);
  const [settingsEditHourly, setSettingsEditHourly] = useState(10);
  const [settingsEditDaily, setSettingsEditDaily] = useState(30);
  const [settingsEditAnomaly, setSettingsEditAnomaly] = useState(15);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsSaveMsg, setSettingsSaveMsg] = useState("");

  const [sweepSchedule, setSweepSchedule] = useState(null);
  const [sweepScheduleLoading, setSweepScheduleLoading] = useState(false);
  const [sweepScheduleLoaded, setSweepScheduleLoaded] = useState(false);
  const [sweepFrequencySaving, setSweepFrequencySaving] = useState("");

  const [flagSweepLog, setFlagSweepLog] = useState(null);
  const [flagSweepLogLoading, setFlagSweepLogLoading] = useState(false);
  const [flagSweepLogLoaded, setFlagSweepLogLoaded] = useState(false);
  const [flagSweepLogExpanded, setFlagSweepLogExpanded] = useState(new Set());

  const [precomputeLog, setPrecomputeLog] = useState(null);
  const [precomputeLogLoading, setPrecomputeLogLoading] = useState(false);
  const [precomputeLogLoaded, setPrecomputeLogLoaded] = useState(false);
  const [precomputeLogExpanded, setPrecomputeLogExpanded] = useState(new Set());

  const [buildOptionsLog, setBuildOptionsLog] = useState(null);
  const [buildOptionsLogLoading, setBuildOptionsLogLoading] = useState(false);
  const [buildOptionsLogLoaded, setBuildOptionsLogLoaded] = useState(false);
  const [buildOptionsLogExpanded, setBuildOptionsLogExpanded] = useState(new Set());
  const latestSweepReqIdRef = useRef(0);
  const latestFlagLogReqIdRef = useRef(0);
  const latestPrecomputeLogReqIdRef = useRef(0);
  const latestBuildOptionsLogReqIdRef = useRef(0);

  const loadSweepSchedule = useCallback(async () => {
    const reqId = ++latestSweepReqIdRef.current;
    try {
      setSweepScheduleLoading(true);
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_sweep_schedule", automationCommanderSheetId }),
      });
      const data = await res.json();
      if (latestSweepReqIdRef.current !== reqId) return;
      if (data.success) setSweepSchedule(data.schedule || {});
    } catch (e) {
      if (latestSweepReqIdRef.current !== reqId) return;
      console.error("loadSweepSchedule error:", e);
    } finally {
      if (latestSweepReqIdRef.current === reqId) {
        setSweepScheduleLoading(false);
        setSweepScheduleLoaded(true);
      }
    }
  }, [automationCommanderSheetId]);

  const saveSweepFrequency = useCallback(async (category, newFrequencyMinutes) => {
    setSweepSchedule(prev => {
      if (!prev) return prev;
      return { ...prev, [category]: { ...prev[category], frequencyMinutes: newFrequencyMinutes } };
    });
    setSweepFrequencySaving(category);
    try {
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "save_sweep_frequency", automationCommanderSheetId, category, frequencyMinutes: newFrequencyMinutes }),
      });
      const data = await res.json();
      if (!data.success) {
        console.error("save_sweep_frequency failed:", data.error);
        loadSweepSchedule(); // Revert on failure
      }
    } catch (e) {
      console.error("saveSweepFrequency error:", e);
      loadSweepSchedule();
    } finally {
      setSweepFrequencySaving("");
    }
  }, [automationCommanderSheetId, loadSweepSchedule]);

  const loadFlagSweepLog = useCallback(async () => {
    const reqId = ++latestFlagLogReqIdRef.current;
    try {
      setFlagSweepLogLoading(true);
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_flag_sweep_log", automationCommanderSheetId, limit: 100 }),
      });
      const data = await res.json();
      if (latestFlagLogReqIdRef.current !== reqId) return;
      if (data.success) setFlagSweepLog(data.runs || []);
    } catch (e) {
      if (latestFlagLogReqIdRef.current !== reqId) return;
      console.error("loadFlagSweepLog error:", e);
    } finally {
      if (latestFlagLogReqIdRef.current === reqId) {
        setFlagSweepLogLoading(false);
        setFlagSweepLogLoaded(true);
      }
    }
  }, [automationCommanderSheetId]);

  const toggleFlagSweepLogDetail = useCallback((i) => {
    setFlagSweepLogExpanded(prev => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i); else next.add(i);
      return next;
    });
  }, []);

  const loadPrecomputeLog = useCallback(async () => {
    const reqId = ++latestPrecomputeLogReqIdRef.current;
    try {
      setPrecomputeLogLoading(true);
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_precompute_log", automationCommanderSheetId, limit: 100 }),
      });
      const data = await res.json();
      if (latestPrecomputeLogReqIdRef.current !== reqId) return;
      if (data.success) setPrecomputeLog(data.runs || []);
    } catch (e) {
      if (latestPrecomputeLogReqIdRef.current !== reqId) return;
      console.error("loadPrecomputeLog error:", e);
    } finally {
      if (latestPrecomputeLogReqIdRef.current === reqId) {
        setPrecomputeLogLoading(false);
        setPrecomputeLogLoaded(true);
      }
    }
  }, [automationCommanderSheetId]);

  const loadBuildOptionsLog = useCallback(async () => {
    const reqId = ++latestBuildOptionsLogReqIdRef.current;
    try {
      setBuildOptionsLogLoading(true);
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_build_options_log", automationCommanderSheetId, limit: 100 }),
      });
      const data = await res.json();
      if (latestBuildOptionsLogReqIdRef.current !== reqId) return;
      if (data.success) setBuildOptionsLog(data.runs || []);
    } catch (e) {
      if (latestBuildOptionsLogReqIdRef.current !== reqId) return;
      console.error("loadBuildOptionsLog error:", e);
    } finally {
      if (latestBuildOptionsLogReqIdRef.current === reqId) {
        setBuildOptionsLogLoading(false);
        setBuildOptionsLogLoaded(true);
      }
    }
  }, [automationCommanderSheetId]);

  const togglePrecomputeLogDetail = useCallback((i) => {
    setPrecomputeLogExpanded(prev => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i); else next.add(i);
      return next;
    });
  }, []);

  const toggleBuildOptionsLogDetail = useCallback((i) => {
    setBuildOptionsLogExpanded(prev => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i); else next.add(i);
      return next;
    });
  }, []);

  return {
    settingsData, setSettingsData, settingsLoading, setSettingsLoading,
    settingsEditHourly, setSettingsEditHourly, settingsEditDaily, setSettingsEditDaily,
    settingsEditAnomaly, setSettingsEditAnomaly, settingsSaving, setSettingsSaving,
    settingsSaveMsg, setSettingsSaveMsg,
    sweepSchedule, setSweepSchedule, sweepScheduleLoading, setSweepScheduleLoading,
    sweepScheduleLoaded, setSweepScheduleLoaded, sweepFrequencySaving, setSweepFrequencySaving,
    flagSweepLog, setFlagSweepLog, flagSweepLogLoading, setFlagSweepLogLoading,
    flagSweepLogLoaded, setFlagSweepLogLoaded, flagSweepLogExpanded, setFlagSweepLogExpanded,
    precomputeLog, setPrecomputeLog, precomputeLogLoading, setPrecomputeLogLoading,
    precomputeLogLoaded, setPrecomputeLogLoaded, precomputeLogExpanded, setPrecomputeLogExpanded,
    buildOptionsLog, setBuildOptionsLog, buildOptionsLogLoading, setBuildOptionsLogLoading,
    buildOptionsLogLoaded, setBuildOptionsLogLoaded, buildOptionsLogExpanded, setBuildOptionsLogExpanded,
    loadSweepSchedule, saveSweepFrequency, loadFlagSweepLog, toggleFlagSweepLogDetail,
    loadPrecomputeLog, loadBuildOptionsLog, togglePrecomputeLogDetail, toggleBuildOptionsLogDetail
  };
}