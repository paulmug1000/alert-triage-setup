import { useEffect } from "react";
import {
  toast,
  showToast,
  dismissToast,
  dismissAllToasts,
  setToastBottomOffset,
} from "../utils/toastManager";

export { toast, showToast, dismissToast, dismissAllToasts, setToastBottomOffset };

export function useToast() {
  return toast;
}

/**
 * Reserves bottom viewport clearance for floating toasts while a bottom-edge
 * bar or pill is visible so toasts stack cleanly above it without overlap.
 */
export function useToastBottomOffset(
  key,
  active,
  targetRef = null,
  { fallbackPx = 56, gapPx = 10, rightEdgeWidthPx = 0 } = {}
) {
  useEffect(() => {
    if (!active || typeof window === "undefined" || !key) {
      if (key) setToastBottomOffset(key, 0);
      return () => {
        if (key) setToastBottomOffset(key, 0);
      };
    }

    const measure = () => {
      const el = targetRef?.current;
      if (el && typeof el.getBoundingClientRect === "function") {
        const rect = el.getBoundingClientRect();
        if (rect.height <= 0) {
          setToastBottomOffset(key, 0);
          return;
        }
        if (
          rightEdgeWidthPx > 0 &&
          window.innerWidth > 640 &&
          rect.right <= window.innerWidth - rightEdgeWidthPx
        ) {
          setToastBottomOffset(key, 0);
          return;
        }
        setToastBottomOffset(key, Math.max(0, window.innerHeight - rect.top) + gapPx);
      } else {
        setToastBottomOffset(key, fallbackPx + gapPx);
      }
    };

    measure();

    let ro = null;
    if (typeof ResizeObserver === "function" && targetRef?.current) {
      ro = new ResizeObserver(measure);
      ro.observe(targetRef.current);
    }
    window.addEventListener("resize", measure);

    return () => {
      if (ro) ro.disconnect();
      window.removeEventListener("resize", measure);
      setToastBottomOffset(key, 0);
    };
  }, [key, active, targetRef, fallbackPx, gapPx, rightEdgeWidthPx]);
}
