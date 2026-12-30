import { useEffect, useLayoutEffect, useState } from "react";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export const SAFE_AREA_MODAL_PADDING =
  "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))";

/**
 * Compute modal overlay padding that clears iOS/Android safe-area insets
 * (notch, Dynamic Island, home indicator, landscape edges). Avoids double
 * bottom padding when the soft keyboard is open.
 *
 * @param {{ height: number, width: number, offsetTop: number, isLandscape: boolean, isKeyboardOpen?: boolean } | null | undefined} mobileViewport
 * @param {number | string} [mobilePad=8]
 * @param {number | string} [desktopPad=16]
 * @returns {string}
 */
export function getSafeAreaOverlayPadding(mobileViewport, mobilePad = 8, desktopPad = 16) {
  const pad = mobileViewport ? mobilePad : desktopPad;
  const padCss = typeof pad === "number" ? `${pad}px` : String(pad);
  const bottomCss = mobileViewport?.isKeyboardOpen
    ? padCss
    : `calc(${padCss} + env(safe-area-inset-bottom, 0px))`;
  return `calc(${padCss} + env(safe-area-inset-top, 0px)) calc(${padCss} + env(safe-area-inset-right, 0px)) ${bottomCss} calc(${padCss} + env(safe-area-inset-left, 0px))`;
}

/**
 * Track `window.visualViewport` dimensions on narrow screens and short mobile
 * landscape viewports so mobile modals resize cleanly above the on-screen
 * keyboard and switch out of cramped desktop split layouts.
 *
 * Returns `null` on desktop, during SSR, or when disabled.
 *
 * @param {boolean} [enabled=true]
 * @param {number} [breakpointPx=768]
 * @returns {{ height: number, width: number, offsetTop: number, isLandscape: boolean, isKeyboardOpen: boolean } | null}
 */
export function useMobileVisualViewport(enabled = true, breakpointPx = 768) {
  const [viewport, setViewport] = useState(null);

  useIsomorphicLayoutEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setViewport(null);
      return undefined;
    }

    const vv = window.visualViewport;
    let orientationTimer = null;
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
      const vvScale = vv && typeof vv.scale === "number" && vv.scale > 0 ? vv.scale : 1;
      const isUnzoomed = Math.abs(vvScale - 1) < 0.05;
      const clampedOffsetTop = Math.max(0, Math.round(vv ? vv.offsetTop : 0));
      const nextIsKeyboardOpen = Boolean(vv && isUnzoomed && window.innerHeight - vv.height > 120);
      const nextHeight = Math.round(vv && isUnzoomed ? vv.height : window.innerHeight);
      const nextWidth = Math.round(vv && isUnzoomed ? vv.width : window.innerWidth);
      const nextOffsetTop = nextIsKeyboardOpen ? clampedOffsetTop : 0;
      const nextIsLandscape = nextWidth > nextHeight && nextHeight <= 540;
      setViewport((prev) => {
        if (
          prev &&
          prev.height === nextHeight &&
          prev.width === nextWidth &&
          prev.offsetTop === nextOffsetTop &&
          prev.isLandscape === nextIsLandscape &&
          prev.isKeyboardOpen === nextIsKeyboardOpen
        ) {
          return prev;
        }
        return {
          height: nextHeight,
          width: nextWidth,
          offsetTop: nextOffsetTop,
          isLandscape: nextIsLandscape,
          isKeyboardOpen: nextIsKeyboardOpen,
        };
      });
    };

    const handleOrientationChange = () => {
      syncViewport();
      if (orientationTimer !== null) {
        window.clearTimeout(orientationTimer);
      }
      orientationTimer = window.setTimeout(syncViewport, 150);
    };

    syncViewport();
    window.addEventListener("resize", syncViewport);
    window.addEventListener("orientationchange", handleOrientationChange);
    if (vv) {
      vv.addEventListener("resize", syncViewport);
      vv.addEventListener("scroll", syncViewport);
    }

    return () => {
      if (orientationTimer !== null) {
        window.clearTimeout(orientationTimer);
      }
      window.removeEventListener("resize", syncViewport);
      window.removeEventListener("orientationchange", handleOrientationChange);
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
