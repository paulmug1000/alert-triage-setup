import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  computeJobsTopRevealAnchorIndex,
  computeNextTopRevealStartIndex,
  formatJobsRevealMonthKey,
  formatJobsRevealMonthLabel,
} from "../utils/portalInvoicesHelpers";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function buildRevealMonthRangeLabel(firstJob, lastJob) {
  const firstLabel = formatJobsRevealMonthLabel(firstJob);
  const lastLabel = formatJobsRevealMonthLabel(lastJob);
  if (!firstLabel && !lastLabel) return "";
  const firstYm = formatJobsRevealMonthKey(firstJob);
  const lastYm = formatJobsRevealMonthKey(lastJob);
  if (firstYm && lastYm && firstYm === lastYm) return firstLabel;
  if (firstLabel && lastLabel) {
    if (firstYm && lastYm && firstYm.slice(0, 4) === lastYm.slice(0, 4)) {
      const firstShortMonth = firstLabel.split(" ")[0];
      if (firstShortMonth) return `${firstShortMonth}\u2013${lastLabel}`;
    }
    return `${firstLabel} \u2013 ${lastLabel}`;
  }
  return firstLabel || lastLabel;
}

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
 * with earlier months hidden above, and reveals previous rows smoothly in place at scrollY = 0
 * when scrolling upward at the top or clicking "Load earlier" without jumping the page.
 */
export function useJobsTopReveal({
  jobs = [],
  todayYmd,
  enabled = true,
  isPaused = false,
  resetKey = "",
  wheelMaxRows = 4,
  buttonMinRows = 1,
  fallbackRecentCount = 15,
} = {}) {
  const anchorIdx = useMemo(
    () => (enabled ? computeJobsTopRevealAnchorIndex(jobs, { todayYmd, fallbackRecentCount }) : 0),
    [enabled, jobs, todayYmd, fallbackRecentCount]
  );

  const [revealState, setRevealState] = useState({ key: "", startIdx: 0, initialized: false });
  const [recentReveal, setRecentReveal] = useState(null);
  const [lastRevealNotice, setLastRevealNotice] = useState(null);

  const visibleStartIdx = useMemo(() => {
    if (!enabled || !Array.isArray(jobs) || jobs.length === 0) return 0;
    if (revealState.key !== resetKey || !revealState.initialized) {
      return anchorIdx;
    }
    return Math.max(0, Math.min(revealState.startIdx, Math.max(0, jobs.length - 1)));
  }, [enabled, jobs, revealState, resetKey, anchorIdx]);

  const tbodyRef = useRef(null);
  const recentRevealTimerRef = useRef(null);
  const noticeTimerRef = useRef(null);
  const revealTokenRef = useRef(0);
  const lastNonTopScrollTsRef = useRef(0);
  const lastRevealTsRef = useRef(0);
  const lastWheelUpTsRef = useRef(0);
  const upwardAccumRef = useRef(0);

  const clearFeedbackTimers = useCallback(() => {
    if (recentRevealTimerRef.current) {
      clearTimeout(recentRevealTimerRef.current);
      recentRevealTimerRef.current = null;
    }
    if (noticeTimerRef.current) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    clearFeedbackTimers();
    setRecentReveal(null);
    setLastRevealNotice(null);
    return clearFeedbackTimers;
  }, [resetKey, enabled, clearFeedbackTimers]);

  const scheduleRevealFeedback = useCallback(
    ({ key, startIdx, endIdx, noticeText }) => {
      clearFeedbackTimers();
      revealTokenRef.current += 1;
      setRecentReveal({ key, startIdx, endIdx, token: revealTokenRef.current });
      recentRevealTimerRef.current = setTimeout(() => {
        recentRevealTimerRef.current = null;
        setRecentReveal(null);
      }, 1600);

      if (noticeText) {
        setLastRevealNotice({ key, text: noticeText });
        noticeTimerRef.current = setTimeout(() => {
          noticeTimerRef.current = null;
          setLastRevealNotice(null);
        }, 3500);
      } else {
        setLastRevealNotice(null);
      }
    },
    [clearFeedbackTimers]
  );

  const latestRef = useRef({});
  latestRef.current = {
    enabled,
    isPaused,
    jobs,
    visibleStartIdx,
    anchorIdx,
    resetKey,
    wheelMaxRows,
    buttonMinRows,
  };

  const revealEarlier = useCallback(
    ({ mode = "button" } = {}) => {
      const cur = latestRef.current;
      if (!cur.enabled || !Array.isArray(cur.jobs) || cur.visibleStartIdx <= 0) return;

      const nextIdx =
        mode === "wheel"
          ? computeNextTopRevealStartIndex(cur.jobs, cur.visibleStartIdx, {
              minRows: 1,
              maxRows: cur.wheelMaxRows,
            })
          : computeNextTopRevealStartIndex(cur.jobs, cur.visibleStartIdx, {
              minRows: cur.buttonMinRows,
              maxRows: 0,
            });
      if (nextIdx >= cur.visibleStartIdx) return;

      const addedCount = cur.visibleStartIdx - nextIdx;
      const monthRangeLabel = buildRevealMonthRangeLabel(cur.jobs[nextIdx], cur.jobs[cur.visibleStartIdx - 1]);
      const noticeText = `Added ${addedCount} earlier ${addedCount === 1 ? "job" : "jobs"}${monthRangeLabel ? ` (${monthRangeLabel})` : ""}`;

      setRevealState({
        key: cur.resetKey,
        startIdx: nextIdx,
        initialized: true,
      });
      scheduleRevealFeedback({
        key: cur.resetKey,
        startIdx: nextIdx,
        endIdx: cur.visibleStartIdx,
        noticeText,
      });
    },
    [scheduleRevealFeedback]
  );

  const revealAll = useCallback(() => {
    const cur = latestRef.current;
    if (!cur.enabled || !Array.isArray(cur.jobs) || cur.visibleStartIdx <= 0) return;

    const addedCount = cur.visibleStartIdx;
    const noticeText = `Showing all ${addedCount} earlier ${addedCount === 1 ? "job" : "jobs"}`;

    setRevealState({
      key: cur.resetKey,
      startIdx: 0,
      initialized: true,
    });
    scheduleRevealFeedback({
      key: cur.resetKey,
      startIdx: 0,
      endIdx: addedCount,
      noticeText,
    });
  }, [scheduleRevealFeedback]);

  const resetToCurrentMonth = useCallback(() => {
    const cur = latestRef.current;
    clearFeedbackTimers();
    setRecentReveal(null);
    setLastRevealNotice(null);
    setRevealState({
      key: cur.resetKey,
      startIdx: cur.anchorIdx,
      initialized: true,
    });
    if (typeof window !== "undefined") {
      window.scrollTo(0, 0);
    }
  }, [clearFeedbackTimers]);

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
      if (now - lastNonTopScrollTsRef.current < 400) {
        upwardAccumRef.current = 0;
        return;
      }
      if (now - lastRevealTsRef.current < 420) {
        upwardAccumRef.current = 0;
        if (e.cancelable) e.preventDefault();
        return;
      }

      const multiplier = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 400 : 1;
      const normalizedDelta = Math.abs(e.deltaY * multiplier);
      if (now - lastWheelUpTsRef.current > 320) {
        upwardAccumRef.current = 0;
      }
      upwardAccumRef.current += normalizedDelta;
      lastWheelUpTsRef.current = now;

      if (upwardAccumRef.current < 36) return;

      upwardAccumRef.current = 0;
      lastRevealTsRef.current = now;
      if (e.cancelable) e.preventDefault();
      revealEarlier({ mode: "wheel" });
    };

    window.addEventListener("wheel", onWheel, { passive: false });
    return () => window.removeEventListener("wheel", onWheel);
  }, [enabled, visibleStartIdx, revealEarlier]);

  const isRecentlyRevealedIndex = useCallback(
    (globalIdx) =>
      Boolean(
        recentReveal &&
          recentReveal.key === resetKey &&
          globalIdx >= recentReveal.startIdx &&
          globalIdx < recentReveal.endIdx
      ),
    [recentReveal, resetKey]
  );

  const hiddenEarlierCount = enabled ? visibleStartIdx : 0;
  const hasRevealedEarlier = Boolean(enabled && anchorIdx > 0 && visibleStartIdx < anchorIdx);
  const latestHiddenMonthLabel =
    hiddenEarlierCount > 0 ? formatJobsRevealMonthLabel(jobs[visibleStartIdx - 1]) : "";
  const currentMonthLabel = formatJobsRevealMonthLabel(todayYmd);
  const currentMonthKey = formatJobsRevealMonthKey(todayYmd);
  const earliestVisibleMonthLabel =
    jobs.length > 0 && visibleStartIdx < jobs.length ? formatJobsRevealMonthLabel(jobs[visibleStartIdx]) : "";
  const lastRevealNoticeText =
    lastRevealNotice && lastRevealNotice.key === resetKey ? lastRevealNotice.text : "";

  return {
    tbodyRef,
    anchorIdx,
    visibleStartIdx,
    hiddenEarlierCount,
    hasRevealedEarlier,
    latestHiddenMonthLabel,
    currentMonthLabel,
    currentMonthKey,
    earliestVisibleMonthLabel,
    lastRevealNoticeText,
    isRecentlyRevealedIndex,
    revealEarlier,
    revealAll,
    resetToCurrentMonth,
  };
}
