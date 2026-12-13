import { useCallback } from "react";

export const PORTAL_TABLE_SHARED_MAX_HEIGHT = "clamp(560px, calc(100vh - 180px), 840px)";
export const PORTAL_TABLE_SSR_FALLBACK_MAX_HEIGHT = PORTAL_TABLE_SHARED_MAX_HEIGHT;

/**
 * Shared `maxHeight` for Portal Jobs & Invoices sticky-header scroll containers across
 * all time periods. Uses pure CSS `clamp(560px, calc(100vh - 180px), 840px)` so laptop /
 * DPI-scaled viewports never starve below 560px (~8-11 visible rows) while scaling cleanly
 * on larger desktop monitors and shrinking naturally around short filtered lists.
 */
export function usePortalTableViewportMaxHeight() {
  const measureAndApplyMaxHeight = useCallback(() => null, []);
  return {
    maxHeightStyle: PORTAL_TABLE_SHARED_MAX_HEIGHT,
    measureAndApplyMaxHeight,
  };
}
