import React, { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import { usePulseCompareOptional } from "../../contexts/PulseCompareContext";

/**
 * Reusable mobile portrait bottom drawer rendered via portal.
 */
export function PortalMobileDrawer({
  isOpen,
  onClose,
  title,
  footer = null,
  children,
}) {
  useModalEscape(Boolean(isOpen), onClose, {
    priority: MODAL_ESCAPE_PRIORITY.POPOVER,
  });

  if (!isOpen || typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 10040,
        display: "flex",
        flexDirection: "column",
        justifyContent: "flex-end",
        paddingTop: "max(24px, calc(env(safe-area-inset-top, 0px) + 12px))",
        boxSizing: "border-box",
      }}
    >
      <div
        aria-hidden="true"
        onClick={onClose}
        style={{
          position: "absolute",
          inset: 0,
          background: "rgba(15, 23, 42, 0.45)",
        }}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        style={{
          position: "relative",
          zIndex: 1,
          background: "#ffffff",
          borderRadius: "16px 16px 0 0",
          maxHeight: "min(82vh, 100%)",
          width: "100%",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 -12px 32px rgba(15, 23, 42, 0.18)",
          paddingBottom: "env(safe-area-inset-bottom, 0px)",
          fontFamily: "var(--font-pulse-sans)",
        }}
      >
        <div
          aria-hidden="true"
          style={{
            display: "flex",
            justifyContent: "center",
            padding: "8px 0 4px",
            flexShrink: 0,
          }}
        >
          <span
            style={{
              width: "36px",
              height: "4px",
              borderRadius: "999px",
              background: "#cbd5e1",
            }}
          />
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            padding: "4px 16px 10px",
            borderBottom: "1px solid #e2e8f0",
            flexShrink: 0,
          }}
        >
          <h3
            style={{
              margin: 0,
              fontSize: "var(--pma-text-lg, 15.5px)",
              fontWeight: 700,
              color: "#0f172a",
            }}
          >
            {title}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close panel"
            style={{
              width: "30px",
              height: "30px",
              borderRadius: "999px",
              border: "1px solid #e2e8f0",
              background: "#f8fafc",
              color: "#475569",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
              padding: 0,
              flexShrink: 0,
            }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div
          style={{
            overflowY: "auto",
            WebkitOverflowScrolling: "touch",
            padding: "12px 16px 16px",
            display: "flex",
            flexDirection: "column",
            gap: "14px",
            flex: "1 1 auto",
          }}
        >
          {children}
        </div>

        {footer && (
          <div
            style={{
              padding: "10px 16px 12px",
              borderTop: "1px solid #e2e8f0",
              background: "#f8fafc",
              flexShrink: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "10px",
            }}
          >
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}

/**
 * Compact mobile-only overflow menu for header utilities (Compare figures, Download CSV, etc.).
 */
export function PortalHeaderMobileOverflow({
  onDownloadCsv = null,
  csvDisabled = false,
  showCompare = false,
  extraItems = [],
}) {
  const compare = usePulseCompareOptional();
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);

  useModalEscape(Boolean(open), () => setOpen(false), {
    priority: MODAL_ESCAPE_PRIORITY.POPOVER,
  });

  useEffect(() => {
    if (!open) return undefined;
    const handleOutside = (e) => {
      if (triggerRef.current && triggerRef.current.contains(e.target)) return;
      if (menuRef.current && menuRef.current.contains(e.target)) return;
      setOpen(false);
    };
    const handleScrollOrResize = () => setOpen(false);
    document.addEventListener("mousedown", handleOutside);
    window.addEventListener("scroll", handleScrollOrResize, true);
    window.addEventListener("resize", handleScrollOrResize);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      window.removeEventListener("scroll", handleScrollOrResize, true);
      window.removeEventListener("resize", handleScrollOrResize);
    };
  }, [open]);

  const compareAvailable = Boolean(showCompare && compare);
  const csvAvailable = typeof onDownloadCsv === "function";
  const extras = Array.isArray(extraItems) ? extraItems.filter(Boolean) : [];
  if (!compareAvailable && !csvAvailable && extras.length === 0) {
    return null;
  }

  const compareActive = Boolean(compare?.isComparisonActive ?? compare?.isCompareMode);
  const compareCount = Array.isArray(compare?.selectedFigures) ? compare.selectedFigures.length : 0;

  const handleToggle = (e) => {
    e.stopPropagation();
    if (open) {
      setOpen(false);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect && typeof window !== "undefined") {
      setMenuPos({
        top: Math.min(window.innerHeight - 160, rect.bottom + 6),
        right: Math.max(12, window.innerWidth - rect.right),
      });
    }
    setOpen(true);
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="portal-mobile-only-overflow"
        onClick={handleToggle}
        aria-label="More actions"
        aria-expanded={open}
        title="More actions"
        style={{
          width: "32px",
          height: "32px",
          borderRadius: "999px",
          border: compareActive ? "1px solid #0047AB" : "1px solid transparent",
          background: compareActive ? "#eff6ff" : "transparent",
          color: "#0047AB",
          alignItems: "center",
          justifyContent: "center",
          cursor: "pointer",
          padding: 0,
          position: "relative",
          flexShrink: 0,
        }}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="2" />
          <circle cx="12" cy="12" r="2" />
          <circle cx="19" cy="12" r="2" />
        </svg>
        {compareCount > 0 && (
          <span
            aria-hidden="true"
            style={{
              position: "absolute",
              top: "1px",
              right: "1px",
              width: "8px",
              height: "8px",
              borderRadius: "999px",
              background: "#0047AB",
            }}
          />
        )}
      </button>

      {open && menuPos && typeof document !== "undefined" && createPortal(
        <div
          ref={menuRef}
          role="menu"
          style={{
            position: "fixed",
            top: `${menuPos.top}px`,
            right: `${menuPos.right}px`,
            minWidth: "190px",
            background: "#ffffff",
            border: "1px solid #e2e8f0",
            borderRadius: "10px",
            boxShadow: "0 12px 28px rgba(15, 23, 42, 0.16)",
            padding: "6px",
            zIndex: 10045,
            display: "flex",
            flexDirection: "column",
            gap: "2px",
            fontFamily: "var(--font-pulse-sans)",
          }}
        >
          {compareAvailable && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                if (typeof compare.handleToolbarCompareClick === "function") {
                  compare.handleToolbarCompareClick();
                } else {
                  compare.toggleCompareMode();
                }
              }}
              style={menuItemStyle(compareActive)}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 3v18" />
                  <path d="M7 21h10" />
                  <path d="M4 7h16" />
                  <path d="M4 7l-2.5 6a2.5 2.5 0 0 0 5 0L4 7z" />
                  <path d="M20 7l-2.5 6a2.5 2.5 0 0 0 5 0L20 7z" />
                </svg>
                <span>{compareActive ? "Exit figure comparison" : "Compare figures"}</span>
              </span>
              {compareCount > 0 && (
                <span
                  style={{
                    fontSize: "var(--pma-text-2xs, 10.5px)",
                    fontWeight: 700,
                    padding: "1px 6px",
                    borderRadius: "999px",
                    background: "#0047AB",
                    color: "#ffffff",
                  }}
                >
                  {compareCount}
                </span>
              )}
            </button>
          )}

          {csvAvailable && (
            <button
              type="button"
              role="menuitem"
              disabled={csvDisabled}
              onClick={() => {
                if (csvDisabled) return;
                setOpen(false);
                onDownloadCsv();
              }}
              style={menuItemStyle(false, csvDisabled)}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
                <span>Download CSV</span>
              </span>
            </button>
          )}

          {extras.map((item) => (
            <button
              key={item.key || item.label}
              type="button"
              role="menuitem"
              disabled={Boolean(item.disabled)}
              onClick={() => {
                if (item.disabled) return;
                setOpen(false);
                item.onClick?.();
              }}
              style={menuItemStyle(false, Boolean(item.disabled))}
            >
              <span>{item.label}</span>
              {item.badge !== undefined && item.badge !== null && item.badge !== 0 && (
                <span
                  style={{
                    fontSize: "var(--pma-text-2xs, 10.5px)",
                    fontWeight: 700,
                    padding: "1px 6px",
                    borderRadius: "999px",
                    background: "#eff6ff",
                    color: "#0047AB",
                  }}
                >
                  {item.badge}
                </span>
              )}
            </button>
          ))}
        </div>,
        document.body
      )}

      <style jsx global>{`
        .portal-mobile-only-overflow {
          display: none !important;
        }
        @media (max-width: 768px) {
          .portal-desktop-header-utility {
            display: none !important;
          }
          .portal-mobile-only-overflow {
            display: inline-flex !important;
          }
        }
      `}</style>
    </>
  );
}

const menuItemStyle = (active = false, disabled = false) => ({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "10px",
  width: "100%",
  padding: "9px 10px",
  borderRadius: "7px",
  border: "none",
  background: active ? "#eff6ff" : "transparent",
  color: disabled ? "#94a3b8" : active ? "#0047AB" : "#0f172a",
  fontSize: "var(--pma-text-base, 13px)",
  fontWeight: active ? 700 : 600,
  textAlign: "left",
  cursor: disabled ? "default" : "pointer",
  fontFamily: "inherit",
});
