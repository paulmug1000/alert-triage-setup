import { useEffect, useRef, useCallback } from "react";
import { subscribeClientDataChanged, doesSyncEventMatchClient } from "../utils/clientDataSync";

/**
 * Silently revalidates screen data when the user returns to the browser tab/window
 * after more than `staleAfterMs` (default 30s) or immediately when another tab broadcasts
 * a client data mutation, provided no active edits, modals, or in-flight saves/fetches are occurring.
 */
export function useFocusRevalidate(arg) {
  const {
    enabled = true,
    staleAfterMs = 30000,
    canRevalidate,
    onRevalidate,
    resetKey,
    client = null,
  } = typeof arg === "function" ? { onRevalidate: arg } : (arg || {});
  const canRevalidateRef = useRef(canRevalidate);
  canRevalidateRef.current = canRevalidate;

  const onRevalidateRef = useRef(onRevalidate);
  onRevalidateRef.current = onRevalidate;

  const clientRef = useRef(client);
  clientRef.current = client;

  const lastRevalidatedAtRef = useRef(Date.now());
  const pendingCrossTabRef = useRef(false);

  useEffect(() => {
    lastRevalidatedAtRef.current = Date.now();
    pendingCrossTabRef.current = false;
  }, [resetKey]);

  const markFresh = useCallback(() => {
    lastRevalidatedAtRef.current = Date.now();
    pendingCrossTabRef.current = false;
  }, []);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return undefined;

    let debounceTimer = null;
    const unsubscribe = subscribeClientDataChanged((event) => {
      const targetClient = clientRef.current;
      if (targetClient && (targetClient.clientId || targetClient.clientName || targetClient.name)) {
        if (!doesSyncEventMatchClient(event, {
          clientId: targetClient.clientId || "",
          clientName: targetClient.clientName || targetClient.name || "",
        })) {
          return;
        }
      }
      lastRevalidatedAtRef.current = 0;
      pendingCrossTabRef.current = true;
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          if (!pendingCrossTabRef.current) return;
          if (canRevalidateRef.current && !canRevalidateRef.current()) {
            return;
          }
          pendingCrossTabRef.current = false;
          lastRevalidatedAtRef.current = Date.now();
          onRevalidateRef.current?.();
        }, 250);
      }
    });

    const handleFocusOrVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState && document.visibilityState !== "visible") {
        return;
      }
      const now = Date.now();
      if (!pendingCrossTabRef.current && now - lastRevalidatedAtRef.current < staleAfterMs) {
        return;
      }
      if (canRevalidateRef.current && !canRevalidateRef.current()) {
        return;
      }
      pendingCrossTabRef.current = false;
      lastRevalidatedAtRef.current = now;
      onRevalidateRef.current?.();
    };

    window.addEventListener("focus", handleFocusOrVisible);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleFocusOrVisible);
    }

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubscribe();
      window.removeEventListener("focus", handleFocusOrVisible);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleFocusOrVisible);
      }
    };
  }, [enabled, staleAfterMs]);

  return { markFresh };
}
