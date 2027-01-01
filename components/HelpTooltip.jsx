import React, { useState, useRef, useCallback, useEffect } from "react";
import { createPortal } from "react-dom";
import { getPmaSettingHelp } from "../config/pmaHelpContent";
import { usePmaHelp } from "../contexts/PmaHelpContext";
import { usePortalHelp } from "../contexts/PortalHelpContext";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../hooks/useModalEscape";

/**
 * HelpTooltip
 * Role-aware contextual help popover using a React portal.
 * - Renders plain-English guidance for all permitted users.
 * - Renders an Admin-only collapsible Technical reference section when
 *   `isAdmin` is true and server-fetched diagnostic notes exist.
 */
export default function HelpTooltip({
  helpKey = "",
  scope = "pma", // "pma" | "portal"
  title = "",
  summary = "",
  details = "",
  options = null,
  articleId = "",
  isAdmin = false,
  technicalNotes = null,
  onOpenArticle = null,
  ariaLabel = "",
}) {
  const pmaHelp = usePmaHelp();
  const portalHelp = usePortalHelp();
  const effectiveIsAdmin = Boolean(isAdmin || (scope === "pma" && pmaHelp.isAdmin));

  const registryEntry = /** @type {any} */ (
    scope === "pma" ? getPmaSettingHelp(helpKey, { isAdmin: effectiveIsAdmin }) : null
  );

  const resolvedTitle = title || registryEntry?.title || "";
  const resolvedSummary = summary || registryEntry?.summary || "";
  const resolvedDetails = details || registryEntry?.details || "";
  const resolvedOptions = Array.isArray(options) ? options : registryEntry?.options || null;
  const resolvedArticleId = articleId || registryEntry?.articleId || "";

  let resolvedTechNotes = Array.isArray(technicalNotes) && technicalNotes.length > 0 ? technicalNotes : null;
  if (!resolvedTechNotes && scope === "pma" && effectiveIsAdmin) {
    const noteKey = registryEntry?.legacyNoteKey || helpKey;
    if (noteKey) {
      const fetched = pmaHelp.getAdminTechnicalNotes(noteKey);
      if (Array.isArray(fetched) && fetched.length > 0) {
        resolvedTechNotes = fetched;
      }
    }
  }

  const [isOpen, setIsOpen] = useState(false);
  const [isPinned, setIsPinned] = useState(false);
  const [techExpanded, setTechExpanded] = useState(false);
  const [coords, setCoords] = useState(null);

  const triggerRef = useRef(null);
  const popoverRef = useRef(null);
  const closeTimerRef = useRef(null);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const computeCoords = useCallback(() => {
    if (typeof window === "undefined" || !triggerRef.current) return null;
    const rect = triggerRef.current.getBoundingClientRect();
    const tooltipWidth = Math.min(380, window.innerWidth - 24);
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - tooltipWidth - 12));
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    const placeBelow = spaceBelow >= 240 || spaceBelow >= spaceAbove;

    if (placeBelow) {
      return {
        left,
        width: tooltipWidth,
        top: rect.bottom + 6,
        maxHeight: Math.max(140, Math.min(360, spaceBelow - 18)),
      };
    }

    return {
      left,
      width: tooltipWidth,
      bottom: window.innerHeight - rect.top + 6,
      maxHeight: Math.max(140, Math.min(360, spaceAbove - 18)),
    };
  }, []);

  const openPopover = useCallback(() => {
    clearCloseTimer();
    const nextCoords = computeCoords();
    if (!nextCoords) return;
    setCoords(nextCoords);
    setIsOpen(true);
  }, [clearCloseTimer, computeCoords]);

  const closeAll = useCallback(() => {
    clearCloseTimer();
    setIsPinned(false);
    setIsOpen(false);
    setTechExpanded(false);
    setCoords(null);
  }, [clearCloseTimer]);

  const scheduleClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      setIsOpen(false);
      setIsPinned(false);
      setTechExpanded(false);
      setCoords(null);
    }, 130);
  }, [clearCloseTimer]);

  useEffect(() => {
    return () => clearCloseTimer();
  }, [clearCloseTimer]);

  useModalEscape(Boolean(isOpen), closeAll, {
    priority: MODAL_ESCAPE_PRIORITY.POPOVER,
  });

  useEffect(() => {
    if (!isOpen) return undefined;

    const handlePointerDownOutside = (e) => {
      if (triggerRef.current?.contains(e.target) || popoverRef.current?.contains(e.target)) {
        return;
      }
      closeAll();
    };

    const handleViewportChange = (e) => {
      if (e?.type === "scroll" && popoverRef.current?.contains(e.target)) {
        return;
      }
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

    window.addEventListener("pointerdown", handlePointerDownOutside);
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);

    return () => {
      window.removeEventListener("pointerdown", handlePointerDownOutside);
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [isOpen, closeAll, computeCoords]);

  const hasContent = Boolean(resolvedSummary || resolvedDetails || (effectiveIsAdmin && resolvedTechNotes?.length));
  if (!hasContent) return null;

  const buttonLabel = ariaLabel || (resolvedTitle ? `Help: ${resolvedTitle}` : "Help");

  const handleTogglePin = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (isPinned) {
      closeAll();
    } else {
      setIsPinned(true);
      openPopover();
    }
  };

  const handleOpenGuide = (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeAll();
    if (typeof onOpenArticle === "function") {
      onOpenArticle(resolvedArticleId);
    } else if (scope === "portal") {
      portalHelp.openHelpDrawer({ articleId: resolvedArticleId });
    } else {
      pmaHelp.openHelpDrawer({ articleId: resolvedArticleId });
    }
  };

  return (
    <>
      <span
        ref={triggerRef}
        role="button"
        tabIndex={0}
        aria-label={buttonLabel}
        aria-expanded={isOpen}
        onMouseEnter={openPopover}
        onMouseLeave={() => {
          if (!isPinned) scheduleClose();
        }}
        onFocus={openPopover}
        onBlur={(e) => {
          if (!isPinned && !popoverRef.current?.contains(e.relatedTarget)) {
            scheduleClose();
          }
        }}
        onClick={handleTogglePin}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            handleTogglePin(e);
          }
        }}
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: "16px",
          height: "16px",
          borderRadius: "50%",
          color: isOpen ? "#0047AB" : "#64748B",
          background: isOpen ? "#DBEAFE" : "transparent",
          cursor: "help",
          flexShrink: 0,
          verticalAlign: "middle",
          lineHeight: 1,
          transition: "all 0.15s ease",
          outline: "none",
        }}
      >
        <svg
          width="13.5"
          height="13.5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="10" />
          <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
      </span>

      {isOpen &&
        coords &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            role="tooltip"
            onMouseEnter={clearCloseTimer}
            onMouseLeave={() => {
              if (!isPinned) scheduleClose();
            }}
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "fixed",
              zIndex: 10130,
              left: `${coords.left}px`,
              width: `${coords.width}px`,
              ...(coords.top !== undefined ? { top: `${coords.top}px` } : {}),
              ...(coords.bottom !== undefined ? { bottom: `${coords.bottom}px` } : {}),
              maxHeight: `${coords.maxHeight}px`,
              overflowY: "auto",
              background: "#FFFFFF",
              color: "#0F172A",
              border: "1px solid #CBD5E1",
              borderRadius: "10px",
              padding: "12px 14px",
              boxShadow: "0 14px 32px -8px rgba(15, 23, 42, 0.22), 0 4px 12px -2px rgba(15, 23, 42, 0.12)",
              fontSize: "var(--pma-text-sm, 12.5px)",
              lineHeight: "1.5",
              textAlign: "left",
              fontWeight: 400,
              textTransform: "none",
              letterSpacing: "normal",
              whiteSpace: "normal",
              boxSizing: "border-box",
            }}
          >
            {resolvedTitle && (
              <div
                style={{
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 700,
                  color: "#0F172A",
                  marginBottom: "4px",
                }}
              >
                {resolvedTitle}
              </div>
            )}

            {resolvedSummary && (
              <div style={{ color: "#334155", lineHeight: 1.5 }}>{resolvedSummary}</div>
            )}

            {resolvedDetails && (
              <div style={{ color: "#475569", marginTop: "6px", fontSize: "var(--pma-text-sm, 12px)", lineHeight: 1.5 }}>
                {resolvedDetails}
              </div>
            )}

            {Array.isArray(resolvedOptions) && resolvedOptions.length > 0 && (
              <div
                style={{
                  marginTop: "8px",
                  paddingTop: "8px",
                  borderTop: "1px solid #E2E8F0",
                  display: "flex",
                  flexDirection: "column",
                  gap: "5px",
                }}
              >
                {resolvedOptions.map((opt) => (
                  <div key={opt.label} style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155", lineHeight: 1.45 }}>
                    <strong style={{ color: "#0F172A" }}>{opt.label}:</strong> {opt.description}
                  </div>
                ))}
              </div>
            )}

            {(resolvedArticleId || (effectiveIsAdmin && resolvedTechNotes?.length > 0)) && (
              <div
                style={{
                  marginTop: "9px",
                  paddingTop: "8px",
                  borderTop: "1px solid #E2E8F0",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  flexWrap: "wrap",
                }}
              >
                {resolvedArticleId ? (
                  <button
                    type="button"
                    onClick={handleOpenGuide}
                    style={{
                      background: "none",
                      border: "none",
                      padding: 0,
                      color: "#0047AB",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: "pointer",
                      fontFamily: "inherit",
                    }}
                  >
                    Read full guide →
                  </button>
                ) : (
                  <span />
                )}

                {effectiveIsAdmin && resolvedTechNotes && resolvedTechNotes.length > 0 && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setIsPinned(true);
                      setTechExpanded((v) => !v);
                    }}
                    style={{
                      background: "#F1F5F9",
                      border: "1px solid #CBD5E1",
                      borderRadius: "5px",
                      padding: "2px 7px",
                      fontSize: "var(--pma-text-xs, 11px)",
                      fontWeight: 600,
                      color: "#334155",
                      cursor: "pointer",
                      fontFamily: "inherit",
                    }}
                  >
                    {techExpanded ? "Hide technical reference" : "Technical reference (admin)"}
                  </button>
                )}
              </div>
            )}

            {effectiveIsAdmin && techExpanded && resolvedTechNotes && resolvedTechNotes.length > 0 && (
              <div
                style={{
                  marginTop: "8px",
                  background: "#0F172A",
                  color: "#F8FAFC",
                  border: "1px solid #334155",
                  borderRadius: "7px",
                  padding: "8px 10px",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  lineHeight: 1.45,
                }}
              >
                {resolvedTechNotes.map((item, idx) => (
                  <div
                    key={`${item.source}-${idx}`}
                    style={
                      idx > 0
                        ? { borderTop: "1px solid #1E293B", paddingTop: "7px", marginTop: "7px" }
                        : undefined
                    }
                  >
                    <div style={{ marginBottom: "3px" }}>
                      <span
                        style={{
                          display: "inline-block",
                          fontFamily: "monospace",
                          fontSize: "var(--pma-text-2xs, 10px)",
                          fontWeight: 600,
                          color: "#93C5FD",
                          background: "#1E293B",
                          border: "1px solid #334155",
                          borderRadius: "4px",
                          padding: "1px 5px",
                        }}
                      >
                        {item.source}
                      </span>
                    </div>
                    <div style={{ color: "#F1F5F9", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                      {item.text}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>,
          document.body
        )}
    </>
  );
}
