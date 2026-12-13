import { useState, useEffect, useLayoutEffect, useCallback } from "react";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

const DEFAULT_BOTTOM_OFFSET_PX = 26; // 24px PortalShell main bottom padding + 1px card border + 1px buffer
const DEFAULT_MIN_HEIGHT_PX = 300;
export const PORTAL_TABLE_SSR_FALLBACK_MAX_HEIGHT = "calc(100vh - 440px)";

/**
 * Dynamically sizes a Portal table scroll container's `maxHeight` so its bottom edge
 * sits ~24px above the bottom of the browser viewport (zero outer page scrollbar when
 * full, while shrinking cleanly around shorter lists via `max-height`).
 */
export function usePortalTableViewportMaxHeight(
  scrollContainerRef,
  layoutKey = "",
  {
    bottomOffsetPx = DEFAULT_BOTTOM_OFFSET_PX,
    minHeightPx = DEFAULT_MIN_HEIGHT_PX,
  } = {}
) {
  const [measuredMaxHeightPx, setMeasuredMaxHeightPx] = useState(null);

  const measureAndApplyMaxHeight = useCallback(() => {
    if (typeof window === "undefined") return null;
    const el = scrollContainerRef?.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const topInDoc = rect.top + (window.scrollY || window.pageYOffset || 0);
    const viewportH = window.innerHeight || document.documentElement?.clientHeight || 800;
    const computed = Math.max(minHeightPx, Math.floor(viewportH - topInDoc - bottomOffsetPx));
    el.style.maxHeight = `${computed}px`;
    setMeasuredMaxHeightPx((prev) =>
      prev === null || Math.abs(prev - computed) >= 1 ? computed : prev
    );
    return computed;
  }, [scrollContainerRef, bottomOffsetPx, minHeightPx]);

  useIsomorphicLayoutEffect(() => {
    measureAndApplyMaxHeight();
  }, [measureAndApplyMaxHeight, layoutKey]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onResize = () => {
      measureAndApplyMaxHeight();
    };
    window.addEventListener("resize", onResize);
    const vv = window.visualViewport;
    if (vv) vv.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      if (vv) vv.removeEventListener("resize", onResize);
    };
  }, [measureAndApplyMaxHeight]);

  return {
    maxHeightStyle:
      measuredMaxHeightPx !== null
        ? `${measuredMaxHeightPx}px`
        : PORTAL_TABLE_SSR_FALLBACK_MAX_HEIGHT,
    measureAndApplyMaxHeight,
  };
}
