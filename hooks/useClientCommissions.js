import { useState, useEffect, useCallback, useRef } from "react";
import { useOptionalAppGlobals } from "./useAppGlobals";

const _inFlightCommissions = new Map();

export const COMMISSION_DOWNSTREAM_CACHE_TYPES = Object.freeze([
  "outgoings",
  "portal_payload",
  "portal_perf",
  "portal_key_data",
  "portal_cash",
  "portal_budget",
  "portal_commissions",
  "portal_commissions_totals",
  "pma_commissions",
  "salaries",
  "portal_salaries_matrix",
  "expenses",
  "nbtofind",
  "portal_nbtofind_detail",
  "budget",
  "cash",
  "vat",
  "portal_taxes_mgr",
  "portal_taxes_sr",
  "portal_taxes_std",
]);

export function useClientCommissions({
  clientId = "",
  clientName = "",
  surface = "pma",
  isSeniorRestricted = false,
  enabled = true,
} = {}) {
  const appGlobals = useOptionalAppGlobals();
  const getCachedClientData = appGlobals?.getCachedClientData;
  const setCachedClientData = appGlobals?.setCachedClientData;
  const getCacheEpoch = appGlobals?.getCacheEpoch;
  const getInFlightPrefetch = appGlobals?.getInFlightPrefetch;
  const safeFetchOnce = appGlobals?.safeFetchOnce;

  const cleanClientId = String(clientId || "").trim();
  const cleanClientName = String(clientName || "").trim();
  const cacheType =
    surface === "portal"
      ? isSeniorRestricted
        ? "portal_commissions_totals"
        : "portal_commissions"
      : "pma_commissions";
  const prefetchKey = `${cacheType}_${cleanClientId}`;
  const scopeKey = `${surface}:${cleanClientId}:${isSeniorRestricted ? "r" : "f"}`;

  const [data, setDataState] = useState(() => {
    if (!enabled || !cleanClientId || typeof getCachedClientData !== "function") return null;
    return getCachedClientData(cleanClientId, cacheType)?.data || null;
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const reqIdRef = useRef(0);
  const lastClientRef = useRef(scopeKey);

  const setData = useCallback(
    (next) => {
      setDataState((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        if (cleanClientId && resolved && typeof setCachedClientData === "function") {
          setCachedClientData(cleanClientId, cacheType, resolved);
        }
        return resolved;
      });
    },
    [cleanClientId, cacheType, setCachedClientData]
  );

  useEffect(() => {
    if (lastClientRef.current !== scopeKey || !enabled || !cleanClientId) {
      lastClientRef.current = scopeKey;
      reqIdRef.current += 1;
      const cached =
        enabled && cleanClientId && typeof getCachedClientData === "function"
          ? getCachedClientData(cleanClientId, cacheType)?.data || null
          : null;
      setDataState(cached);
      setError(null);
      setLoading(false);
    }
  }, [scopeKey, enabled, cleanClientId, cacheType, getCachedClientData]);

  const reload = useCallback(
    async ({ silent = false, bypassCache = false } = {}) => {
      if (!enabled || !cleanClientId) return null;
      const reqId = ++reqIdRef.current;
      const fetchEpoch = typeof getCacheEpoch === "function" ? getCacheEpoch(cleanClientId, cacheType) : undefined;

      const cached =
        !bypassCache && typeof getCachedClientData === "function"
          ? getCachedClientData(cleanClientId, cacheType)
          : null;
      if (cached?.data) {
        setDataState(cached.data);
        setError(null);
        setLoading(false);
        if (!cached.isStale && !silent) {
          return cached.data;
        }
      }

      const effectiveSilent = Boolean(silent || cached?.data);
      if (!effectiveSilent) setLoading(true);
      setError(null);

      try {
        if (!bypassCache) {
          const promoted = typeof getInFlightPrefetch === "function" ? getInFlightPrefetch(prefetchKey) : null;
          const existing = promoted || _inFlightCommissions.get(prefetchKey) || null;
          if (existing) {
            const shared = await existing;
            if (reqId !== reqIdRef.current) return null;
            const fresh =
              (typeof getCachedClientData === "function"
                ? getCachedClientData(cleanClientId, cacheType)?.data
                : null) || (shared?.success !== false ? shared : null);
            if (fresh) {
              setDataState(fresh);
              return fresh;
            }
          }
        }

        const runFetchFn = async () => {
          let res;
          const bypassQs = bypassCache ? `&bypassCache=true&_t=${Date.now()}` : "";
          if (surface === "portal") {
            if (isSeniorRestricted) {
              res = await fetch(
                `/api/portal/commissions?clientId=${encodeURIComponent(cleanClientId)}&clientName=${encodeURIComponent(cleanClientName)}&mode=job_totals${bypassQs}`
              );
            } else {
              res = await fetch(
                `/api/portal/commissions?clientId=${encodeURIComponent(cleanClientId)}&clientName=${encodeURIComponent(cleanClientName)}${bypassQs}`
              );
            }
          } else {
            res = await fetch(
              `/api/pma/commissions?clientId=${encodeURIComponent(cleanClientId)}&clientName=${encodeURIComponent(cleanClientName)}${bypassQs}`
            );
          }
          const json = await res.json().catch(() => ({}));
          if (!res.ok || json?.success === false) {
            throw new Error(json?.error || "Failed to load commissions.");
          }
          if (typeof setCachedClientData === "function") {
            setCachedClientData(cleanClientId, cacheType, json, fetchEpoch);
          }
          return json;
        };

        const runFetch =
          surface === "pma" && !bypassCache && typeof safeFetchOnce === "function"
            ? safeFetchOnce(prefetchKey, runFetchFn, !effectiveSilent, { clientId: cleanClientId, dataType: cacheType })
            : runFetchFn();

        _inFlightCommissions.set(prefetchKey, runFetch);
        let json;
        try {
          json = await runFetch;
        } finally {
          if (_inFlightCommissions.get(prefetchKey) === runFetch) {
            _inFlightCommissions.delete(prefetchKey);
          }
        }

        if (reqId !== reqIdRef.current) return null;
        setDataState(json);
        return json;
      } catch (err) {
        if (reqId !== reqIdRef.current) return null;
        if (!effectiveSilent) {
          setError(err?.message || "Failed to load commissions.");
        }
        return null;
      } finally {
        if (reqId === reqIdRef.current) setLoading(false);
      }
    },
    [
      enabled,
      cleanClientId,
      cleanClientName,
      surface,
      isSeniorRestricted,
      cacheType,
      prefetchKey,
      getCachedClientData,
      setCachedClientData,
      getCacheEpoch,
      getInFlightPrefetch,
      safeFetchOnce,
    ]
  );

  useEffect(() => {
    if (!enabled || !cleanClientId) {
      reqIdRef.current += 1;
      setLoading(false);
      return;
    }
    reload();
  }, [enabled, cleanClientId, reload]);

  const getDealCommissionSummary = useCallback(
    (deal) => {
      if (!data || !deal) return null;
      const seriesId = deal.retainerSeriesId || deal.retainer_series_id || null;
      if (seriesId && data.seriesTotalsBySeriesId?.[seriesId]) {
        return data.seriesTotalsBySeriesId[seriesId];
      }
      const jobId = deal.jobUuid || deal.jobId || null;
      if (jobId && data.jobTotalsByJobId?.[jobId]) {
        return data.jobTotalsByJobId[jobId];
      }
      return null;
    },
    [data]
  );

  const getDealAgreements = useCallback(
    (deal) => {
      if (!data || data.restricted || !Array.isArray(data.agreements) || !deal) return [];
      const seriesId = deal.retainerSeriesId || deal.retainer_series_id || null;
      const jobId = deal.jobUuid || deal.jobId || null;
      return data.agreements.filter((a) => {
        if (seriesId && a.retainerSeriesId && a.retainerSeriesId === seriesId) return true;
        if (jobId && a.jobId && a.jobId === jobId) return true;
        return false;
      });
    },
    [data]
  );

  return {
    data,
    setData,
    loading,
    error,
    reload,
    getDealCommissionSummary,
    getDealAgreements,
  };
}
