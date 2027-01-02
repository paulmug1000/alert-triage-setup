import React, { useState, useRef, useCallback, useEffect } from "react";
import { createPortal } from "react-dom";
import { buildPushedDateTooltip, resolveJobDisplayDates } from "../utils/pipelineDateShiftHelpers";

/**
 * Step-forward arrow-to-bar (→|) icon indicating a pipeline job date has been
 * pushed forward automatically by pipeline past-date settings.
 */
export function PushedDateIcon({
  size = 11,
  color = "#b45309",
  strokeWidth = 2.1,
  style = {},
}) {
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
      aria-hidden="true"
      style={{ flexShrink: 0, display: "inline-block", verticalAlign: "middle", ...style }}
    >
      <path d="M4 12h11" />
      <path d="m11 7 5 5-5 5" />
      <path d="M20 6v12" />
    </svg>
  );
}

/**
 * Wraps a single displayed date (or full pushed date range) with a subtle
 * dotted underline and compact step-forward arrow-to-bar icon, mounting a
 * floating portal tooltip ONLY while hovered / focused / tapped.
 */
export function PushedDateText({
  isPushed = false,
  tooltip = "",
  children,
  iconSize = 11,
  iconColor = "#b45309",
  style = {},
}) {
  const [open, setOpen] = useState(false);
  const [isPinned, setIsPinned] = useState(false);
  const [coords, setCoords] = useState(null);
  const triggerRef = useRef(null);
  const tooltipRef = useRef(null);
  const lastPointerTypeRef = useRef("mouse");
  const lastTouchAtRef = useRef(0);

  const isTouchLikeInteraction = useCallback(() => {
    if (lastPointerTypeRef.current && lastPointerTypeRef.current !== "mouse") return true;
    if (Date.now() - lastTouchAtRef.current < 700) return true;
    if (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(hover: none), (pointer: coarse)").matches
    ) {
      return true;
    }
    return false;
  }, []);

  const computeCoords = useCallback(() => {
    if (typeof window === "undefined" || !triggerRef.current) return null;
    const rect = triggerRef.current.getBoundingClientRect();
    const maxW = Math.min(280, Math.max(160, window.innerWidth - 24));
    const center = rect.left + rect.width / 2;
    const left = Math.max(12, Math.min(center - maxW / 2, window.innerWidth - maxW - 12));
    const placeBelow = rect.top < 56;
    if (placeBelow) {
      return {
        left,
        top: rect.bottom + 6,
        maxWidth: maxW,
        transform: "none",
      };
    }
    return {
      left,
      bottom: window.innerHeight - rect.top + 6,
      maxWidth: maxW,
      transform: "none",
    };
  }, []);

  const show = useCallback(() => {
    if (!tooltip) return;
    const next = computeCoords();
    if (!next) return;
    setCoords(next);
    setOpen(true);
  }, [computeCoords, tooltip]);

  const closeAll = useCallback(() => {
    setIsPinned(false);
    setOpen(false);
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const handleViewportChange = () => {
      if (!triggerRef.current) {
        closeAll();
        return;
      }
      const rect = triggerRef.current.getBoundingClientRect();
      const outOfView =
        rect.bottom < 0 ||
        rect.top > window.innerHeight ||
        rect.right < 0 ||
        rect.left > window.innerWidth;
      if (outOfView) {
        closeAll();
        return;
      }
      const updated = computeCoords();
      if (updated) setCoords(updated);
    };
    const handlePointerDown = (e) => {
      if (
        (triggerRef.current && triggerRef.current.contains(e.target)) ||
        (tooltipRef.current && tooltipRef.current.contains(e.target))
      ) {
        return;
      }
      closeAll();
    };
    const handleKeyDown = (e) => {
      if (e.key === "Escape") closeAll();
    };
    window.addEventListener("scroll", handleViewportChange, true);
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("scroll", handleViewportChange, true);
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, closeAll, computeCoords]);

  if (!isPushed) {
    return <>{children}</>;
  }

  const handlePointerDownTrigger = (e) => {
    const pType = e.pointerType || "mouse";
    lastPointerTypeRef.current = pType;
    if (pType !== "mouse") {
      lastTouchAtRef.current = Date.now();
    }
  };

  const handleTouchStartTrigger = () => {
    lastPointerTypeRef.current = "touch";
    lastTouchAtRef.current = Date.now();
  };

  const handleMouseEnter = () => {
    if (isTouchLikeInteraction()) return;
    show();
  };

  const handleMouseLeave = () => {
    if (isPinned || isTouchLikeInteraction()) return;
    closeAll();
  };

  const handleFocus = () => {
    if (isTouchLikeInteraction()) return;
    show();
  };

  const handleBlur = () => {
    if (isPinned) return;
    closeAll();
  };

  const handleClick = (e) => {
    if (isTouchLikeInteraction()) {
      e.preventDefault();
      e.stopPropagation();
      if (!tooltip) return;
      if (isPinned) {
        closeAll();
      } else {
        const next = computeCoords();
        if (!next) return;
        setCoords(next);
        setIsPinned(true);
        setOpen(true);
      }
    }
  };

  return (
    <>
      <span
        ref={triggerRef}
        tabIndex={tooltip ? 0 : undefined}
        aria-label={tooltip || undefined}
        onPointerDown={handlePointerDownTrigger}
        onTouchStart={handleTouchStartTrigger}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onClick={handleClick}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "3px",
          verticalAlign: "baseline",
          cursor: "help",
          outline: "none",
          ...style,
        }}
      >
        <span style={{ borderBottom: "1px dotted #94a3b8", paddingBottom: "0.5px" }}>
          {children}
        </span>
        <PushedDateIcon size={iconSize} color={iconColor} />
      </span>
      {open && coords && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={tooltipRef}
              role="tooltip"
              onClick={
                isPinned
                  ? (e) => {
                      e.stopPropagation();
                      closeAll();
                    }
                  : undefined
              }
              style={{
                position: "fixed",
                left: `${coords.left}px`,
                top: coords.top !== undefined ? `${coords.top}px` : "auto",
                bottom: coords.bottom !== undefined ? `${coords.bottom}px` : "auto",
                maxWidth: `${coords.maxWidth}px`,
                background: "#0f172a",
                color: "#f8fafc",
                fontSize: "11.5px",
                fontWeight: 500,
                lineHeight: 1.4,
                padding: "6px 10px",
                borderRadius: "6px",
                boxShadow: "0 4px 12px rgba(15, 23, 42, 0.22)",
                pointerEvents: isPinned ? "auto" : "none",
                whiteSpace: "normal",
                textAlign: "left",
                zIndex: 10060,
              }}
            >
              {tooltip}
            </div>,
            document.body
          )
        : null}
    </>
  );
}

/**
 * Renders a start–end date range with the subtle pushed-date indicator on the
 * entire range when both dates shifted, or only the start date when the end
 * date is unshifted (for example, open-ended retainers).
 */
export function PushedDateRange({
  startText = "",
  endText = "",
  separator = " – ",
  isStartPushed = false,
  isEndPushed = false,
  tooltip = "",
  iconSize = 11,
  iconColor = "#b45309",
}) {
  if (!isStartPushed && !isEndPushed) {
    return (
      <>
        {startText}
        {separator}
        {endText}
      </>
    );
  }
  if (isStartPushed && isEndPushed) {
    return (
      <PushedDateText isPushed tooltip={tooltip} iconSize={iconSize} iconColor={iconColor}>
        {startText}
        {separator}
        {endText}
      </PushedDateText>
    );
  }
  return (
    <>
      <PushedDateText isPushed={isStartPushed} tooltip={tooltip} iconSize={iconSize} iconColor={iconColor}>
        {startText}
      </PushedDateText>
      {separator}
      <PushedDateText isPushed={isEndPushed} tooltip={tooltip} iconSize={iconSize} iconColor={iconColor}>
        {endText}
      </PushedDateText>
    </>
  );
}

/**
 * Convenience wrapper that resolves a job/agreement's pushed start or end date
 * and renders `<PushedDateText>` with the matching tooltip.
 */
export function JobPushedDateText({
  job,
  field = "start",
  formatDate,
  noEnd = false,
  noEndLabel = "No end date",
  iconSize = 11,
  iconColor = "#b45309",
}) {
  if (field === "end" && noEnd) return <>{noEndLabel}</>;
  const eff = resolveJobDisplayDates(job);
  const isPushed = field === "end" ? eff.isEndDatePushed : eff.isStartDatePushed;
  const displayVal = field === "end" ? eff.displayEndDate : eff.displayStartDate;
  const rawVal = field === "end" ? eff.rawEndDate : eff.rawStartDate;
  return (
    <PushedDateText
      isPushed={isPushed}
      iconSize={iconSize}
      iconColor={iconColor}
      tooltip={buildPushedDateTooltip({ kind: "single", rawDateFormatted: formatDate(rawVal) })}
    >
      {formatDate(displayVal)}
    </PushedDateText>
  );
}

/**
 * Convenience wrapper that resolves a job's pushed date range and renders
 * `<PushedDateRange>` with the matching tooltip.
 */
export function JobPushedDateRange({
  job,
  formatDate,
  separator = " – ",
  iconSize = 11,
  iconColor = "#b45309",
}) {
  const eff = resolveJobDisplayDates(job);
  return (
    <PushedDateRange
      startText={formatDate(eff.displayStartDate)}
      endText={formatDate(eff.displayEndDate)}
      separator={separator}
      isStartPushed={eff.isStartDatePushed}
      isEndPushed={eff.isEndDatePushed}
      iconSize={iconSize}
      iconColor={iconColor}
      tooltip={buildPushedDateTooltip({
        kind: "range",
        rawStartFormatted: formatDate(eff.rawStartDate),
        rawEndFormatted: formatDate(eff.rawEndDate),
        isEndPushed: eff.isEndDatePushed,
      })}
    />
  );
}

export default PushedDateText;
