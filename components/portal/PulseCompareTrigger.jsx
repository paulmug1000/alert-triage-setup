import React, { useState, useRef, useEffect } from "react";
import { usePulseCompareOptional } from "../../contexts/PulseCompareContext";

/**
 * Balance scales icon representing figure comparison across all Pulse Portal surfaces.
 */
export function CompareScalesIcon({ size = 20, strokeWidth = 2, color = "currentColor" }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ display: "block", flexShrink: 0 }}
    >
      <path d="M12 3v18" />
      <path d="M7 21h10" />
      <path d="M4 7h16" />
      <path d="M4 7l-2.5 6a2.5 2.5 0 0 0 5 0L4 7z" />
      <path d="M20 7l-2.5 6a2.5 2.5 0 0 0 5 0L20 7z" />
    </svg>
  );
}

/**
 * Zero-layout-shift numbered overlay badge rendered inside a selected table figure.
 */
export function CompareSelectionBadge({ order = 0, isMajor = false }) {
  if (!order || order <= 0) return null;
  return (
    <span
      aria-hidden="true"
      style={{
        position: "absolute",
        top: "1px",
        left: "2px",
        minWidth: "14px",
        height: "14px",
        padding: "0 3px",
        borderRadius: "999px",
        fontSize: "9px",
        fontWeight: 800,
        lineHeight: "14px",
        textAlign: "center",
        background: isMajor ? "#ffffff" : "#0047AB",
        color: isMajor ? "#0047AB" : "#ffffff",
        boxShadow: "0 1px 2px rgba(15, 23, 42, 0.25)",
        pointerEvents: "none",
        zIndex: 1,
      }}
    >
      {order}
    </span>
  );
}

/**
 * Returns non-layout-shifting inline styles for a figure element when compare mode or selection is active.
 */
export function getCompareCellOverlayStyle({
  isSelected = false,
  isMajor = false,
  isCompareMode = false,
  isSelectable = false,
}) {
  if (!isSelected && !(isCompareMode && isSelectable)) return {};
  const style = { position: "relative" };
  if (isSelected) {
    style.boxShadow = isMajor ? "inset 0 0 0 2px #ffffff" : "inset 0 0 0 2px #0047AB";
    if (!isMajor) {
      style.background = "rgba(0, 71, 171, 0.08)";
    }
  } else if (isCompareMode && isSelectable) {
    style.cursor = "crosshair";
  }
  return style;
}

/**
 * Reusable trigger button for Compare Mode ("toolbar") and DeepDivePopover quick-compare ("popover").
 */
export default function PulseCompareTrigger({
  variant = "toolbar",
  snapshot = null,
  onClosePopover = null,
  style = {},
}) {
  const compare = usePulseCompareOptional();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef(null);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const handleOutside = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setMenuOpen(false);
      }
    };
    const handleKey = (e) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleKey);
    };
  }, [menuOpen]);

  if (!compare) return null;

  if (variant === "toolbar") {
    const count = compare.selectedFigures.length;
    const active = compare.isCompareMode;
    const tooltip = active
      ? "Exit compare mode"
      : "Compare figures (or Shift+click any figure)";

    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          compare.toggleCompareMode();
        }}
        title={tooltip}
        aria-label={tooltip}
        aria-pressed={active}
        style={{
          background: active ? "#0047AB" : "transparent",
          border: "none",
          cursor: "pointer",
          padding: "6px",
          width: "34px",
          height: "34px",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: active ? "#ffffff" : "#0047AB",
          borderRadius: "50%",
          position: "relative",
          boxShadow: active ? "0 0 0 3px rgba(0, 71, 171, 0.18)" : "none",
          transition: "all 0.15s ease",
          ...style,
        }}
      >
        <CompareScalesIcon size={20} strokeWidth={2.1} color="currentColor" />
        {count > 0 && (
          <span
            style={{
              position: "absolute",
              top: "-2px",
              right: "-2px",
              minWidth: "16px",
              height: "16px",
              padding: "0 3px",
              borderRadius: "999px",
              fontSize: "9.5px",
              fontWeight: 700,
              lineHeight: 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              background: "#0047AB",
              color: "#ffffff",
              border: "1.5px solid #ffffff",
              pointerEvents: "none",
            }}
          >
            {count}
          </span>
        )}
      </button>
    );
  }

  // "popover" variant inside DeepDivePopover header
  if (!snapshot) return null;
  const presets = compare.buildPresetsForSnapshot(snapshot);
  const isPinned = compare.getSelectionOrder(snapshot.id) > 0;

  return (
    <div ref={menuRef} style={{ position: "relative", flexShrink: 0, ...style }}>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setMenuOpen((prev) => !prev);
        }}
        title="Compare this figure with another period, budget, or scenario"
        aria-expanded={menuOpen}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "4px",
          padding: "3px 7px",
          borderRadius: "6px",
          border: isPinned || menuOpen ? "1px solid #93c5fd" : "1px solid #e2e8f0",
          background: isPinned || menuOpen ? "#eff6ff" : "#ffffff",
          color: isPinned || menuOpen ? "#0047AB" : "#475569",
          fontSize: "11.5px",
          fontWeight: 600,
          cursor: "pointer",
          lineHeight: 1.1,
          fontFamily: "inherit",
        }}
      >
        <CompareScalesIcon size={13} strokeWidth={2.1} color="currentColor" />
        <span>Compare</span>
      </button>

      {menuOpen && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: "absolute",
            top: "calc(100% + 6px)",
            right: 0,
            minWidth: "240px",
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            boxShadow: "0 10px 25px rgba(15, 23, 42, 0.16)",
            padding: "4px",
            zIndex: 10010,
            display: "flex",
            flexDirection: "column",
            gap: "2px",
          }}
        >
          <div
            style={{
              padding: "5px 9px 4px",
              fontSize: "10.5px",
              fontWeight: 700,
              color: "#64748b",
              borderBottom: "1px solid #f1f5f9",
            }}
          >
            Compare with
          </div>

          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => {
                setMenuOpen(false);
                compare.triggerQuickPreset(snapshot, preset);
                onClosePopover?.();
              }}
              style={{
                width: "100%",
                textAlign: "left",
                padding: "7px 9px",
                border: "none",
                borderRadius: "6px",
                background: "transparent",
                color: "#0f172a",
                fontSize: "12px",
                fontWeight: 500,
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                fontFamily: "inherit",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = "#eff6ff";
                e.currentTarget.style.color = "#0047AB";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "transparent";
                e.currentTarget.style.color = "#0f172a";
              }}
            >
              <span>{preset.label}</span>
              {preset.targetSnapshot?.displayValue && (
                <span style={{ fontSize: "11px", color: "#64748b", fontVariantNumeric: "tabular-nums" }}>
                  {preset.targetSnapshot.displayValue}
                </span>
              )}
            </button>
          ))}

          {presets.length > 0 && (
            <div style={{ height: "1px", background: "#f1f5f9", margin: "2px 4px" }} />
          )}

          <button
            type="button"
            onClick={() => {
              setMenuOpen(false);
              compare.pinAndStartPicking(snapshot);
              onClosePopover?.();
            }}
            style={{
              width: "100%",
              textAlign: "left",
              padding: "7px 9px",
              border: "none",
              borderRadius: "6px",
              background: "transparent",
              color: "#0047AB",
              fontSize: "12px",
              fontWeight: 600,
              cursor: "pointer",
              fontFamily: "inherit",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = "#eff6ff";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = "transparent";
            }}
          >
            Pin and pick other figures
          </button>
        </div>
      )}
    </div>
  );
}
