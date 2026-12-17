import { useCallback, useEffect, useLayoutEffect, useState } from "react";

export const PORTAL_TABLE_SHARED_MAX_HEIGHT = "clamp(560px, calc(100vh - 180px), 840px)";
export const PORTAL_TABLE_SSR_FALLBACK_MAX_HEIGHT = PORTAL_TABLE_SHARED_MAX_HEIGHT;

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * Measures the effective desktop vertical scrollbar track width (matching `.pulse-outside-table-scroll.is-scroll-enabled`)
 * so tables can reserve that exact width outside `100%` without shifting column widths or wrapping on toggle.
 */
export function measureOutsideTableScrollbarWidth() {
  if (typeof window === "undefined" || typeof document === "undefined" || !document.body) {
    return 0;
  }
  if (window.innerWidth <= 768) {
    return 0;
  }
  const probe = document.createElement("div");
  probe.className = "pulse-outside-table-scroll is-scroll-enabled";
  probe.style.position = "fixed";
  probe.style.top = "-9999px";
  probe.style.left = "-9999px";
  probe.style.width = "100px";
  probe.style.height = "100px";
  probe.style.overflowY = "scroll";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  document.body.appendChild(probe);
  const scrollbarWidth = Math.max(0, Math.round(probe.offsetWidth - probe.clientWidth));
  document.body.removeChild(probe);
  return scrollbarWidth;
}

/**
 * Shared `maxHeight` for Portal Jobs & Invoices sticky-header scroll containers across
 * all time periods. Uses pure CSS `clamp(560px, calc(100vh - 180px), 840px)` so laptop /
 * DPI-scaled viewports never starve below 560px (~8-11 visible rows) while scaling cleanly
 * on larger desktop monitors and shrinking naturally around short filtered lists.
 */
export function usePortalTableViewportMaxHeight() {
  const [outsideScrollbarWidth, setOutsideScrollbarWidth] = useState(0);

  useIsomorphicLayoutEffect(() => {
    if (typeof window === "undefined") return undefined;
    const syncWidth = () => {
      const nextW = window.innerWidth > 768 ? measureOutsideTableScrollbarWidth() : 0;
      setOutsideScrollbarWidth((prev) => (prev === nextW ? prev : nextW));
    };
    syncWidth();
    window.addEventListener("resize", syncWidth);
    return () => window.removeEventListener("resize", syncWidth);
  }, []);

  const measureAndApplyMaxHeight = useCallback(() => null, []);
  return {
    maxHeightStyle: PORTAL_TABLE_SHARED_MAX_HEIGHT,
    measureAndApplyMaxHeight,
    outsideScrollbarWidth,
  };
}
