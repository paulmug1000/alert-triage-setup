import { useEffect, useState } from "react";

/**
 * Track `window.visualViewport` dimensions on narrow screens and short mobile
 * landscape viewports so mobile modals resize cleanly above the on-screen
 * keyboard and switch out of cramped desktop split layouts.
 *
 * Returns `null` on desktop, during SSR, or when disabled.
 *
 * @param {boolean} [enabled=true]
 * @param {number} [breakpointPx=768]
 * @returns {{ height: number, width: number, offsetTop: number, isLandscape: boolean } | null}
 */
export function useMobileVisualViewport(enabled = true, breakpointPx = 768) {
  const [viewport, setViewport] = useState(null);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setViewport(null);
      return undefined;
    }

    const vv = window.visualViewport;
    const syncViewport = () => {
      const isNarrowWidth = window.innerWidth <= breakpointPx;
      const isShortLandscape =
        breakpointPx >= 768 &&
        window.innerHeight <= 540 &&
        window.innerWidth <= 1024 &&
        window.innerWidth > window.innerHeight;
      if (!isNarrowWidth && !isShortLandscape) {
        setViewport(null);
        return;
      }
      const nextHeight = Math.round(vv ? vv.height : window.innerHeight);
      const nextWidth = Math.round(vv ? vv.width : window.innerWidth);
      const nextOffsetTop = Math.round(vv ? vv.offsetTop : 0);
      const nextIsLandscape = nextWidth > nextHeight && nextHeight <= 540;
      setViewport((prev) => {
        if (
          prev &&
          prev.height === nextHeight &&
          prev.width === nextWidth &&
          prev.offsetTop === nextOffsetTop &&
          prev.isLandscape === nextIsLandscape
        ) {
          return prev;
        }
        return {
          height: nextHeight,
          width: nextWidth,
          offsetTop: nextOffsetTop,
          isLandscape: nextIsLandscape,
        };
      });
    };

    syncViewport();
    window.addEventListener("resize", syncViewport);
    if (vv) {
      vv.addEventListener("resize", syncViewport);
      vv.addEventListener("scroll", syncViewport);
    }

    return () => {
      window.removeEventListener("resize", syncViewport);
      if (vv) {
        vv.removeEventListener("resize", syncViewport);
        vv.removeEventListener("scroll", syncViewport);
      }
    };
  }, [enabled, breakpointPx]);

  return viewport;
}

/**
 * On mobile viewports, keep the focused form control comfortably inside the
 * modal's scrollable container after the soft keyboard finishes animating.
 *
 * @param {HTMLElement | null} targetEl
 * @param {HTMLElement | null} scrollContainerEl
 * @param {number} [breakpointPx=768]
 * @param {number} [paddingPx=24]
 */
export function scrollFieldIntoViewOnMobile(
  targetEl,
  scrollContainerEl,
  breakpointPx = 768,
  paddingPx = 24
) {
  if (typeof window === "undefined") return;
  const isMobileView =
    window.innerWidth <= breakpointPx ||
    (breakpointPx >= 768 && window.innerHeight <= 540 && window.innerWidth <= 1024);
  if (!isMobileView) return;
  if (!targetEl || !scrollContainerEl) return;
  const tag = String(targetEl.tagName || "").toUpperCase();
  if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") return;

  const ensureVisible = () => {
    if (!targetEl.isConnected || !scrollContainerEl.isConnected) return;
    const containerRect = scrollContainerEl.getBoundingClientRect();
    const targetRect = targetEl.getBoundingClientRect();

    if (targetRect.top < containerRect.top + paddingPx) {
      const delta = targetRect.top - (containerRect.top + paddingPx);
      scrollContainerEl.scrollBy({ top: delta, behavior: "smooth" });
    } else if (targetRect.bottom > containerRect.bottom - paddingPx) {
      const delta = targetRect.bottom - (containerRect.bottom - paddingPx);
      scrollContainerEl.scrollBy({ top: delta, behavior: "smooth" });
    }
  };

  window.setTimeout(ensureVisible, 120);
  window.setTimeout(ensureVisible, 340);
}
