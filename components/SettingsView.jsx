import React, { useState, useEffect, useCallback, useRef } from "react";
import dynamic from "next/dynamic";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import Skeleton from "./Skeleton";
import ClientRegistryCard from "./ClientRegistryCard";
import UserManagementCard from "./UserManagementCard";
import { useSettings } from "../hooks/useSettings";
import { useTriage } from "../contexts/TriageContext";
import HelpTooltip from "./HelpTooltip";

const ClientSettingsView = dynamic(() => import("./ClientSettingsView"), {
  ssr: false,
  loading: () => (
    <div style={{ padding: "48px 24px", textAlign: "center", background: "#FFFFFF", borderRadius: "10px", border: "1px solid #E2E8F0" }}>
      <Spinner size={24} color="#0066CC" />
      <div style={{ marginTop: "10px", fontSize: "13px", color: "#64748B" }}>
        Loading client settings...
      </div>
    </div>
  ),
});

const GlobalSettingsView = dynamic(() => import("./GlobalSettingsView"), {
  ssr: false,
  loading: () => (
    <div style={{ padding: "48px 24px", textAlign: "center", background: "#FFFFFF", borderRadius: "10px", border: "1px solid #E2E8F0" }}>
      <Spinner size={24} color="#0066CC" />
      <div style={{ marginTop: "10px", fontSize: "13px", color: "#64748B" }}>
        Loading global settings...
      </div>
    </div>
  ),
});

import { SYSTEM_VERSION, getSystemCopyright } from "../config/version";

// Re-export for backwards compatibility
export const PMA_VERSION = SYSTEM_VERSION;

export default function SettingsView({
  allOutgoingsClients,
  getFlagName,
  isAdmin = false,
  user,
  managedClient = null,
  initialClientName = "",
  initialSection = "",
  initialSubsection = "",
  initialSettingsMode = "",
  initialHighlightSettingId = "",
  onClearSubsection,
  onClearHighlightSetting,
  onSettingsModeChange,
  onSelectClient,
  onSelectSection,
  onRegisterNavGuard,
  onClientsChanged
}) {
  const { clientsWithFlags, isLoading, refreshTriage } = useTriage();
  // Only Admin is an internal staff role able to see all clients
  const effectiveIsAdmin = !!(isAdmin || user?.isAdmin || user?.role === "Admin");

  // Navigation guard refs forwarded from ClientSettingsView and GlobalSettingsView
  const clientNavGuardRef = useRef(null);
  const globalNavGuardRef = useRef(null);

  // Top tab mode: "system" | "client" | "global" (for admin), or "client" | "notifications" (for non-admin)
  const [settingsMode, setSettingsMode] = useState(() => {
    if (initialSettingsMode) {
      if (effectiveIsAdmin && ["system", "client", "global"].includes(initialSettingsMode)) return initialSettingsMode;
      if (!effectiveIsAdmin && (initialSettingsMode === "system" || initialSettingsMode === "notifications")) return "notifications";
      if (!effectiveIsAdmin && initialSettingsMode === "client") return "client";
    }
    if (!effectiveIsAdmin) return "client";
    if (managedClient || initialClientName) return "client";
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      if (p.get("client")) return "client";
    }
    return "system";
  });

  useEffect(() => {
    onSettingsModeChange?.(settingsMode);
  }, [settingsMode, onSettingsModeChange]);

  useEffect(() => {
    if (!initialSettingsMode) return;
    if (effectiveIsAdmin && ["system", "client", "global"].includes(initialSettingsMode)) {
      setSettingsMode(initialSettingsMode);
    } else if (!effectiveIsAdmin) {
      setSettingsMode(initialSettingsMode === "system" || initialSettingsMode === "notifications" ? "notifications" : "client");
    }
  }, [initialSettingsMode, effectiveIsAdmin]);

  const handleSwitchMode = (targetMode) => {
    if (targetMode === settingsMode) return;
    if (settingsMode === "client" && clientNavGuardRef.current) {
      clientNavGuardRef.current(() => setSettingsMode(targetMode));
    } else if (settingsMode === "global" && globalNavGuardRef.current) {
      globalNavGuardRef.current(() => setSettingsMode(targetMode));
    } else {
      setSettingsMode(targetMode);
    }
  };

  useEffect(() => {
    if (managedClient || initialClientName) {
      setSettingsMode("client");
    }
  }, [managedClient, initialClientName]);

  const [triggeringProactive, setTriggeringProactive] = useState(false);
  const [triggerProactiveMsg, setTriggerProactiveMsg] = useState("");
  const [showZeroActivityLogs, setShowZeroActivityLogs] = useState(false);

  // User preference: Daily alerts digest email
  const [dailyAlertsEmail, setDailyAlertsEmail] = useState("Yes");
  const [prefLoading, setPrefLoading] = useState(true);
  const [prefSaving, setPrefSaving] = useState(false);
  const [prefSavedMsg, setPrefSavedMsg] = useState("");

  const {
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
  } = useSettings();

  const [diagClientName, setDiagClientName] = useState("");
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagResult, setDiagResult] = useState(null);
  const [diagError, setDiagError] = useState("");

  // Security & Global Audit Logs (Admin only)
  const [securityLogs, setSecurityLogs] = useState([]);
  const [securityLogsLoading, setSecurityLogsLoading] = useState(false);
  const [securityLogsLoaded, setSecurityLogsLoaded] = useState(false);
  const [securityFilter, setSecurityFilter] = useState("all");
  const [securitySearch, setSecuritySearch] = useState("");
  const [expandedLogId, setExpandedLogId] = useState(null);

  const loadSecurityLogs = useCallback(async () => {
    if (!effectiveIsAdmin) return;
    setSecurityLogsLoading(true);
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "get_security_audit_log",
        })
      });
      const d = await res.json();
      if (d.success) {
        setSecurityLogs(d.logs || []);
        setSecurityLogsLoaded(true);
      }
    } catch (err) {
      console.error("loadSecurityLogs error:", err);
    } finally {
      setSecurityLogsLoading(false);
    }
  }, [effectiveIsAdmin]);

  const getSecurityBadgeStyle = (action = "") => {
    const act = String(action).toUpperCase();
    if (act.includes("SUCCESS") || act.includes("ENTERED")) {
      return { bg: "#dcfce7", color: "#166534", border: "#bbf7d0", label: act.includes("ENTERED") ? "Workspace Entered" : "Login Success" };
    }
    if (act.includes("FAILED") || act.includes("BLOCKED") || act.includes("LOCKED")) {
      const label = act.includes("BLOCKED") ? "Login Blocked" : act.includes("LOCKED") ? "Rate Limited" : "Login Failed";
      return { bg: "#fee2e2", color: "#991b1b", border: "#fecaca", label };
    }
    if (act.includes("REQUESTED") || act.includes("OTP")) {
      return { bg: "#e0f2fe", color: "#0369a1", border: "#bae6fd", label: "Passcode Sent" };
    }
    return { bg: "#f3f4f6", color: "#374151", border: "#e5e7eb", label: action || "Event" };
  };

  const prefLoadedRef = useRef(false);
  const systemAdminInitRef = useRef(false);

  // Initialize user preferences when viewing system or notifications settings (not client settings)
  useEffect(() => {
    if (settingsMode === "client" || prefLoadedRef.current) {
      if (settingsMode === "client") setPrefLoading(false);
      return;
    }
    prefLoadedRef.current = true;
    setPrefLoading(true);
    let isMounted = true;
    fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "get_user_preferences" })
    })
      .then(r => r.json())
      .then(d => {
        if (isMounted && d.success && d.dailyAlertsEmail) {
          setDailyAlertsEmail(d.dailyAlertsEmail);
        }
      })
      .catch(e => console.error("get_user_preferences error:", e))
      .finally(() => {
        if (isMounted) setPrefLoading(false);
      });

    return () => { isMounted = false; };
  }, [settingsMode]);

  // Handle immediate save of daily digest email preference
  const handleDailyAlertsEmailChange = async (e) => {
    const val = e.target.value;
    const prevVal = dailyAlertsEmail;
    setDailyAlertsEmail(val);
    setPrefSaving(true);
    setPrefSavedMsg("");
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_user_preference",
          dailyAlertsEmail: val
        })
      });
      const d = await res.json().catch(() => ({}));
      if (res.ok && d?.success) {
        setPrefSavedMsg("✓ Saved");
        setTimeout(() => setPrefSavedMsg(""), 3000);
      } else {
        setDailyAlertsEmail(prevVal);
        setPrefSavedMsg("Error: " + (d?.error || "Failed to save"));
      }
    } catch (err) {
      setDailyAlertsEmail(prevVal);
      setPrefSavedMsg("Error: " + err.message);
    } finally {
      setPrefSaving(false);
    }
  };

  // Initialize admin data only when viewing PMA system settings (Admin only)
  useEffect(() => {
    if (settingsMode !== "system" || !effectiveIsAdmin) {
      setSettingsLoading(false);
      return;
    }

    if (systemAdminInitRef.current) {
      return;
    }
    systemAdminInitRef.current = true;

    setSettingsLoading(true);
    if (!sweepScheduleLoaded) loadSweepSchedule();
    if (!flagSweepLogLoaded) loadFlagSweepLog();
    if (!buildOptionsLogLoaded) loadBuildOptionsLog();
    if (!precomputeLogLoaded) loadPrecomputeLog();
    if (!securityLogsLoaded) loadSecurityLogs();

    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "get_claude_settings" })
    })
      .then(r => r.json()).then(d => {
        if (d.success) {
          setSettingsData(d);
          setSettingsEditHourly(d.config?.hourlyLimit ?? 10);
          setSettingsEditDaily(d.config?.dailyLimit ?? 30);
          setSettingsEditAnomaly(d.config?.anomalyThreshold ?? 15);
        }
      })
      .catch(e => console.error("get_claude_settings error:", e))
      .finally(() => setSettingsLoading(false));
  }, [
    settingsMode, effectiveIsAdmin,
    buildOptionsLogLoaded, flagSweepLogLoaded,
    loadBuildOptionsLog, loadFlagSweepLog, loadPrecomputeLog,
    loadSweepSchedule, precomputeLogLoaded, setSettingsData,
    setSettingsEditAnomaly, setSettingsEditDaily, setSettingsEditHourly,
    setSettingsLoading, sweepScheduleLoaded,
    loadSecurityLogs, securityLogsLoaded
  ]);

  const saveSettings = async () => {
    setSettingsSaving(true); setSettingsSaveMsg("");
    try {
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_claude_settings",
          hourlyLimit: settingsEditHourly, dailyLimit: settingsEditDaily, anomalyThreshold: settingsEditAnomaly
        })
      });
      const d = await res.json();
      if (d.success) {
        setSettingsSaveMsg("✓ Saved");
      } else { setSettingsSaveMsg("Error: " + d.error); }
    } catch (e) { setSettingsSaveMsg("Error: " + e.message); }
    finally { setSettingsSaving(false); }
  };

  const u = settingsData?.usage;
  const rows = settingsData?.recentRows || [];

  return (
    <div className="pma-page-container" style={{ padding: "20px 32px 60px", width: "100%", maxWidth: "100%", margin: "0 auto", boxSizing: "border-box" }}>
      <div
        className="pma-settings-header"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: "20px",
          flexWrap: "wrap",
          gap: "12px",
          background: "#ffffff",
          padding: "16px 20px",
          borderRadius: "10px",
          border: "1px solid #e2e8f0",
          boxShadow: "0 1px 3px rgba(15, 23, 42, 0.04)",
        }}
      >
        <div>
          <h1 style={{ margin: "0 0 4px 0", fontSize: "20px", fontWeight: "700", color: "#0f172a" }}>Settings</h1>
          <div style={{ fontSize: "12.5px", color: "#64748b" }}>
            Pulse v{SYSTEM_VERSION} — {getSystemCopyright()}
          </div>
        </div>

        <div className="pma-settings-mode-container" style={{ display: "inline-flex", background: "#f1f5f9", padding: "3px", borderRadius: "8px", border: "1px solid #cbd5e1" }}>
          {effectiveIsAdmin ? (
            <>
              <button
                type="button"
                onClick={() => handleSwitchMode("system")}
                style={{
                  padding: "6px 14px",
                  borderRadius: "6px",
                  border: "none",
                  background: settingsMode === "system" ? "#ffffff" : "transparent",
                  color: settingsMode === "system" ? "#0047AB" : "#64748b",
                  fontWeight: settingsMode === "system" ? "700" : "500",
                  fontSize: "13px",
                  cursor: "pointer",
                  boxShadow: settingsMode === "system" ? "0 1px 3px rgba(0,0,0,0.1)" : "none",
                  transition: "all 0.15s ease"
                }}
              >
                PMA system settings
              </button>
              <button
                type="button"
                onClick={() => handleSwitchMode("client")}
                style={{
                  padding: "6px 14px",
                  borderRadius: "6px",
                  border: "none",
                  background: settingsMode === "client" ? "#ffffff" : "transparent",
                  color: settingsMode === "client" ? "#0047AB" : "#64748b",
                  fontWeight: settingsMode === "client" ? "700" : "500",
                  fontSize: "13px",
                  cursor: "pointer",
                  boxShadow: settingsMode === "client" ? "0 1px 3px rgba(0,0,0,0.1)" : "none",
                  transition: "all 0.15s ease"
                }}
              >
                <span className="pma-settings-mode-label-full">
                  Client settings {managedClient ? `(${managedClient.clientName})` : ""}
                </span>
                <span className="pma-settings-mode-label-short">
                  Client settings
                </span>
              </button>
              <button
                type="button"
                onClick={() => handleSwitchMode("global")}
                style={{
                  padding: "6px 14px",
                  borderRadius: "6px",
                  border: "none",
                  background: settingsMode === "global" ? "#ffffff" : "transparent",
                  color: settingsMode === "global" ? "#0047AB" : "#64748b",
                  fontWeight: settingsMode === "global" ? "700" : "500",
                  fontSize: "13px",
                  cursor: "pointer",
                  boxShadow: settingsMode === "global" ? "0 1px 3px rgba(0,0,0,0.1)" : "none",
                  transition: "all 0.15s ease"
                }}
              >
                Global settings
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => handleSwitchMode("client")}
                style={{
                  padding: "6px 14px",
                  borderRadius: "6px",
                  border: "none",
                  background: settingsMode === "client" ? "#ffffff" : "transparent",
                  color: settingsMode === "client" ? "#0047AB" : "#64748b",
                  fontWeight: settingsMode === "client" ? "700" : "500",
                  fontSize: "13px",
                  cursor: "pointer",
                  boxShadow: settingsMode === "client" ? "0 1px 3px rgba(0,0,0,0.1)" : "none",
                  transition: "all 0.15s ease"
                }}
              >
                <span className="pma-settings-mode-label-full">
                  Client settings {managedClient ? `(${managedClient.clientName})` : ""}
                </span>
                <span className="pma-settings-mode-label-short">
                  Client settings
                </span>
              </button>
              <button
                type="button"
                onClick={() => handleSwitchMode("notifications")}
                style={{
                  padding: "6px 14px",
                  borderRadius: "6px",
                  border: "none",
                  background: settingsMode === "notifications" ? "#ffffff" : "transparent",
                  color: settingsMode === "notifications" ? "#0047AB" : "#64748b",
                  fontWeight: settingsMode === "notifications" ? "700" : "500",
                  fontSize: "13px",
                  cursor: "pointer",
                  boxShadow: settingsMode === "notifications" ? "0 1px 3px rgba(0,0,0,0.1)" : "none",
                  transition: "all 0.15s ease"
                }}
              >
                Notifications
              </button>
            </>
          )}
        </div>
      </div>

      {settingsMode === "client" ? (
        <ClientSettingsView
          allClients={allOutgoingsClients || []}
          managedClient={managedClient}
          initialClientName={managedClient?.clientName || initialClientName}
          initialSection={initialSection}
          initialSubsection={initialSubsection}
          initialHighlightSettingId={initialHighlightSettingId}
          onClearSubsection={onClearSubsection}
          onClearHighlightSetting={onClearHighlightSetting}
          onSelectClient={onSelectClient}
          onSelectSection={onSelectSection}
          user={user}
          isAdmin={effectiveIsAdmin}
          onRegisterNavGuard={(guardFn) => {
            clientNavGuardRef.current = guardFn;
            onRegisterNavGuard?.(guardFn);
          }}
          onClientsChanged={onClientsChanged}
        />
      ) : effectiveIsAdmin && settingsMode === "global" ? (
        <GlobalSettingsView
          user={user}
          isAdmin={effectiveIsAdmin}
          onRegisterNavGuard={(guardFn) => {
            globalNavGuardRef.current = guardFn;
            onRegisterNavGuard?.(guardFn);
          }}
          onClientsChanged={onClientsChanged}
        />
      ) : (
        <>

          {effectiveIsAdmin && (
            <ClientRegistryCard
              onClientsChanged={onClientsChanged}
            />
          )}

          {/* Notifications / Preferences Section (All Users) */}
          <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "16px 20px", marginBottom: "20px" }}>
            <h3 style={{ margin: "0 0 6px", fontSize: "15px", fontWeight: "700", display: "flex", alignItems: "center", gap: "6px" }}>
              <span>Notifications</span>
              <HelpTooltip helpKey="system.dailyDigest" isAdmin={effectiveIsAdmin} />
            </h3>
            <p style={{ margin: "0 0 14px", fontSize: "12px", color: "#666" }}>
              Configure automated alert digests sent to your email address ({user?.email || "your account"}).
            </p>

            <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
              <label style={{ fontSize: "13px", fontWeight: "600", color: "#333" }}>
                Receive daily digest email?
              </label>
              <select
                value={dailyAlertsEmail}
                disabled={prefLoading || prefSaving}
                onChange={handleDailyAlertsEmailChange}
                style={{
                  padding: "6px 12px",
                  borderRadius: "6px",
                  border: "1px solid #ccc",
                  fontSize: "13px",
                  background: "#fff",
                  cursor: (prefLoading || prefSaving) ? "wait" : "pointer",
                  fontWeight: "500"
                }}
              >
                <option value="Yes">Yes</option>
                <option value="No">No</option>
              </select>
              {prefSaving && (
                <span style={{ fontSize: "12px", color: "#666", display: "inline-flex", alignItems: "center", gap: "5px" }}>
                  <Spinner size={12} color="#0066cc" /> Saving...
                </span>
              )}
              {prefSavedMsg && (
                <span style={{ fontSize: "12px", color: prefSavedMsg.startsWith("Error") ? "#dc2626" : "#166534", fontWeight: "600" }}>
                  {prefSavedMsg}
                </span>
              )}
            </div>
          </div>

          {/* Admin Only Sections */}
          {effectiveIsAdmin && (
            <>
              <UserManagementCard
                currentUserEmail={user?.email || ""}
              />

              {settingsLoading && <div style={{ color: "#999", padding: "20px" }}>Loading admin settings...</div>}

              {!settingsLoading && (
                <>
                  {/* Alert System */}
                  <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "16px 20px", marginBottom: "20px" }}>
                    <h3 style={{ margin: "0 0 6px", fontSize: "16px", fontWeight: "700", display: "flex", alignItems: "center", gap: "6px" }}>
                      <span>Alert system</span>
                      <HelpTooltip helpKey="system.alertSweeps" isAdmin={effectiveIsAdmin} />
                    </h3>
                    <p style={{ margin: "0 0 18px", fontSize: "12px", color: "#666" }}>
                      Every alert - actionable, informational, or proactive - is detected, resolved, and cleared independently of every other. The three categories below each run on their own schedule.
                    </p>

                    {/* Check frequency */}
                    <div style={{ marginBottom: "20px", paddingBottom: "18px", borderBottom: "1px solid #f0f0f0" }}>
                      <div style={{ fontSize: "13px", fontWeight: "700", color: "#1a1a1a", marginBottom: "4px" }}>Check frequency</div>
                      <p style={{ margin: "0 0 12px", fontSize: "12px", color: "#888888ff" }}>
                        How often each category is checked for. A single 30-minute Google Apps Script trigger drives all three - each just decides independently whether it&apos;s actually due yet.
                      </p>
                      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: "8px" }}>
                        {[
                          { key: "actionable", label: "Actionable", hint: "Discrepancies needing review - invoice, CRM, expense" },
                          { key: "info", label: "Informational", hint: "Acknowledge-only events from AutoLog" },
                          { key: "proactive", label: "Proactive", hint: "The 17 proactive checks" },
                        ].map(cat => {
                          const entry = sweepSchedule?.[cat.key];
                          return (
                            <div key={cat.key} style={{ background: "#fafafa", border: "1px solid #eee", borderRadius: "8px", padding: "8px", minWidth: 0, wordBreak: "break-word" }}>
                              <div style={{ fontSize: "12px", fontWeight: "600", color: "#1a1a1a", marginBottom: "2px", hyphens: "auto" }}>{cat.label}</div>
                              <div style={{ fontSize: "10px", color: "#888", marginBottom: "8px", hyphens: "auto" }}>{cat.hint}</div>
                              <div style={{ display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}>
                                <input
                                  type="number"
                                  min="1"
                                  disabled={sweepScheduleLoading}
                                  value={entry?.frequencyMinutes ?? ""}
                                  onChange={(e) => setSweepSchedule(prev => ({ ...prev, [cat.key]: { ...prev?.[cat.key], frequencyMinutes: e.target.value } }))}
                                  onBlur={(e) => {
                                    const val = parseInt(e.target.value, 10);
                                    if (val > 0) saveSweepFrequency(cat.key, val);
                                  }}
                                  style={{ width: "min(100%, 50px)", fontSize: "12px", padding: "4px 6px", borderRadius: "6px", border: "1px solid #ddd", opacity: sweepFrequencySaving === cat.key ? 0.5 : 1, boxSizing: "border-box" }}
                                />
                                <span style={{ fontSize: "11px", color: "#666" }}>mins</span>
                              </div>
                              {entry?.lastCheckedAt && (
                                <div style={{ fontSize: "9px", color: "#aaa", marginTop: "6px", lineHeight: "1.2" }}>
                                  Last checked:<br />{new Date(entry.lastCheckedAt).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Alert pipeline activity */}
                    <div style={{ marginBottom: "20px" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px", marginBottom: "16px" }}>
                        <div style={{ flex: "1 1 200px" }}>
                          <h3 style={{ margin: "0 0 4px", fontSize: "15px", fontWeight: "700" }}>Alert pipeline activity</h3>
                          <p style={{ margin: 0, fontSize: "12px", color: "#666" }}>
                            The end-to-end flow of alerts: detection (sweep) → AI &amp; logic (build) → app cache (precompute).
                          </p>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                          <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "#475569", cursor: "pointer", userSelect: "none" }}>
                            <input
                              type="checkbox"
                              checked={showZeroActivityLogs}
                              onChange={(e) => setShowZeroActivityLogs(e.target.checked)}
                              style={{ cursor: "pointer", accentColor: "#0066cc" }}
                            />
                            <span>Show zero activity items</span>
                          </label>
                          <button
                            className="triage-btn"
                            disabled={flagSweepLogLoading || buildOptionsLogLoading || precomputeLogLoading}
                            onClick={() => { loadFlagSweepLog(); loadBuildOptionsLog(); loadPrecomputeLog(); }}
                            style={{ background: "#f0f0f0", color: "#1a1a1a", border: "1px solid #ddd", padding: "6px 12px", borderRadius: "6px", fontSize: "12px", cursor: (flagSweepLogLoading || buildOptionsLogLoading || precomputeLogLoading) ? "wait" : "pointer", whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: "6px" }}
                          >
                            {(flagSweepLogLoading || buildOptionsLogLoading || precomputeLogLoading) ? <><Spinner size={12} /> Refreshing...</> : "Refresh logs"}
                          </button>
                        </div>
                      </div>

                      {(() => {
                        const indexedFlagSweep = (flagSweepLog || []).map((run, origIdx) => ({ run, origIdx }));
                        const visibleFlagSweep = showZeroActivityLogs
                          ? indexedFlagSweep
                          : indexedFlagSweep.filter(({ run }) => (
                            (run.flagsRaised || 0) > 0 ||
                            (run.alertsWoken || 0) > 0 ||
                            (run.alertsDelayed || 0) > 0 ||
                            (run.errors || 0) > 0 ||
                            (run.raisedDetail && run.raisedDetail.length > 0)
                          ));

                        const indexedBuildOptions = (buildOptionsLog || []).map((run, origIdx) => ({ run, origIdx }));
                        const visibleBuildOptions = showZeroActivityLogs
                          ? indexedBuildOptions
                          : indexedBuildOptions.filter(({ run }) => (
                            (run.built || 0) > 0 ||
                            (run.errors || 0) > 0 ||
                            (run.notFound || 0) > 0 ||
                            (run.builtDetail && run.builtDetail.length > 0)
                          ));

                        const getPrecomputeSig = (r) => {
                          if (!r) return "";
                          const detailSig = (r.clientDetail || [])
                            .map((c) => `${c.clientName || ""}:${c.alertCount || 0}:${c.noActionCount || 0}:${c.proactiveCount || 0}`)
                            .sort()
                            .join("|");
                          return `${r.clientsWithFlags || 0}:${r.totalAlerts || 0}:${r.noActionCount || 0}:${r.proactiveCount || 0}:${detailSig}`;
                        };
                        const allPrecompute = precomputeLog || [];
                        const indexedPrecompute = allPrecompute.map((run, origIdx) => {
                          const hasPrevious = origIdx + 1 < allPrecompute.length;
                          const totalCount = (run.totalAlerts || 0) + (run.noActionCount || 0) + (run.proactiveCount || 0) + (run.clientsWithFlags || 0);
                          const hasChanged = hasPrevious
                            ? getPrecomputeSig(run) !== getPrecomputeSig(allPrecompute[origIdx + 1])
                            : totalCount > 0;
                          return { run, origIdx, hasChanged };
                        });
                        const visiblePrecompute = showZeroActivityLogs
                          ? indexedPrecompute
                          : indexedPrecompute.filter(({ hasChanged }) => hasChanged);

                        return (
                          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: "6px" }}>
                            {/* Column 1: Sweep */}
                            <div style={{ background: "#f8f9ff", border: "1px solid #e8eaf0", borderRadius: "8px", display: "flex", flexDirection: "column", height: "400px", minWidth: 0 }}>
                              <div style={{ padding: "8px", background: "#eef2ff", borderBottom: "1px solid #e8eaf0", borderRadius: "8px 8px 0 0", wordBreak: "break-word" }}>
                                <div style={{ fontSize: "12px", fontWeight: "700", color: "#1d4ed8", marginBottom: "2px", hyphens: "auto" }}>1. Flag sweep</div>
                                <div style={{ fontSize: "10px", color: "#666", hyphens: "auto" }}>Searches sheets for new discrepancies</div>
                              </div>

                              <div style={{ padding: "6px", overflowY: "auto", flex: 1, minWidth: 0 }}>
                                {flagSweepLogLoading && <div style={{ fontSize: "11px", color: "#999", textAlign: "center", padding: "10px" }}>Loading...</div>}
                                {!flagSweepLogLoading && flagSweepLog && flagSweepLog.length === 0 && <div style={{ fontSize: "11px", color: "#888", textAlign: "center", padding: "10px" }}>No runs logged yet</div>}
                                {!flagSweepLogLoading && flagSweepLog && flagSweepLog.length > 0 && visibleFlagSweep.length === 0 && <div style={{ fontSize: "11px", color: "#888", textAlign: "center", padding: "10px" }}>No activity in recent runs</div>}
                                {visibleFlagSweep.map(({ run, origIdx }) => {
                                  const rowKey = `${run.runAt}_${origIdx}`;
                                  return (
                                    <div key={rowKey} style={{ fontSize: "10px", color: "#555", marginBottom: "6px", padding: "6px", background: "#fff", borderRadius: "6px", border: "1px solid #e0e0e0", wordBreak: "break-word" }}>
                                      <div onClick={() => run.raisedDetail?.length > 0 && toggleFlagSweepLogDetail(rowKey)} style={{ display: "flex", flexDirection: "column", gap: "2px", cursor: run.raisedDetail?.length > 0 ? "pointer" : "default", fontWeight: "600", color: "#333", marginBottom: "4px" }}>
                                        <span>{run.raisedDetail?.length > 0 ? (flagSweepLogExpanded.has(rowKey) ? "▾ " : "▸ ") : ""}{new Date(run.runAt).toLocaleString("en-GB", { timeStyle: "short", dateStyle: "short" })}</span>
                                        <span style={{ color: (run.flagsRaised > 0 || run.alertsWoken > 0) ? "#b45309" : "#166534" }}>
                                          {run.flagsRaised} raised{run.alertsDelayed > 0 ? ` (${run.alertsDelayed} delayed)` : ""}{run.alertsWoken > 0 ? ` · ${run.alertsWoken} woken` : ""}
                                        </span>
                                      </div>
                                      <div style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "9px", color: "#888" }}>
                                        <span>{run.clientsChecked} checked {run.categoriesRun ? `(${run.categoriesRun})` : ""}</span>
                                        <span>{run.elapsedSeconds}s{run.errors > 0 ? ` · ${run.errors} err` : ""}</span>
                                      </div>
                                      {flagSweepLogExpanded.has(rowKey) && run.raisedDetail?.length > 0 && (
                                        <div style={{ marginTop: "4px", paddingTop: "4px", borderTop: "1px dashed #eee", display: "flex", flexDirection: "column", gap: "4px" }}>
                                          {run.raisedDetail.map((d, di) => (
                                            <div key={di} style={{ fontSize: "9px", color: "#555" }}>
                                              <strong>{d.clientName}</strong>:<br />{getFlagName(d.flagKey)}
                                              <span style={{ color: d.status === "delayed" ? "#d97706" : d.status === "woken" ? "#059669" : "#1d4ed8", fontWeight: "600" }}> ({d.status || "raised"})</span>
                                            </div>
                                          ))}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>

                            {/* Column 2: Build */}
                            <div style={{ background: "#fdf8ff", border: "1px solid #f3e8ff", borderRadius: "8px", display: "flex", flexDirection: "column", height: "400px", minWidth: 0 }}>
                              <div style={{ padding: "8px", background: "#f3e8ff", borderBottom: "1px solid #e8eaf0", borderRadius: "8px 8px 0 0", wordBreak: "break-word" }}>
                                <div style={{ fontSize: "12px", fontWeight: "700", color: "#7c3aed", marginBottom: "2px", hyphens: "auto" }}>2. Build options</div>
                                <div style={{ fontSize: "10px", color: "#666", hyphens: "auto" }}>Generates resolutions for new alerts</div>
                              </div>
                              <div style={{ padding: "6px", overflowY: "auto", flex: 1, minWidth: 0 }}>
                                {buildOptionsLogLoading && <div style={{ fontSize: "11px", color: "#999", textAlign: "center", padding: "10px" }}>Loading...</div>}
                                {!buildOptionsLogLoading && buildOptionsLog && buildOptionsLog.length === 0 && <div style={{ fontSize: "11px", color: "#888", textAlign: "center", padding: "10px" }}>No runs logged yet</div>}
                                {!buildOptionsLogLoading && buildOptionsLog && buildOptionsLog.length > 0 && visibleBuildOptions.length === 0 && <div style={{ fontSize: "11px", color: "#888", textAlign: "center", padding: "10px" }}>No activity in recent runs</div>}
                                {visibleBuildOptions.map(({ run, origIdx }) => {
                                  const rowKey = `${run.runAt}_${origIdx}`;
                                  return (
                                    <div key={rowKey} style={{ fontSize: "10px", color: "#555", marginBottom: "6px", padding: "6px", background: "#fff", borderRadius: "6px", border: "1px solid #e0e0e0", wordBreak: "break-word" }}>
                                      <div onClick={() => run.builtDetail?.length > 0 && toggleBuildOptionsLogDetail(rowKey)} style={{ display: "flex", flexDirection: "column", gap: "2px", cursor: run.builtDetail?.length > 0 ? "pointer" : "default", fontWeight: "600", color: "#333", marginBottom: "4px" }}>
                                        <span>{run.builtDetail?.length > 0 ? (buildOptionsLogExpanded.has(rowKey) ? "▾ " : "▸ ") : ""}{new Date(run.runAt).toLocaleString("en-GB", { timeStyle: "short", dateStyle: "short" })}</span>
                                        <span style={{ color: run.built > 0 ? "#7c3aed" : "#666" }}>{run.built} built</span>
                                      </div>
                                      <div style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "9px", color: "#888" }}>
                                        <span>{run.processed} processed</span>
                                        <span>{run.elapsedSeconds}s{run.errors > 0 ? ` · ${run.errors} err` : ""}{run.notFound > 0 ? ` · ${run.notFound} skip` : ""}</span>
                                      </div>
                                      {buildOptionsLogExpanded.has(rowKey) && run.builtDetail?.length > 0 && (
                                        <div style={{ marginTop: "4px", paddingTop: "4px", borderTop: "1px dashed #eee", display: "flex", flexDirection: "column", gap: "4px" }}>
                                          {run.builtDetail.map((d, di) => (
                                            <div key={di} style={{ fontSize: "9px", color: "#555", display: "flex", flexDirection: "column", gap: "1px" }}>
                                              <strong>{d.clientName}</strong>
                                              <span>{getFlagName(d.flagKey)}{d.fromCache ? " (cached)" : ""}</span>
                                            </div>
                                          ))}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>

                            {/* Column 3: Precompute */}
                            <div style={{ background: "#f0fdf4", border: "1px solid #dcfce7", borderRadius: "8px", display: "flex", flexDirection: "column", height: "400px", minWidth: 0 }}>
                              <div style={{ padding: "8px", background: "#dcfce7", borderBottom: "1px solid #bbf7d0", borderRadius: "8px 8px 0 0", wordBreak: "break-word" }}>
                                <div style={{ fontSize: "12px", fontWeight: "700", color: "#15803d", marginBottom: "2px", hyphens: "auto" }}>3. Precompute</div>
                                <div style={{ fontSize: "10px", color: "#666", hyphens: "auto" }}>Compiles final data for the app</div>
                              </div>
                              <div style={{ padding: "6px", overflowY: "auto", flex: 1, minWidth: 0 }}>
                                {precomputeLogLoading && <div style={{ fontSize: "11px", color: "#999", textAlign: "center", padding: "10px" }}>Loading...</div>}
                                {!precomputeLogLoading && precomputeLog && precomputeLog.length === 0 && <div style={{ fontSize: "11px", color: "#888", textAlign: "center", padding: "10px" }}>No runs logged yet</div>}
                                {!precomputeLogLoading && precomputeLog && precomputeLog.length > 0 && visiblePrecompute.length === 0 && <div style={{ fontSize: "11px", color: "#888", textAlign: "center", padding: "10px" }}>No activity in recent runs</div>}
                                {visiblePrecompute.map(({ run, origIdx }) => {
                                  const rowKey = `${run.runAt}_${origIdx}`;
                                  return (
                                    <div key={rowKey} style={{ fontSize: "10px", color: "#555", marginBottom: "6px", padding: "6px", background: "#fff", borderRadius: "6px", border: "1px solid #e0e0e0", wordBreak: "break-word" }}>
                                      <div onClick={() => run.clientDetail?.length > 0 && togglePrecomputeLogDetail(rowKey)} style={{ display: "flex", flexDirection: "column", gap: "2px", cursor: run.clientDetail?.length > 0 ? "pointer" : "default", fontWeight: "600", color: "#333", marginBottom: "4px" }}>
                                        <span>{run.clientDetail?.length > 0 ? (precomputeLogExpanded.has(rowKey) ? "▾ " : "▸ ") : ""}{new Date(run.runAt).toLocaleString("en-GB", { timeStyle: "short", dateStyle: "short" })}</span>
                                        <span style={{ color: (run.totalAlerts + run.noActionCount + (run.proactiveCount || 0)) > 0 ? "#15803d" : "#666" }}>
                                          {(run.totalAlerts || 0) + (run.noActionCount || 0) + (run.proactiveCount || 0)} alerts
                                        </span>
                                      </div>
                                      <div style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "9px", color: "#888" }}>
                                        <span>{run.clientsWithFlags} clients</span>
                                        <span>{run.totalAlerts} a · {run.noActionCount} i · {run.proactiveCount || 0} p</span>
                                      </div>
                                      {precomputeLogExpanded.has(rowKey) && run.clientDetail?.length > 0 && (
                                        <div style={{ marginTop: "4px", paddingTop: "4px", borderTop: "1px dashed #eee", display: "flex", flexDirection: "column", gap: "2px" }}>
                                          {run.clientDetail.map((c, ci) => (
                                            <div key={ci} style={{ fontSize: "9px", color: "#555", display: "flex", flexDirection: "column", gap: "1px" }}>
                                              <strong>{c.clientName}</strong>
                                              <span>{c.alertCount} a, {c.noActionCount} i, {c.proactiveCount || 0} p</span>
                                            </div>
                                          ))}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          </div>
                        );
                      })()}
                    </div>

                    {/* Alert Types */}
                    <div style={{ marginBottom: "20px", paddingTop: "18px", borderTop: "1px solid #f0f0f0" }}>
                      <h3 style={{ margin: "0 0 6px", fontSize: "15px", fontWeight: "700", display: "flex", alignItems: "center", gap: "6px" }}>
                        <span>Alert types</span>
                        <HelpTooltip helpKey="system.alertTypes" isAdmin={effectiveIsAdmin} />
                      </h3>
                      <p style={{ margin: "0 0 14px", fontSize: "12px", color: "#666" }}>
                        Every alert type the system can raise. Each one is detected, resolved, and cleared entirely on its own - nothing here is grouped, and resolving one alert never depends on or affects any other.
                      </p>

                      {[
                        {
                          group: "Invoice",
                          items: [
                            { key: "invoiceDashboardDiscr", name: "Invoice dashboard discrepancy", kind: "actionable" },
                            { key: "invoiceStaleUnsentChanges", name: "Stale unsent invoice send date changed", kind: "info" },
                            { key: "retainerInvoicesCreated", name: "Retainer invoices created", kind: "info" },
                            { key: "retainerInvoicesDeleted", name: "Retainer invoices deleted", kind: "info" },
                          ],
                        },
                        {
                          group: "CRM",
                          items: [
                            { key: "crmPipeDashDiscr", name: "CRM pipeline dashboard discrepancy", kind: "actionable" },
                            { key: "crmPipeAppDiscr", name: "CRM pipeline app discrepancy", kind: "actionable" },
                            { key: "crmConfDashDiscr", name: "CRM confirmed dashboard discrepancy", kind: "actionable" },
                            { key: "crmConfAppDiscr", name: "CRM confirmed app discrepancy", kind: "actionable" },
                            { key: "crmCopiedConfChecked", name: "CRM copied to Confirmed - checked", kind: "info" },
                            { key: "crmCopiedConfUnchecked", name: "CRM copied to Confirmed - unchecked", kind: "info" },
                            { key: "crmCopiedConfDelete", name: "CRM copied to Confirmed - delete", kind: "info" },
                          ],
                        },
                        {
                          group: "Expense",
                          items: [
                            { key: "contractorsDashboardDiscr", name: "Contractors discrepancy", kind: "actionable" },
                            { key: "passThroughDashboardDiscr", name: "Pass-through discrepancy", kind: "actionable" },
                            { key: "expenseAdded", name: "Expense added", kind: "info" },
                            { key: "expenseUnreconGaps", name: "Stale unreceived expense date changed", kind: "info" },
                          ],
                        },
                      ].map((g, gi) => (
                        <div key={g.group} style={{ marginTop: gi > 0 ? "14px" : 0, paddingTop: gi > 0 ? "12px" : 0, borderTop: gi > 0 ? "1px solid #f5f5f5" : "none" }}>
                          <div style={{ fontSize: "13px", fontWeight: "700", color: "#1a56db", marginBottom: "8px" }}>{g.group}</div>
                          {g.items.map((it, i) => (
                            <div key={it.key} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "6px 0", borderTop: i > 0 ? "1px solid #f5f5f5" : "none" }}>
                              <span style={{
                                fontSize: "10px", fontWeight: "700", textTransform: "uppercase", letterSpacing: "0.02em",
                                padding: "2px 7px", borderRadius: "10px", height: "fit-content", whiteSpace: "nowrap",
                                ...(it.kind === "actionable"
                                  ? { background: "#eef4ff", color: "#1d4ed8" }
                                  : { background: "#f4f4f5", color: "#71717a" }),
                              }}>
                                {it.kind === "actionable" ? "Actionable" : "Informational"}
                              </span>
                              <div style={{ fontSize: "13px", color: "#1a1a1a", paddingTop: "1px", flex: 1 }}>{it.name}</div>
                            </div>
                          ))}
                        </div>
                      ))}

                      <div style={{ marginTop: "16px", paddingTop: "14px", borderTop: "1px solid #e8e8e8", fontSize: "11px", color: "#888", lineHeight: "1.6" }}>
                        <strong>Actionable</strong> - generates an individual alert with options to accept or ignore, shown in the main alert list.{" "}
                        <strong>Informational</strong> - an event worth knowing about; acknowledge it directly on the alert card, with no options to act on.
                      </div>
                    </div>

                    {/* Proactive Checks */}
                    <div style={{ paddingTop: "18px", borderTop: "1px solid #f0f0f0" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "14px" }}>
                        <div style={{ paddingRight: "16px" }}>
                          <h3 style={{ margin: "0 0 6px", fontSize: "15px", fontWeight: "700", display: "flex", alignItems: "center", gap: "6px" }}>
                            <span>Proactive checks</span>
                            <HelpTooltip helpKey="system.proactiveChecks" isAdmin={effectiveIsAdmin} />
                          </h3>
                          <p style={{ margin: 0, fontSize: "12px", color: "#666" }}>
                            These checks run whenever the proactive category is due (see the frequency setting above), across every client, and surface as alerts on the Home screen when something needs attention.
                          </p>
                        </div>
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "6px", flexShrink: 0 }}>
                          <button className="triage-btn" disabled={isLoading} onClick={async () => {
                            setTriggeringProactive(true); setTriggerProactiveMsg("");
                            try {
                              await refreshTriage(true);
                              setTriggerProactiveMsg("✓ Checks complete! Alerts updated.");
                            } catch (e) { setTriggerProactiveMsg("Error: " + e.message); }
                            finally { setTriggeringProactive(false); }
                          }} style={{ background: "#f0f0f0", color: "#1a1a1a", border: "1px solid #ddd", padding: "6px 12px", borderRadius: "6px", fontSize: "12px", cursor: isLoading ? "default" : "pointer", whiteSpace: "nowrap" }}>
                            {isLoading ? <><Spinner size={12} />Running...</> : "▶ Run Checks Now"}
                          </button>
                          {triggerProactiveMsg && <span style={{ fontSize: "11px", color: triggerProactiveMsg.startsWith("✓") ? "#16a34a" : "#dc2626" }}>{triggerProactiveMsg}</span>}
                        </div>
                      </div>

                      {[
                        { name: "Retainer invoice monitoring", detail: "Flags retainer jobs where an invoice was scheduled to be sent but no invoice reference has been recorded." },
                        { name: "CRM data wipe detection", detail: "Watches for AutoLog entries warning that the CRM wiped a job's data blank." },
                        { name: "Revenue / total invoiced mismatch", detail: "Compares each job's revenue against the total invoiced amount, flagging zero-revenue jobs with invoices and material mismatches." },
                        { name: "Direct costs / total expenses mismatch", detail: "Compares each job's direct cost budget against total recorded expenses in the Confirmed tab." },
                        { name: "Pipeline / Confirmed overlap", detail: "Finds jobs present in both tabs where the Pipeline entry hasn't been properly closed out (likelihood not 0%, not marked copied to Confirmed)." },
                        { name: "Retainer shrink blocked", detail: "Flags retainer child rows that couldn't be automatically trimmed after a contract shrank, because the row already has actuals recorded." },
                        { name: "Uninvoiced new job", detail: "Flags jobs that started over a month ago but still have no real invoices recorded (only placeholders or empty slots)." },
                        { name: "Uninvoiced revenue on completed jobs", detail: "Flags project jobs (not retainers) that ended more than 2 weeks ago but still have uninvoiced revenue, excluding placeholder invoices and Draft invoices that haven't been sent." },
                        { name: "Unreceived expenses on completed jobs", detail: "Flags project jobs (not retainers) that ended more than 2 weeks ago but still have unreceived expenses against their direct cost budget, excluding manual estimates and unreconciled-gap placeholders." },
                        { name: "Stale UNRECON-GAP expenses", detail: "Flags unreconciled gap expense entries on the Outgoings tab that have an open balance and a received date that is more than 6 weeks ago." },
                        { name: "Deleted invoice detection", detail: "Flags invoices with a real reference on the Confirmed tab that no longer appear in the accounting system - a likely sign the invoice was deleted or voided." },
                        { name: "Job structure errors", detail: "Flags jobs with invalid dates or missing retainer periods, as well as invoice or expense slot layout issues on paired sheets (such as a multi-row retainer with an invoice on the parent row, or slots filled out of sequence)." },
                        { name: "Deleted expense detection", detail: "Flags expenses with a real reference that no longer appear in the accounting system - the expense equivalent of deleted invoice detection." },
                        { name: "Automation error detection", detail: "Watches the last 100 AutoLog entries for any occurrences of 'Error:', highlighting the error and the text that follows." },
                        { name: "Infinite loop & automation conflict detection", detail: "Detects situations where automation routines fight each other, such as within-run inverted changes (e.g. days to pay extended then shortened) or recurring multi-run flip-flops (e.g. client name differing between Xero and CRM)." },
                        { name: "Outgoings actuals updated from P&L", detail: "Flags instances where the automated P&L expenses sequence updated Outgoings actual amounts for a finalized month with a net delta." },
                        { name: "Unmapped P&L category quarantined", detail: "Flags newly detected nominal accounts in the P&L that are temporarily quarantined from Outgoings, allowing you to classify and map them with one click." },
                      ].map((c, i) => (
                        <div key={c.name} style={{ display: "flex", gap: "10px", padding: "8px 0", borderTop: i > 0 ? "1px solid #f0f0f0" : "none" }}>
                          <span style={{ color: "#16a34a", fontSize: "14px", lineHeight: "20px" }}>✓</span>
                          <div>
                            <div style={{ fontSize: "13px", fontWeight: "600", color: "#1a1a1a" }}>{c.name}</div>
                            <div style={{ fontSize: "12px", color: "#777", marginTop: "2px" }}>{c.detail}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Claude API Usage */}
                  <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "16px 20px", marginBottom: "20px" }}>
                    <h3 style={{ margin: "0 0 14px", fontSize: "15px", fontWeight: "700" }}>Claude API usage</h3>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))", gap: "12px" }}>
                      {[
                        { label: "This hour", calls: u?.thisHour?.calls ?? "–", cost: u?.thisHour?.cost ?? "–" },
                        { label: "Today", calls: u?.today?.calls ?? "–", cost: u?.today?.cost ?? "–" },
                        { label: "This week", calls: u?.week?.calls ?? "–", cost: u?.week?.cost ?? "–" },
                      ].map(({ label, calls, cost }) => (
                        <div key={label} style={{ background: "#f8f9ff", borderRadius: "8px", padding: "12px 14px", border: "1px solid #e8eaf0" }}>
                          <div style={{ fontSize: "11px", color: "#888", marginBottom: "4px" }}>{label}</div>
                          <div style={{ fontSize: "20px", fontWeight: "700", color: "#1a56db" }}>{calls}</div>
                          <div style={{ fontSize: "12px", color: "#666", marginTop: "2px" }}>calls · ${cost}</div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Limits config */}
                  <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "16px 20px", marginBottom: "20px" }}>
                    <h3 style={{ margin: "0 0 14px", fontSize: "15px", fontWeight: "700", display: "flex", alignItems: "center", gap: "6px" }}>
                      <span>Usage limits (precompute only)</span>
                      <HelpTooltip helpKey="system.claudeUsageLimits" isAdmin={effectiveIsAdmin} />
                    </h3>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "16px", marginBottom: "14px" }}>
                      {[
                        { label: "Hourly limit", val: settingsEditHourly, set: setSettingsEditHourly, hint: "Max Claude calls per hour during precompute" },
                        { label: "Daily limit", val: settingsEditDaily, set: setSettingsEditDaily, hint: "Max Claude calls per day during precompute" },
                        { label: "Anomaly threshold", val: settingsEditAnomaly, set: setSettingsEditAnomaly, hint: "If a client has ≥ this many invoice/expense alerts, skip ALL precompute Claude calls for that client" },
                      ].map(({ label, val, set, hint }) => (
                        <div key={label}>
                          <label style={{ fontSize: "12px", color: "#666", display: "block", marginBottom: "4px", fontWeight: "600" }}>{label}</label>
                          <input type="number" value={val} min={1} max={500}
                            onChange={e => set(parseInt(e.target.value) || 1)}
                            style={{ width: "100%", padding: "8px 10px", border: "1px solid #ddd", borderRadius: "6px", fontSize: "15px", boxSizing: "border-box" }} />
                          <div style={{ fontSize: "10px", color: "#999", marginTop: "4px" }}>{hint}</div>
                        </div>
                      ))}
                    </div>
                    <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
                      <button onClick={saveSettings} disabled={settingsSaving}
                        style={{ padding: "8px 20px", background: settingsSaving ? "#ccc" : "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: settingsSaving ? "default" : "pointer", fontSize: "13px", fontWeight: "600" }}>
                        {settingsSaving ? "Saving..." : "Save changes"}
                      </button>
                      {settingsSaveMsg && <span style={{ fontSize: "13px", color: settingsSaveMsg.startsWith("✓") ? "#166534" : "#dc2626" }}>{settingsSaveMsg}</span>}
                    </div>
                    <div style={{ marginTop: "12px", fontSize: "12px", color: "#888" }}>
                      Note: limits apply to automated precompute only. On-demand analysis (clicking an alert) is always unrestricted.
                    </div>
                  </div>

                  {/* Recent call log */}
                  <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "16px 20px", marginBottom: "20px" }}>
                    <details>
                      <summary style={{ fontSize: "15px", fontWeight: "700", cursor: "pointer", userSelect: "none" }}>Recent Claude API calls (last 50)</summary>
                      <div style={{ marginTop: "14px" }}>
                        {rows.length === 0 ? (
                          <div style={{ color: "#999", fontSize: "13px" }}>No calls recorded yet</div>
                        ) : (
                          <div style={{ overflowX: "auto" }}>
                            <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "12px" }}>
                              <thead>
                                <tr style={{ borderBottom: "2px solid #e0e0e0" }}>
                                  {["Time", "Source", "Client", "Alert type", "Tokens", "Cost (USD)"].map(h => (
                                    <th key={h} style={{ padding: "6px 10px", textAlign: "left", fontWeight: "600", color: "#555", whiteSpace: "nowrap" }}>{h}</th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {rows.map((r, i) => (
                                  <tr key={i} style={{ borderBottom: "1px solid #f0f0f0", background: i % 2 === 0 ? "#fff" : "#fafafa" }}>
                                    <td style={{ padding: "5px 10px", whiteSpace: "nowrap", color: "#666" }}>{r.ts ? new Date(r.ts).toLocaleString("en-GB") : "–"}</td>
                                    <td style={{ padding: "5px 10px" }}>{r.action || "–"}</td>
                                    <td style={{ padding: "5px 10px" }}>{r.client || "–"}</td>
                                    <td style={{ padding: "5px 10px" }}>{r.alertType || "–"}</td>
                                    <td style={{ padding: "5px 10px", textAlign: "right" }}>{r.tokens ? parseInt(r.tokens).toLocaleString() : "–"}</td>
                                    <td style={{ padding: "5px 10px", textAlign: "right" }}>${r.cost ? parseFloat(r.cost).toFixed(4) : "0.0000"}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    </details>
                  </div>

                  {/* Platform Access & Security Log */}
                  <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "16px 20px", marginBottom: "20px" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "16px", flexWrap: "wrap", gap: "10px" }}>
                      <div>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                          <span style={{ fontSize: "16px" }}>🛡️</span>
                          <h3 style={{ margin: 0, fontSize: "15px", fontWeight: "700", display: "inline-flex", alignItems: "center", gap: "6px" }}>
                            <span>Platform access & security log</span>
                            <HelpTooltip helpKey="system.securityLog" isAdmin={effectiveIsAdmin} />
                          </h3>
                        </div>
                        <p style={{ margin: "4px 0 0", fontSize: "12px", color: "#666" }}>
                          Global authentication activity, login requests, verification outcomes, and cross-client portal access.
                        </p>
                      </div>
                      <button
                        onClick={loadSecurityLogs}
                        disabled={securityLogsLoading}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          padding: "6px 14px",
                          background: "#f0f4ff",
                          color: "#0066cc",
                          border: "1px solid #d0e0ff",
                          borderRadius: "6px",
                          fontSize: "12px",
                          fontWeight: "600",
                          cursor: securityLogsLoading ? "wait" : "pointer",
                          transition: "all 0.15s ease"
                        }}
                      >
                        {securityLogsLoading ? <><Spinner size={12} color="#0066cc" /> Refreshing...</> : "↻ Refresh log"}
                      </button>
                    </div>

                    {/* Summary KPI Cards */}
                    {(() => {
                      const total = securityLogs.length;
                      const logins = securityLogs.filter(l => l.action?.includes("SUCCESS") || l.action?.includes("ENTERED")).length;
                      const requested = securityLogs.filter(l => l.action?.includes("REQUESTED") || l.action?.includes("OTP")).length;
                      const blocked = securityLogs.filter(l => l.action?.includes("FAILED") || l.action?.includes("BLOCKED") || l.action?.includes("LOCKED")).length;

                      const filtered = securityLogs.filter(item => {
                        if (securityFilter === "success") {
                          if (!item.action?.includes("SUCCESS") && !item.action?.includes("ENTERED")) return false;
                        } else if (securityFilter === "requested") {
                          if (!item.action?.includes("REQUESTED") && !item.action?.includes("OTP")) return false;
                        } else if (securityFilter === "failure") {
                          if (!item.action?.includes("FAILED") && !item.action?.includes("BLOCKED") && !item.action?.includes("LOCKED")) return false;
                        }

                        if (securitySearch.trim()) {
                          const q = securitySearch.toLowerCase();
                          const combined = `${item.user || ""} ${item.client || ""} ${item.action || ""} ${item.ip || ""} ${item.summary || ""} ${item.provider || ""}`.toLowerCase();
                          if (!combined.includes(q)) return false;
                        }
                        return true;
                      });

                      return (
                        <div>
                          {/* Metric Chips */}
                          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: "10px", marginBottom: "16px" }}>
                            {[
                              { label: "Total events", count: total, color: "#1a56db", bg: "#f8f9ff", border: "#e8eaf0" },
                              { label: "Logins & access", count: logins, color: "#166534", bg: "#f0fdf4", border: "#bbf7d0" },
                              { label: "Passcodes sent", count: requested, color: "#0369a1", bg: "#f0f9ff", border: "#bae6fd" },
                              { label: "Failed / blocked", count: blocked, color: blocked > 0 ? "#991b1b" : "#666", bg: blocked > 0 ? "#fef2f2" : "#f9fafb", border: blocked > 0 ? "#fecaca" : "#e5e7eb" }
                            ].map(k => (
                              <div key={k.label} style={{ background: k.bg, borderRadius: "8px", padding: "8px 12px", border: `1px solid ${k.border}` }}>
                                <div style={{ fontSize: "11px", color: "#666", marginBottom: "1px" }}>{k.label}</div>
                                <div style={{ fontSize: "18px", fontWeight: "700", color: k.color, lineHeight: 1.15 }}>{securityLogsLoading ? "–" : k.count}</div>
                              </div>
                            ))}
                          </div>

                          {/* Filter Pills and Search */}
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", marginBottom: "14px", flexWrap: "wrap" }}>
                            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                              {[
                                { key: "all", label: `All (${total})` },
                                { key: "success", label: `Logins & access (${logins})` },
                                { key: "requested", label: `Passcodes (${requested})` },
                                { key: "failure", label: `Failures & blocks (${blocked})` }
                              ].map(f => (
                                <button
                                  key={f.key}
                                  onClick={() => setSecurityFilter(f.key)}
                                  style={{
                                    padding: "5px 11px",
                                    borderRadius: "20px",
                                    border: securityFilter === f.key ? "1px solid #1a56db" : "1px solid #d1d5db",
                                    background: securityFilter === f.key ? "#1a56db" : "#fff",
                                    color: securityFilter === f.key ? "#fff" : "#4b5563",
                                    fontSize: "12px",
                                    fontWeight: securityFilter === f.key ? "600" : "500",
                                    cursor: "pointer",
                                    transition: "all 0.1s ease"
                                  }}
                                >
                                  {f.label}
                                </button>
                              ))}
                            </div>

                            <div style={{ minWidth: "220px", flex: "1 1 220px", maxWidth: "340px" }}>
                              <DeferredSearchInput
                                type="text"
                                value={securitySearch}
                                onChange={e => setSecuritySearch(e.target.value)}
                                placeholder="Filter by email, client, IP..."
                                showClearButton
                                style={{
                                  width: "100%",
                                  padding: "6px 12px",
                                  borderRadius: "6px",
                                  border: "1px solid #d1d5db",
                                  fontSize: "12px",
                                  boxSizing: "border-box"
                                }}
                              />
                            </div>
                          </div>

                          {securityLogsLoading && securityLogs.length === 0 ? (
                            <div style={{ overflowX: "auto", border: "1px solid #e5e7eb", borderRadius: "8px" }}>
                              <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "12px", textAlign: "left" }}>
                                <thead>
                                  <tr style={{ background: "#f9fafb", borderBottom: "1px solid #e5e7eb" }}>
                                    {["Time", "Status", "User", "Client / Scope", "IP / Method", "Details"].map(h => (
                                      <th key={h} style={{ padding: "8px 12px", fontWeight: "600", color: "#4b5563" }}>{h}</th>
                                    ))}
                                  </tr>
                                </thead>
                                <tbody>
                                  {Array.from({ length: 4 }).map((_, r) => (
                                    <tr key={r} style={{ borderBottom: r === 3 ? "none" : "1px solid #f3f4f6", background: r % 2 === 0 ? "#fff" : "#fafafa" }}>
                                      <td style={{ padding: "10px 12px" }}><Skeleton width="110px" height="11px" /></td>
                                      <td style={{ padding: "10px 12px" }}><Skeleton width="60px" height="18px" borderRadius="10px" /></td>
                                      <td style={{ padding: "10px 12px" }}><Skeleton width="90px" height="12px" /></td>
                                      <td style={{ padding: "10px 12px" }}><Skeleton width="80px" height="12px" /></td>
                                      <td style={{ padding: "10px 12px" }}><Skeleton width="100px" height="12px" /></td>
                                      <td style={{ padding: "10px 12px" }}><Skeleton width="140px" height="12px" /></td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          ) : filtered.length === 0 ? (
                            <div style={{ padding: "24px", textAlign: "center", background: "#f9fafb", borderRadius: "8px", border: "1px dashed #d1d5db", color: "#6b7280", fontSize: "13px" }}>
                              {securitySearch.trim() || securityFilter !== "all"
                                ? "No security events match the active filters."
                                : "No security or authentication events recorded yet."}
                            </div>
                          ) : (
                            <div style={{ overflowX: "auto", border: "1px solid #e5e7eb", borderRadius: "8px" }}>
                              <table style={{ borderCollapse: "collapse", width: "100%", fontSize: "12px", textAlign: "left" }}>
                                <thead>
                                  <tr style={{ background: "#f9fafb", borderBottom: "1px solid #e5e7eb" }}>
                                    {["Time", "Status", "User", "Client / Scope", "IP / Method", "Details"].map(h => (
                                      <th key={h} style={{ padding: "8px 12px", fontWeight: "600", color: "#4b5563", whiteSpace: "nowrap" }}>{h}</th>
                                    ))}
                                  </tr>
                                </thead>
                                <tbody>
                                  {filtered.map((r, i) => {
                                    const badge = getSecurityBadgeStyle(r.action);
                                    const isExpanded = expandedLogId === r.id;
                                    const isSystemScope = r.client === "System" || r.client === "Multi-Client" || r.client === "Unregistered";
                                    return (
                                      <React.Fragment key={r.id || i}>
                                        <tr
                                          style={{
                                            borderBottom: isExpanded ? "none" : "1px solid #f3f4f6",
                                            background: i % 2 === 0 ? "#fff" : "#fafafa"
                                          }}
                                        >
                                          <td style={{ padding: "8px 12px", whiteSpace: "nowrap", color: "#6b7280", fontSize: "11px" }}>
                                            {r.timestamp}
                                          </td>
                                          <td style={{ padding: "8px 12px", whiteSpace: "nowrap" }}>
                                            <span style={{
                                              display: "inline-flex",
                                              alignItems: "center",
                                              gap: "4px",
                                              padding: "2px 8px",
                                              borderRadius: "12px",
                                              background: badge.bg,
                                              color: badge.color,
                                              border: `1px solid ${badge.border}`,
                                              fontSize: "11px",
                                              fontWeight: "600"
                                            }}>
                                              {badge.label}
                                            </span>
                                          </td>
                                          <td style={{ padding: "8px 12px", color: "#111827", fontWeight: "500", whiteSpace: "nowrap" }}>
                                            {r.user || "–"}
                                          </td>
                                          <td style={{ padding: "8px 12px", whiteSpace: "nowrap" }}>
                                            <span style={{
                                              display: "inline-block",
                                              padding: "2px 6px",
                                              borderRadius: "4px",
                                              background: isSystemScope ? "#f3e8ff" : "#eff6ff",
                                              color: isSystemScope ? "#6b21a8" : "#1e40af",
                                              border: `1px solid ${isSystemScope ? "#e9d5ff" : "#dbeafe"}`,
                                              fontSize: "11px",
                                              fontWeight: "500"
                                            }}>
                                              {r.client || "System"}
                                            </span>
                                          </td>
                                          <td style={{ padding: "8px 12px", color: "#6b7280", whiteSpace: "nowrap", fontSize: "11px" }}>
                                            {r.ip !== "-" ? r.ip : ""} {r.provider !== "-" ? `(${r.provider})` : ""}
                                          </td>
                                          <td style={{ padding: "8px 12px", color: "#374151" }}>
                                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                                              <span style={{ fontSize: "12px" }}>{r.summary}</span>
                                              {r.details && Object.keys(r.details).length > 0 && (
                                                <button
                                                  onClick={() => setExpandedLogId(isExpanded ? null : r.id)}
                                                  style={{
                                                    background: "none",
                                                    border: "none",
                                                    color: "#0066cc",
                                                    cursor: "pointer",
                                                    fontSize: "11px",
                                                    padding: "2px 6px",
                                                    whiteSpace: "nowrap"
                                                  }}
                                                >
                                                  {isExpanded ? "Hide" : "JSON"}
                                                </button>
                                              )}
                                            </div>
                                          </td>
                                        </tr>
                                        {isExpanded && r.details && (
                                          <tr style={{ background: "#f8f9fa", borderBottom: "1px solid #e5e7eb" }}>
                                            <td colSpan={6} style={{ padding: "8px 16px" }}>
                                              <pre style={{
                                                margin: 0,
                                                padding: "8px 12px",
                                                background: "#1f2937",
                                                color: "#f3f4f6",
                                                borderRadius: "6px",
                                                fontSize: "11px",
                                                overflowX: "auto",
                                                fontFamily: "monospace"
                                              }}>
                                                {JSON.stringify(r.details, null, 2)}
                                              </pre>
                                            </td>
                                          </tr>
                                        )}
                                      </React.Fragment>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>

                  {/* Triage Diagnostic */}
                  <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "16px 20px", marginBottom: "20px" }}>
                    <h3 style={{ margin: "0 0 6px", fontSize: "15px", fontWeight: "700", display: "flex", alignItems: "center", gap: "6px" }}>
                      <span>Triage diagnostic</span>
                      <HelpTooltip helpKey="system.triageDiagnostic" isAdmin={effectiveIsAdmin} />
                    </h3>
                    <p style={{ margin: "0 0 14px", fontSize: "12px", color: "#666" }}>
                      Compare what the Refresh button generates against AlertMemory for a specific client. Reveals fingerprint mismatches between start_triage and the GAS precompute.
                    </p>
                    <div style={{ display: "flex", gap: "10px", alignItems: "center", marginBottom: "14px" }}>
                      <select value={diagClientName} onChange={e => { setDiagClientName(e.target.value); setDiagResult(null); setDiagError(""); }}
                        style={{ flex: 1, padding: "8px 10px", border: "1px solid #ddd", borderRadius: "6px", fontSize: "13px" }}>
                        <option value="">Select a client...</option>
                        {(clientsWithFlags || []).map(c => (
                          <option key={c.clientName} value={c.clientName}>{c.clientName}</option>
                        ))}
                      </select>
                      <button className="triage-btn" disabled={!diagClientName || diagLoading}
                        onClick={async () => {
                          const client = (clientsWithFlags || []).find(c => c.clientName === diagClientName);
                          if (!client) return;
                          setDiagLoading(true); setDiagResult(null); setDiagError("");
                          try {
                            const res = await fetch("/api/triage", {
                              method: "POST", headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({
                                action: "debug_compare_triage",
                                ...(client.clientId ? { clientId: client.clientId } : {}),
                                clientName: client.clientName,
                                clientFlags: client.flags || {}
                              })
                            });
                            const d = await res.json();
                            if (d.success) setDiagResult(d);
                            else setDiagError(d.error || "Unknown error");
                          } catch (e) { setDiagError(e.message); }
                          finally { setDiagLoading(false); }
                        }}
                        style={{ padding: "8px 16px", background: diagLoading ? "#ccc" : "#0066cc", color: "#fff", border: "none", borderRadius: "6px", fontSize: "13px", fontWeight: "600", cursor: diagLoading ? "default" : "pointer", whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: "6px" }}>
                        {diagLoading ? <><Spinner size={12} color="#fff" /> Running...</> : "Run diagnostic"}
                      </button>
                    </div>

                    {diagError && <div style={{ color: "#dc2626", fontSize: "13px", marginBottom: "12px" }}>Error: {diagError}</div>}

                    {diagResult && (() => {
                      const s = diagResult.summary;
                      return (
                        <div>
                          {/* Summary counts */}
                          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: "8px", marginBottom: "16px" }}>
                            {[
                              { label: "Generated", val: s.generated, sub: `inv:${s.inv} dir:${s.dir} crmP:${s.crmPipe} crmC:${s.crmConf}` },
                              { label: "Would filter", val: s.wouldBeFiltered, color: "#166534" },
                              { label: "Would pass through", val: s.wouldPassThrough, color: s.wouldPassThrough > 0 ? "#dc2626" : "#166534" },
                              { label: "AM entries with no match", val: s.unmatchedAlertMemoryEntries, color: s.unmatchedAlertMemoryEntries > 0 ? "#b45309" : "#166534" },
                              { label: "Not in AM anywhere", val: s.notInAnyAlertMemory, color: s.notInAnyAlertMemory > 0 ? "#dc2626" : "#166534" },
                              { label: "Stored under diff. client", val: s.foundUnderDifferentClient, color: s.foundUnderDifferentClient > 0 ? "#7c3aed" : "#166534" },
                            ].map(({ label, val, color, sub }) => (
                              <div key={label} style={{ background: "#f8f9ff", borderRadius: "8px", padding: "10px 12px", border: "1px solid #e8eaf0" }}>
                                <div style={{ fontSize: "10px", color: "#888", marginBottom: "2px" }}>{label}</div>
                                <div style={{ fontSize: "22px", fontWeight: "700", color: color || "#1a56db" }}>{val}</div>
                                {sub && <div style={{ fontSize: "10px", color: "#999", marginTop: "2px" }}>{sub}</div>}
                              </div>
                            ))}
                          </div>

                          {/* Alerts passing through (problem alerts) */}
                          {diagResult.generatedAlerts.filter(a => !a.wouldBeFiltered).length > 0 && (
                            <div style={{ marginBottom: "16px" }}>
                              <div style={{ fontSize: "12px", fontWeight: "700", color: "#dc2626", marginBottom: "6px" }}>
                                ⚠ Alerts that would PASS THROUGH (not suppressed):
                              </div>
                              {diagResult.generatedAlerts.filter(a => !a.wouldBeFiltered).map((a, i) => (
                                <div key={i} style={{ background: "#fff5f5", border: "1px solid #fecaca", borderRadius: "6px", padding: "8px 10px", marginBottom: "6px", fontSize: "11px" }}>
                                  <div style={{ fontWeight: "600", marginBottom: "2px" }}>{a.flagType} · hash: {a.fingerprintHash} · AM: {a.amStatus}</div>
                                  <div style={{ color: "#555", marginBottom: "4px" }}>{a.summary}</div>
                                  <div style={{ fontFamily: "monospace", color: "#888", wordBreak: "break-all", fontSize: "10px" }}>{a.rawFingerprint}</div>
                                </div>
                              ))}
                            </div>
                          )}

                          {/* AlertMemory entries with no matching generated alert */}
                          {diagResult.unmatchedAlertMemoryEntries.length > 0 && (
                            <div style={{ marginBottom: "16px" }}>
                              <div style={{ fontSize: "12px", fontWeight: "700", color: "#b45309", marginBottom: "6px" }}>
                                ⚠ AlertMemory entries with NO matching generated alert (old hashes):
                              </div>
                              {diagResult.unmatchedAlertMemoryEntries.map((r, i) => (
                                <div key={i} style={{ background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", padding: "8px 10px", marginBottom: "6px", fontSize: "11px" }}>
                                  <div style={{ fontWeight: "600" }}>{r.alertType} · hash: {r.fingerprintHash} · status: {r.status}</div>
                                  <div style={{ color: "#555" }}>{r.alertSummary}</div>
                                </div>
                              ))}
                            </div>
                          )}

                          {/* Alerts found under a different client name */}
                          {diagResult.foundUnderDifferentClient?.length > 0 && (
                            <div style={{ marginBottom: "16px" }}>
                              <div style={{ fontSize: "12px", fontWeight: "700", color: "#7c3aed", marginBottom: "6px" }}>
                                ⚠ Alerts found in AM under a DIFFERENT client name:
                              </div>
                              {diagResult.foundUnderDifferentClient.map((r, i) => (
                                <div key={i} style={{ background: "#f5f3ff", border: "1px solid #ddd6fe", borderRadius: "6px", padding: "8px 10px", marginBottom: "6px", fontSize: "11px" }}>
                                  <div style={{ fontWeight: "600" }}>{r.flagType} · hash: {r.hash} · stored as: {r.storedClientName} · status: {r.status}</div>
                                </div>
                              ))}
                            </div>
                          )}

                          {/* All generated alerts (collapsed detail) */}
                          <details style={{ fontSize: "11px" }}>
                            <summary style={{ cursor: "pointer", color: "#1a56db", marginBottom: "8px", userSelect: "none" }}>
                              Show all {diagResult.generatedAlerts.length} generated alerts
                            </summary>
                            {diagResult.generatedAlerts.map((a, i) => (
                              <div key={i} style={{ background: a.wouldBeFiltered ? "#f0fdf4" : "#fff5f5", border: `1px solid ${a.wouldBeFiltered ? "#bbf7d0" : "#fecaca"}`, borderRadius: "6px", padding: "8px 10px", marginBottom: "6px" }}>
                                <div style={{ fontWeight: "600", marginBottom: "2px" }}>{a.wouldBeFiltered ? "✓" : "✗"} {a.flagType} · {a.fingerprintHash} · {a.amStatus}</div>
                                <div style={{ color: "#555", marginBottom: "4px" }}>{a.summary}</div>
                                <div style={{ fontFamily: "monospace", color: "#888", wordBreak: "break-all", fontSize: "10px" }}>{a.rawFingerprint}</div>
                              </div>
                            ))}
                          </details>
                        </div>
                      );
                    })()}
                  </div>
                </>
              )}
            </>
          )}
        </>
      )}

      <style jsx>{`
        .pma-settings-mode-label-short {
          display: none;
        }
        @media (max-width: 640px) {
          .pma-settings-header {
            padding: 12px 14px !important;
            margin-bottom: 14px !important;
            gap: 10px !important;
          }
          .pma-settings-mode-container {
            width: 100% !important;
            display: flex !important;
            box-sizing: border-box !important;
          }
          .pma-settings-mode-container button {
            flex: 1 1 0 !important;
            text-align: center !important;
            padding: 7px 8px !important;
            font-size: 12px !important;
            justify-content: center !important;
          }
          .pma-settings-mode-label-full {
            display: none !important;
          }
          .pma-settings-mode-label-short {
            display: inline !important;
          }
        }
      `}</style>
    </div>
  );
}