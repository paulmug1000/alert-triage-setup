import { useState, useEffect, useCallback, useRef } from "react";

export const COMMISSION_DOWNSTREAM_CACHE_TYPES = Object.freeze([
  "outgoings",
  "portal_payload",
  "portal_perf",
  "portal_key_data",
  "portal_cash",
  "portal_budget",
  "salaries",
  "expenses",
  "nbtofind",
  "budget",
  "cash",
  "vat",
]);

export function useClientCommissions({
  clientId = "",
  clientName = "",
  surface = "pma",
  isSeniorRestricted = false,
  enabled = true,
} = {}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const reqIdRef = useRef(0);
  const lastClientRef = useRef("");

  const cleanClientId = String(clientId || "").trim();
  const cleanClientName = String(clientName || "").trim();

  useEffect(() => {
    const scopeKey = `${surface}:${cleanClientId}:${isSeniorRestricted ? "r" : "f"}`;
    if (lastClientRef.current !== scopeKey) {
      lastClientRef.current = scopeKey;
      setData(null);
      setError(null);
    }
  }, [surface, cleanClientId, isSeniorRestricted]);

  const reload = useCallback(
    async ({ silent = false } = {}) => {
      if (!enabled || !cleanClientId) return null;
      const reqId = ++reqIdRef.current;
      if (!silent) setLoading(true);
      setError(null);
      try {
        let res;
        if (surface === "portal") {
          if (isSeniorRestricted) {
            res = await fetch(
              `/api/portal/commissions?clientId=${encodeURIComponent(cleanClientId)}&clientName=${encodeURIComponent(cleanClientName)}&mode=job_totals`
            );
          } else {
            res = await fetch(
              `/api/portal/commissions?clientId=${encodeURIComponent(cleanClientId)}&clientName=${encodeURIComponent(cleanClientName)}`
            );
          }
        } else {
          res = await fetch(
            `/api/pma/commissions?clientId=${encodeURIComponent(cleanClientId)}&clientName=${encodeURIComponent(cleanClientName)}`
          );
        }
        const json = await res.json().catch(() => ({}));
        if (reqId !== reqIdRef.current) return null;
        if (!res.ok || json?.success === false) {
          throw new Error(json?.error || "Failed to load commissions.");
        }
        setData(json);
        return json;
      } catch (err) {
        if (reqId !== reqIdRef.current) return null;
        setError(err?.message || "Failed to load commissions.");
        return null;
      } finally {
        if (reqId === reqIdRef.current) setLoading(false);
      }
    },
    [enabled, cleanClientId, cleanClientName, surface, isSeniorRestricted]
  );

  useEffect(() => {
    if (!enabled || !cleanClientId) return;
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
