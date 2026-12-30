import React from "react";
import { ALERT_EXIT_THEMES } from "../../utils/alertExitAnimation";

function StatusIcon({ type, color }) {
  const common = {
    width: 13,
    height: 13,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: color,
    strokeWidth: 2.5,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": "true",
    style: { flexShrink: 0 },
  };

  if (type === "clock") {
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="9" />
        <polyline points="12 7 12 12 15.5 14" />
      </svg>
    );
  }
  if (type === "ban") {
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="9" />
        <line x1="5.6" y1="5.6" x2="18.4" y2="18.4" />
      </svg>
    );
  }
  if (type === "skip") {
    return (
      <svg {...common}>
        <polygon points="5 4 15 12 5 20 5 4" />
        <line x1="19" y1="5" x2="19" y2="19" />
      </svg>
    );
  }
  if (type === "undo") {
    return (
      <svg {...common}>
        <polyline points="9 14 4 9 9 4" />
        <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

export function AlertActionStatusBadge({ exitState, style = {} }) {
  if (!exitState) return null;
  const theme = exitState.theme || ALERT_EXIT_THEMES[exitState.kind] || ALERT_EXIT_THEMES.actioned;
  const label = exitState.label || theme.defaultLabel;

  return (
    <span
      className="pma-alert-exit-badge"
      role="status"
      aria-live="polite"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "5px",
        padding: "3px 10px",
        borderRadius: "999px",
        backgroundColor: theme.badgeBg,
        border: `1px solid ${theme.badgeBorder}`,
        color: theme.badgeText,
        fontSize: "var(--pma-text-xs, 11.5px)",
        fontWeight: 700,
        lineHeight: 1.25,
        whiteSpace: "nowrap",
        boxShadow: "0 2px 8px rgba(15, 23, 42, 0.12)",
        pointerEvents: "none",
        ...style,
      }}
    >
      <StatusIcon type={theme.icon} color={theme.badgeText} />
      <span>{label}</span>
    </span>
  );
}

export function getAlertExitCardStyle(exitState, baseStyle = {}) {
  if (!exitState) return baseStyle;
  const theme = exitState.theme || ALERT_EXIT_THEMES[exitState.kind] || ALERT_EXIT_THEMES.actioned;
  return {
    ...baseStyle,
    backgroundColor: theme.bg,
    background: theme.bg,
    borderColor: theme.border,
    boxShadow: `0 0 0 2px ${theme.ring}`,
    transition: "background-color 180ms ease, border-color 180ms ease, box-shadow 180ms ease",
  };
}

export default function AnimatedAlertExitWrapper({
  exitState = null,
  gapPx = 12,
  pulseHighlight = false,
  children,
}) {
  const isExiting = Boolean(exitState);
  const isCollapsing = exitState?.phase === "collapsing";
  const badge = exitState ? (
    <AlertActionStatusBadge
      exitState={exitState}
      style={{ position: "absolute", top: "10px", right: "12px", zIndex: 5 }}
    />
  ) : null;
  const cardExitStyle = getAlertExitCardStyle(exitState);
  const cardClassName = pulseHighlight
    ? "pma-alert-exit-card pma-alert-updated-pulse"
    : "pma-alert-exit-card";

  return (
    <div
      className="pma-alert-exit-wrapper"
      data-alert-exit-kind={exitState?.kind || undefined}
      data-alert-exit-phase={exitState?.phase || undefined}
      style={{
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr)",
        gridTemplateRows: isCollapsing ? "0fr" : "1fr",
        opacity: isCollapsing ? 0 : 1,
        transform: isCollapsing ? "translateX(28px)" : "none",
        transition:
          "grid-template-rows 300ms cubic-bezier(0.4, 0, 0.2, 1), opacity 260ms ease, transform 280ms cubic-bezier(0.4, 0, 0.2, 1)",
        pointerEvents: isExiting ? "none" : "auto",
        width: "100%",
        minWidth: 0,
        maxWidth: "100%",
        boxSizing: "border-box",
      }}
    >
      <div style={{ minHeight: 0, minWidth: 0, maxWidth: "100%", overflow: isCollapsing ? "hidden" : "visible" }}>
        <div
          style={{
            paddingBottom: gapPx > 0 ? `${gapPx}px` : 0,
            position: "relative",
            width: "100%",
            minWidth: 0,
            maxWidth: "100%",
            boxSizing: "border-box",
          }}
        >
          {typeof children === "function" ? (
            children({
              exitState,
              isExiting,
              isCollapsing,
              pulseHighlight,
              badge,
              cardExitStyle,
              cardClassName,
            })
          ) : (
            <>
              {children}
              {badge}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
