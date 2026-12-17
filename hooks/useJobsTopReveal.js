import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  computeJobsTopRevealAnchorIndex,
  computeNextTopRevealStartIndex,
  formatJobsRevealMonthLabel,
} from "../utils/portalInvoicesHelpers";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * Subscribes to `(min-width: ${minWidthPx}px)` so desktop-only UX (scroll-up-at-top reveal)
 * cleanly separates from mobile-only UX (`Active & upcoming` / `All time`).
 */
export function useIsDesktopViewport(minWidthPx = 769) {
  const [isDesktop, setIsDesktop] = useState(true);

  useIsomorphicLayoutEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return undefined;
    }
    const mql = window.matchMedia(`(min-width: ${minWidthPx}px)`);
    setIsDesktop(mql.matches);
    const onChange = (e) => {
      setIsDesktop(Boolean(e.matches));
    };
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, [minWidthPx]);

  return isDesktop;
}

/**
 * Manages single-page ascending Jobs lists on desktop: opens anchored at the current month
 * with earlier months hidden above, and seamlessly prepends previous months when scrolling
 * upward at the top of the window with synchronous scroll-anchor compensation.
 */
export function useJobsTopReveal({
  jobs = [],
  getRowKey,
  todayYmd,
  enabled = true,
  isPaused = false,
  resetKey = "",
  minRevealRows = 8,
  fallbackRecentCount = 15,
} = {}) {
  const anchorIdx = useMemo(
    () => (enabled ? computeJobsTopRevealAnchorIndex(jobs, { todayYmd, fallbackRecentCount }) : 0),
    [enabled, jobs, todayYmd, fallbackRecentCount]
  );

  const [revealState, setRevealState] = useState({ key: "", startIdx: 0, initialized: false });

  const visibleStartIdx = useMemo(() => {
    if (!enabled || !Array.isArray(jobs) || jobs.length === 0) return 0;
    if (revealState.key !== resetKey || !revealState.initialized) {
      return anchorIdx;
    }
    return Math.max(0, Math.min(revealState.startIdx, Math.max(0, jobs.length - 1)));
  }, [enabled, jobs, revealState, resetKey, anchorIdx]);

  const tbodyRef = useRef(null);
  const pendingAnchorRef = useRef(null);
  const lastNonTopScrollTsRef = useRef(0);
  const lastRevealTsRef = useRef(0);
  const lastWheelUpTsRef = useRef(0);
  const upwardAccumRef = useRef(0);

  const latestRef = useRef({});
  latestRef.current = {
    enabled,
    isPaused,
    jobs,
    visibleStartIdx,
    anchorIdx,
    resetKey,
    minRevealRows,
    getRowKey,
  };

  const findAnchorRowEl = useCallback((keyStr) => {
    const tbody = tbodyRef.current;
    if (!tbody || !keyStr) return null;
    const rows = tbody.children;
    for (let i = 0; i < rows.length; i++) {
      const el = rows[i];
      if (el && el.getAttribute && el.getAttribute("data-top-reveal-key") === keyStr) {
        return el;
      }
    }
    return null;
  }, []);

  const revealEarlier = useCallback(
    ({ nudgePx = 0 } = {}) => {
      const cur = latestRef.current;
      if (!cur.enabled || !Array.isArray(cur.jobs) || cur.visibleStartIdx <= 0) return;

      const nextIdx = computeNextTopRevealStartIndex(cur.jobs, cur.visibleStartIdx, {
        minRows: cur.minRevealRows,
      });
      if (nextIdx >= cur.visibleStartIdx) return;

      const firstJob = cur.jobs[cur.visibleStartIdx];
      const anchorKey =
        firstJob && typeof cur.getRowKey === "function"
          ? String(cur.getRowKey(firstJob, cur.visibleStartIdx))
          : "";
      const anchorEl = anchorKey ? findAnchorRowEl(anchorKey) : null;
      if (anchorEl) {
        pendingAnchorRef.current = {
          key: anchorKey,
          prevTop: anchorEl.getBoundingClientRect().top,
          nudgePx: Number(nudgePx) || 0,
        };
      } else {
        pendingAnchorRef.current = null;
      }

      setRevealState({
        key: cur.resetKey,
        startIdx: nextIdx,
        initialized: true,
      });
    },
    [findAnchorRowEl]
  );

  const revealAll = useCallback(() => {
    const cur = latestRef.current;
    pendingAnchorRef.current = null;
    setRevealState({
      key: cur.resetKey,
      startIdx: 0,
      initialized: true,
    });
  }, []);

  const resetToCurrentMonth = useCallback(() => {
    const cur = latestRef.current;
    pendingAnchorRef.current = null;
    setRevealState({
      key: cur.resetKey,
      startIdx: cur.anchorIdx,
      initialized: true,
    });
    if (typeof window !== "undefined") {
      window.scrollTo(0, 0);
    }
  }, []);

  useIsomorphicLayoutEffect(() => {
    const pending = pendingAnchorRef.current;
    if (!pending || typeof window === "undefined") return;
    pendingAnchorRef.current = null;

    const anchorEl = findAnchorRowEl(pending.key);
    if (!anchorEl) return;

    const addedHeight = anchorEl.getBoundingClientRect().top - pending.prevTop;
    if (addedHeight > 0) {
      const nudge = pending.nudgePx > 0 ? Math.min(addedHeight, pending.nudgePx) : 0;
      const curScrollY = window.scrollY || document.documentElement.scrollTop || 0;
      window.scrollTo(0, Math.max(0, Math.round(curScrollY + addedHeight - nudge)));
    }
  }, [visibleStartIdx, enabled, findAnchorRowEl]);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return undefined;
    const onScroll = () => {
      const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
      if (scrollY > 4) {
        lastNonTopScrollTsRef.current = performance.now();
      }
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [enabled]);

  useEffect(() => {
    if (!enabled || visibleStartIdx <= 0 || typeof window === "undefined") return undefined;

    const onWheel = (e) => {
      const cur = latestRef.current;
      if (cur.isPaused || !cur.enabled || cur.visibleStartIdx <= 0) return;
      if (e.ctrlKey || e.deltaY >= -1) return;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      if (typeof document !== "undefined" && document.body?.style?.overflow === "hidden") return;

      let node = e.target;
      while (node && node !== document.body && node !== document.documentElement) {
        if (node.nodeType === 1) {
          const role = node.getAttribute?.("role");
          const ariaModal = node.getAttribute?.("aria-modal");
          if (role === "dialog" || ariaModal === "true") return;
          const ov = window.getComputedStyle(node).overflowY;
          if (
            (ov === "auto" || ov === "scroll" || ov === "overlay") &&
            node.scrollHeight > node.clientHeight + 2 &&
            node.scrollTop > 0
          ) {
            return;
          }
        }
        node = node.parentNode;
      }

      const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
      if (scrollY > 2) {
        upwardAccumRef.current = 0;
        return;
      }

      const now = performance.now();
      if (now - lastNonTopScrollTsRef.current < 350) {
        upwardAccumRef.current = 0;
        return;
      }
      if (now - lastRevealTsRef.current < 280) {
        if (e.cancelable) e.preventDefault();
        return;
      }

      const multiplier = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 400 : 1;
      const normalizedDelta = Math.abs(e.deltaY * multiplier);
      if (now - lastWheelUpTsRef.current > 300) {
        upwardAccumRef.current = 0;
      }
      upwardAccumRef.current += normalizedDelta;
      lastWheelUpTsRef.current = now;

      if (upwardAccumRef.current < 28) return;

      const nudgePx = Math.max(56, Math.min(140, Math.round(upwardAccumRef.current)));
      upwardAccumRef.current = 0;
      lastRevealTsRef.current = now;
      if (e.cancelable) e.preventDefault();
      revealEarlier({ nudgePx });
    };

    window.addEventListener("wheel", onWheel, { passive: false });
    return () => window.removeEventListener("wheel", onWheel);
  }, [enabled, visibleStartIdx, revealEarlier]);

  const hiddenEarlierCount = enabled ? visibleStartIdx : 0;
  const hasRevealedEarlier = Boolean(enabled && anchorIdx > 0 && visibleStartIdx < anchorIdx);
  const latestHiddenMonthLabel =
    hiddenEarlierCount > 0 ? formatJobsRevealMonthLabel(jobs[visibleStartIdx - 1]) : "";
  const currentMonthLabel = formatJobsRevealMonthLabel(todayYmd);

  return {
    tbodyRef,
    anchorIdx,
    visibleStartIdx,
    hiddenEarlierCount,
    hasRevealedEarlier,
    latestHiddenMonthLabel,
    currentMonthLabel,
    revealEarlier,
    revealAll,
    resetToCurrentMonth,
  };
}
