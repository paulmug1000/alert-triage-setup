import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Spinner from "../Spinner";
import {
  getAlertSnoozePresets,
  getRecentCustomSnoozes,
  recordRecentCustomSnooze,
  sanitizeSpreadsheetTerms,
} from "../../utils/helpers";
import { useOptionalAppGlobals } from "../../hooks/useAppGlobals";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../../hooks/useModalEscape";

const VIEWPORT_MARGIN = 12;
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * Compact one-click snooze menu for alerts ("Tomorrow", "In two days",
 * "Next week", "One week's time", "Next month", or "Custom").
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
  exitState = null,
  buttonStyle = {},
}) {
  const [open, setOpen] = useState(false);
  const [busyPreset, setBusyPreset] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [menuPos, setMenuPos] = useState(null);
  const [recentSnoozesVersion, setRecentSnoozesVersion] = useState(0);
  const containerRef = useRef(null);
  const buttonRef = useRef(null);
  const menuRef = useRef(null);
  const { user } = useOptionalAppGlobals();
  const userEmail =
    user?.email ||
    (typeof window !== "undefined" ? window.__PULSE_SESSION_USER__?.email : "") ||
    "";

  const computeMenuPos = useCallback(() => {
    if (typeof window === "undefined" || !buttonRef.current) return null;
    const rect = buttonRef.current.getBoundingClientRect();
    const estWidth = menuRef.current?.offsetWidth || 235;
    const estHeight = menuRef.current?.offsetHeight || 245;
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    const openUpward = spaceBelow < estHeight + VIEWPORT_MARGIN && spaceAbove > spaceBelow;

    const left =
      rect.left + estWidth <= window.innerWidth - VIEWPORT_MARGIN
        ? Math.max(VIEWPORT_MARGIN, rect.left)
        : Math.max(
            VIEWPORT_MARGIN,
            Math.min(rect.right - estWidth, window.innerWidth - estWidth - VIEWPORT_MARGIN)
          );

    if (openUpward) {
      return {
        top: "auto",
        bottom: Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.top + 4),
        left,
        maxHeight: Math.max(120, spaceAbove - VIEWPORT_MARGIN),
      };
    }

    return {
      top: Math.max(VIEWPORT_MARGIN, rect.bottom + 4),
      bottom: "auto",
      left,
      maxHeight: Math.max(120, spaceBelow - VIEWPORT_MARGIN),
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!open) return undefined;
    const updatePos = () => {
      const next = computeMenuPos();
      if (next) setMenuPos(next);
    };
    updatePos();
    window.addEventListener("scroll", updatePos, true);
    window.addEventListener("resize", updatePos);
    return () => {
      window.removeEventListener("scroll", updatePos, true);
      window.removeEventListener("resize", updatePos);
    };
  }, [open, computeMenuPos]);

  useModalEscape(Boolean(open), () => setOpen(false), {
    isSaving: Boolean(busyPreset),
    priority: MODAL_ESCAPE_PRIORITY.POPOVER,
  });

  useEffect(() => {
    if (!open) return undefined;
    const onDocClick = (e) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target) &&
        (!menuRef.current || !menuRef.current.contains(e.target))
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
    };
  }, [open]);

  if (isReadOnly) return null;

  void recentSnoozesVersion;
  const presets = open ? getAlertSnoozePresets() : [];
  const recentCustomSnoozes = open ? getRecentCustomSnoozes({ userEmail }) : [];

  const handleSelectPreset = async (preset, { isRecentCustom = false } = {}) => {
    if (!alert || busyPreset) return;
    if (isRecentCustom) {
      const targetMs = Date.parse(preset.iso);
      if (!Number.isFinite(targetMs) || targetMs <= Date.now()) {
        getRecentCustomSnoozes({ userEmail });
        setRecentSnoozesVersion((v) => v + 1);
        setErrorMsg("That snooze time has already passed.");
        return;
      }
    }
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
      if (isRecentCustom && snoozedUntil) {
        recordRecentCustomSnooze(snoozedUntil, { userEmail, skipBuiltInPresets: false });
      }
      setOpen(false);
      refreshTaskCount?.(true);
      if (typeof onSnoozed === "function") {
        onSnoozed(alert, data, preset);
      }
    } catch (err) {
      setErrorMsg(sanitizeSpreadsheetTerms(err?.message || "Failed to snooze."));
    } finally {
      setBusyPreset("");
    }
  };

  const isSnoozedExit = exitState?.kind === "snoozed";
  const isBlockedByExit = Boolean(exitState);

  return (
    <div ref={containerRef} style={{ position: "relative", display: "inline-flex", alignItems: "stretch" }}>
      <button
        ref={buttonRef}
        type="button"
        className="triage-btn"
        disabled={disabled || Boolean(busyPreset) || isBlockedByExit}
        onClick={(e) => {
          e.stopPropagation();
          setErrorMsg("");
          if (!open) {
            const initialPos = computeMenuPos();
            if (initialPos) setMenuPos(initialPos);
          }
          setOpen((v) => !v);
        }}
        style={{
          padding: "4px 12px",
          backgroundColor: isSnoozedExit ? "#fef3c7" : "#ffffff",
          border: `1px solid ${isSnoozedExit ? "#f59e0b" : "#fcd34d"}`,
          borderRadius: "6px",
          color: isSnoozedExit ? "#92400e" : "#b45309",
          fontSize: "var(--pma-text-sm, 12px)",
          fontWeight: "600",
          lineHeight: "normal",
          boxShadow: "0 1px 2px rgba(15, 23, 42, 0.04)",
          cursor: disabled || busyPreset || isBlockedByExit ? "wait" : "pointer",
          display: "inline-flex",
          alignItems: "center",
          gap: "5px",
          whiteSpace: "nowrap",
          ...buttonStyle,
        }}
        title="Snooze alert"
      >
        {isSnoozedExit ? "Snoozed" : busyPreset ? <><Spinner size={11} color="#b45309" /> Snoozing...</> : "Snooze ▾"}
      </button>

      {open && typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "fixed",
              top: menuPos?.top ?? "auto",
              bottom: menuPos?.bottom ?? "auto",
              left: menuPos?.left ?? VIEWPORT_MARGIN,
              maxHeight: menuPos?.maxHeight ?? "calc(100vh - 24px)",
              overflowY: "auto",
              minWidth: "225px",
              backgroundColor: "#ffffff",
              border: "1px solid #cbd5e1",
              borderRadius: "8px",
              boxShadow: "0 10px 25px rgba(15, 23, 42, 0.16)",
              zIndex: 9999,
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
                  fontSize: "var(--pma-text-sm, 12px)",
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
            {recentCustomSnoozes.length > 0 && (
              <>
                <div style={{ height: "1px", backgroundColor: "#e2e8f0", margin: "2px 4px" }} />
                <div
                  style={{
                    padding: "4px 10px 2px",
                    fontSize: "var(--pma-text-2xs, 10.5px)",
                    fontWeight: "600",
                    color: "#64748b",
                    letterSpacing: "0.02em",
                  }}
                >
                  Last used
                </div>
                {recentCustomSnoozes.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    disabled={Boolean(busyPreset)}
                    onClick={() => handleSelectPreset(item, { isRecentCustom: true })}
                    style={{
                      textAlign: "left",
                      width: "100%",
                      padding: "7px 10px",
                      fontSize: "var(--pma-text-sm, 12px)",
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
                    {busyPreset === item.key ? "Snoozing..." : item.label}
                  </button>
                ))}
              </>
            )}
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
                    fontSize: "var(--pma-text-sm, 12px)",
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
                  Custom
                </button>
              </>
            )}
            {errorMsg && (
              <div style={{ padding: "5px 8px", fontSize: "var(--pma-text-xs, 11px)", color: "#b91c1c", backgroundColor: "#fef2f2", borderRadius: "4px", marginTop: "2px" }}>
                {errorMsg}
              </div>
            )}
          </div>,
          document.body
        )}
    </div>
  );
}
