import { useCallback, useEffect, useRef } from "react";

/**
 * @typedef {{
 *   seq: number,
 *   signal: AbortSignal,
 *   isCurrent: () => boolean,
 * }} ScopedRequestHandle
 */

/**
 * Manages monotonic request sequencing and AbortController cancellation scoped
 * to a `clientKey`. Automatically cancels in-flight requests on supersede,
 * `clientKey` change, and unmount, and invokes `onReset` whenever `clientKey`
 * changes after initial mount.
 *
 * @param {string | number | null | undefined} clientKey
 * @param {{ onReset?: () => void }} [options]
 * @returns {{
 *   beginRequest: () => ScopedRequestHandle,
 *   invalidate: () => number,
 * }}
 */
export function useClientScopedRequest(clientKey, { onReset } = {}) {
  const reqSeqRef = useRef(0);
  /** @type {import("react").MutableRefObject<AbortController | null>} */
  const abortRef = useRef(null);
  const isMountedRef = useRef(true);
  const clientKeyRef = useRef(clientKey);
  const prevClientKeyRef = useRef(clientKey);
  const hasMountedRef = useRef(false);
  const onResetRef = useRef(onReset);

  clientKeyRef.current = clientKey;
  onResetRef.current = onReset;

  const invalidate = useCallback(() => {
    const nextSeq = ++reqSeqRef.current;
    const prevController = abortRef.current;
    abortRef.current = null;
    if (prevController) {
      try {
        prevController.abort();
      } catch {
        // Ignore duplicate/stale abort errors
      }
    }
    return nextSeq;
  }, []);

  const beginRequest = useCallback(() => {
    const seq = invalidate();
    const controller = new AbortController();
    const requestClientKey = clientKeyRef.current;
    abortRef.current = controller;

    return {
      seq,
      signal: controller.signal,
      isCurrent: () =>
        isMountedRef.current &&
        reqSeqRef.current === seq &&
        clientKeyRef.current === requestClientKey &&
        !controller.signal.aborted,
    };
  }, [invalidate]);

  useEffect(() => {
    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      prevClientKeyRef.current = clientKey;
      return;
    }
    if (prevClientKeyRef.current !== clientKey) {
      prevClientKeyRef.current = clientKey;
      invalidate();
      if (typeof onResetRef.current === "function") {
        onResetRef.current();
      }
    }
  }, [clientKey, invalidate]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      invalidate();
    };
  }, [invalidate]);

  return {
    beginRequest,
    invalidate,
  };
}
