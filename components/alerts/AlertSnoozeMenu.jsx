import React, { useEffect, useRef, useState } from "react";
import Spinner from "../Spinner";
import { computeSnoozePresetIso, formatSnoozePresetShortDate } from "../../utils/helpers";

/**
 * Compact one-click snooze menu for alerts ("Snooze 1 week", "Until month-end",
 * "Until 1st of next month", or "Custom date (create task)...").
 */
export default function AlertSnoozeMenu({
  alert,
  isProactive = true,
  isInfo = false,
  sessionId = "",
  isReadOnly = false,
  onSnoozed,
  onCustomTask,
  refreshTaskCount,
  disabled = false,
  buttonStyle = {},
}) {
  const [open, setOpen] = useState(false);
  const [busyPreset, setBusyPreset] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const containerRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDocClick = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (isReadOnly) return null;

  const oneWeekIso = computeSnoozePresetIso("1_week");
  const monthEndIso = computeSnoozePresetIso("month_end");
  const nextMonthIso = computeSnoozePresetIso("next_month");

  const presets = [
    { key: "1_week", label: `Snooze 1 week (${formatSnoozePresetShortDate(oneWeekIso)})`, iso: oneWeekIso },
    { key: "month_end", label: `Until month-end (${formatSnoozePresetShortDate(monthEndIso)})`, iso: monthEndIso },
    { key: "next_month", label: `Until 1st of next month (${formatSnoozePresetShortDate(nextMonthIso)})`, iso: nextMonthIso },
  ];

  const handleSelectPreset = async (preset) => {
    if (!alert || busyPreset) return;
    setBusyPreset(preset.key);
    setErrorMsg("");
    try {
      const snoozedUntil = preset.iso ? new Date(preset.iso).toISOString() : null;
      const payloadAlert = isInfo && !alert.heading
        ? { ...alert, heading: alert.flagName || alert.flagType, detail: alert.flagDetail, summary: { summary: alert.flagDetail } }
        : alert;
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create_task",
          alert: payloadAlert,
          taskNote: "",
          snoozedUntil,
          sessionId: sessionId || "",
          isProactive: Boolean(isProactive),
          isInfo: Boolean(isInfo),
          ...(isProactive && alert?.alertKey ? { proactiveAlertKey: alert.alertKey } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to snooze alert.");
      }
      setOpen(false);
      refreshTaskCount?.(true);
      if (typeof onSnoozed === "function") {
        onSnoozed(alert, data);
      }
    } catch (err) {
      setErrorMsg(err?.message || "Failed to snooze.");
    } finally {
      setBusyPreset("");
    }
  };

  return (
    <div ref={containerRef} style={{ position: "relative", display: "inline-flex", alignItems: "stretch" }}>
      <button
        type="button"
        className="triage-btn"
        disabled={disabled || Boolean(busyPreset)}
        onClick={(e) => {
          e.stopPropagation();
          setErrorMsg("");
          setOpen((v) => !v);
        }}
        style={{
          padding: "4px 12px",
          backgroundColor: "#ffffff",
          border: "1px solid #fcd34d",
          borderRadius: "6px",
          color: "#b45309",
          fontSize: "12px",
          fontWeight: "600",
          lineHeight: "normal",
          boxShadow: "0 1px 2px rgba(15, 23, 42, 0.04)",
          cursor: disabled || busyPreset ? "wait" : "pointer",
          display: "inline-flex",
          alignItems: "center",
          gap: "5px",
          whiteSpace: "nowrap",
          ...buttonStyle,
        }}
        title="Snooze alert"
      >
        {busyPreset ? <><Spinner size={11} color="#b45309" /> Snoozing...</> : "Snooze ▾"}
      </button>

      {open && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: "absolute",
            right: 0,
            top: "calc(100% + 4px)",
            minWidth: "225px",
            backgroundColor: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            boxShadow: "0 10px 25px rgba(15, 23, 42, 0.16)",
            zIndex: 80,
            padding: "4px",
            display: "flex",
            flexDirection: "column",
            gap: "2px",
          }}
        >
          {presets.map((p) => (
            <button
              key={p.key}
              type="button"
              disabled={Boolean(busyPreset)}
              onClick={() => handleSelectPreset(p)}
              style={{
                textAlign: "left",
                width: "100%",
                padding: "7px 10px",
                fontSize: "12px",
                fontWeight: "500",
                color: "#1e293b",
                backgroundColor: "transparent",
                border: "none",
                borderRadius: "5px",
                cursor: busyPreset ? "wait" : "pointer",
              }}
              onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = "#fef3c7"; }}
              onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = "transparent"; }}
            >
              {busyPreset === p.key ? "Snoozing..." : p.label}
            </button>
          ))}
          {typeof onCustomTask === "function" && (
            <>
              <div style={{ height: "1px", backgroundColor: "#e2e8f0", margin: "2px 4px" }} />
              <button
                type="button"
                disabled={Boolean(busyPreset)}
                onClick={() => {
                  setOpen(false);
                  onCustomTask();
                }}
                style={{
                  textAlign: "left",
                  width: "100%",
                  padding: "7px 10px",
                  fontSize: "12px",
                  fontWeight: "600",
                  color: "#6d28d9",
                  backgroundColor: "transparent",
                  border: "none",
                  borderRadius: "5px",
                  cursor: "pointer",
                }}
                onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = "#f5f3ff"; }}
                onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = "transparent"; }}
              >
                Custom date & note...
              </button>
            </>
          )}
          {errorMsg && (
            <div style={{ padding: "5px 8px", fontSize: "11px", color: "#b91c1c", backgroundColor: "#fef2f2", borderRadius: "4px", marginTop: "2px" }}>
              {errorMsg}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
