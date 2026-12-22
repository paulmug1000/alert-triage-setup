import { useEffect, useLayoutEffect, useState } from "react";

export const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

let hasHydratedOnClient = false;

const MONTH_INDEX_MAP = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

/**
 * SSR-safe media query hook returning true when the viewport width is <= maxWidth.
 */
export function useIsMobileViewport(maxWidth = 768) {
  const [isMobile, setIsMobile] = useState(() => {
    if (
      !hasHydratedOnClient ||
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return Boolean(window.matchMedia(`(max-width: ${maxWidth}px)`).matches);
  });

  useIsomorphicLayoutEffect(() => {
    hasHydratedOnClient = true;
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return undefined;
    }
    const mq = window.matchMedia(`(max-width: ${maxWidth}px)`);
    const update = () => setIsMobile(Boolean(mq.matches));
    update();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", update);
      return () => mq.removeEventListener("change", update);
    }
    if (typeof mq.addListener === "function") {
      mq.addListener(update);
      return () => mq.removeListener(update);
    }
    return undefined;
  }, [maxWidth]);

  return isMobile;
}

function parseMonthYearFromInput(input) {
  if (!input) return null;
  if (typeof input === "object") {
    const iso = String(input.isoMonth || input.ym || "").trim();
    const isoMatch = iso.match(/^(\d{4})-(\d{1,2})/);
    if (isoMatch) {
      const y = Number.parseInt(isoMatch[1], 10);
      const m = Number.parseInt(isoMatch[2], 10) - 1;
      if (Number.isFinite(y) && m >= 0 && m <= 11) {
        return { year: y, month: m };
      }
    }
    return parseMonthYearFromInput(input.label || "");
  }
  const str = String(input).trim();
  const isoMatch = str.match(/^(\d{4})-(\d{1,2})/);
  if (isoMatch) {
    const y = Number.parseInt(isoMatch[1], 10);
    const m = Number.parseInt(isoMatch[2], 10) - 1;
    if (Number.isFinite(y) && m >= 0 && m <= 11) {
      return { year: y, month: m };
    }
  }
  const labelMatch = str.match(/([a-zA-Z]{3,})[\s\-/]*(\d{2,4})/);
  if (labelMatch) {
    const m = MONTH_INDEX_MAP[labelMatch[1].toLowerCase().slice(0, 3)];
    let y = Number.parseInt(labelMatch[2], 10);
    if (Number.isFinite(y) && y < 100) y += 2000;
    if (m !== undefined && Number.isFinite(y)) {
      return { year: y, month: m };
    }
  }
  return null;
}

/**
 * Finds the best starting month index to horizontally auto-scroll to on mobile portrait:
 * frames one prior month + current month + next month when current month is present,
 * otherwise falls back to the Actual -> Forecast boundary, otherwise 0.
 */
export function findAutoScrollMonthIndex(monthLabels = [], statusValues = []) {
  if (!Array.isArray(monthLabels) || monthLabels.length === 0) return 0;
  const now = new Date();
  const currYear = now.getFullYear();
  const currMonth = now.getMonth();

  for (let i = 0; i < monthLabels.length; i += 1) {
    const parsed = parseMonthYearFromInput(monthLabels[i]);
    if (parsed && parsed.year === currYear && parsed.month === currMonth) {
      return Math.max(0, i - 1);
    }
  }

  if (Array.isArray(statusValues) && statusValues.length > 0) {
    for (let i = 1; i < statusValues.length; i += 1) {
      const prev = String(statusValues[i - 1] || "").trim().toLowerCase();
      const curr = String(statusValues[i] || "").trim().toLowerCase();
      if (prev === "actual" && curr === "forecast") {
        return Math.max(0, i - 1);
      }
    }
  }

  return 0;
}

/**
 * Concise, unambiguous financial line labels for narrow mobile portrait sticky columns.
 */
export function formatConciseMobileFinLabel(label) {
  const raw = String(label || "");
  const normalized = raw.trim().replace(/[\u2013\u2014]/g, "-").replace(/\s+/g, " ");
  const lower = normalized.toLowerCase();

  if (lower === "staff costs - delivery") return "Delivery staff";
  if (lower === "other expenses - delivery") return "Delivery expenses";
  if (lower === "staff costs - non-delivery") return "Non-delivery staff";
  if (lower === "other expenses - non-delivery") return "Non-delivery expenses";
  if (lower === "overheads as % of revenue") return "Overheads % of rev";
  if (lower === "overheads as % of income") return "Overheads % of inc";
  if (lower === "outgoings as % of revenue") return "Outgoings % of rev";
  if (lower === "outgoings as % of income") return "Outgoings % of inc";
  if (lower === "gross profit margin %") return "Gross margin %";
  if (lower === "staff costs to revenue %") return "Staff % of revenue";
  if (lower === "staff costs to income %") return "Staff % of income";
  if (lower === "new business to find revenue") return "NB to find revenue";
  if (lower === "new business to find income") return "NB to find income";
  if (lower === "corporation tax (modelled)") return "Corp tax (modelled)";
  if (lower === "corporation tax (actual)") return "Corp tax (actual)";
  if (lower === "non-operating income") return "Non-op. income";
  if (lower === "non-operating expenses") return "Non-op. expenses";
  if (lower === "addl. delivery staff costs") return "Addl. delivery staff";
  if (lower === "addl. non-delivery staff costs") return "Addl. non-del. staff";
  if (lower === "addl. non-delivery expenses") return "Addl. non-del. expenses";
  if (lower === "dividends as salary (non-deductible)") return "Dividends as salary";
  return raw;
}

/**
 * Pure helper computing exact integer pixel column widths for mobile portrait matrices
 * so `stickyW + visibleCols * monthColW === containerWidth` identically across phone widths.
 */
export function computeMobileMatrixColSizes(
  containerWidth,
  { baseStickyW = 136, visibleCols = 3, minColW = 68 } = {}
) {
  const cw = Math.floor(Number(containerWidth) || 0);
  if (cw <= 0) {
    return { stickyW: baseStickyW, monthColW: 76, totalColW: 76, containerW: 0 };
  }
  const cols = Math.max(1, Math.floor(Number(visibleCols) || 3));
  const monthColW = Math.max(minColW, Math.floor((cw - baseStickyW) / cols));
  const rem = cw - cols * monthColW;
  const stickyW = rem >= 118 ? rem : baseStickyW;
  const totalColW = monthColW;
  return { stickyW, monthColW, totalColW, containerW: cw };
}

/**
 * Measures the horizontal scroll container's clientWidth on mobile portrait via ResizeObserver
 * and returns exact integer column widths (zeros when disabled / desktop).
 */
export function useMobileMatrixColSizes(
  containerRef,
  enabled,
  { baseStickyW = 136, visibleCols = 3, minColW = 68, childSelector = null } = {}
) {
  const [sizes, setSizes] = useState({ stickyW: 0, monthColW: 0, totalColW: 0, containerW: 0 });

  useIsomorphicLayoutEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setSizes((prev) =>
        prev.stickyW === 0 && prev.monthColW === 0 && prev.totalColW === 0 && prev.containerW === 0
          ? prev
          : { stickyW: 0, monthColW: 0, totalColW: 0, containerW: 0 }
      );
      return undefined;
    }

    const resolveEl = () => {
      const root = containerRef?.current;
      if (!root) return null;
      return childSelector ? root.querySelector(childSelector) : root;
    };

    const measure = () => {
      const el = resolveEl();
      if (!el) return false;
      const cw = Math.floor(el.clientWidth || 0);
      if (cw <= 0) return false;
      const next = computeMobileMatrixColSizes(cw, { baseStickyW, visibleCols, minColW });
      setSizes((prev) =>
        prev.stickyW === next.stickyW &&
        prev.monthColW === next.monthColW &&
        prev.totalColW === next.totalColW &&
        prev.containerW === next.containerW
          ? prev
          : next
      );
      return true;
    };

    const measuredSync = measure();
    const rafId =
      !measuredSync && typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame(measure)
        : null;

    let ro = null;
    const targetEl = resolveEl();
    if (typeof ResizeObserver !== "undefined" && targetEl) {
      ro = new ResizeObserver(measure);
      ro.observe(targetEl);
    } else if (typeof ResizeObserver !== "undefined" && containerRef?.current) {
      ro = new ResizeObserver(measure);
      ro.observe(containerRef.current);
    }
    window.addEventListener("resize", measure);

    return () => {
      if (rafId !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      }
      if (ro) ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [containerRef, enabled, baseStickyW, visibleCols, minColW, childSelector]);

  return sizes;
}
