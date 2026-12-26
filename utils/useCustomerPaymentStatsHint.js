import { useState, useEffect } from "react";

const CLIENT_CACHE_TTL_MS = 60_000;
const _clientCache = new Map();
const _inFlight = new Map();

export function normalizeCustomerKeyClient(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/\b(?:limited|ltd|llp|plc|inc|corp|co)\.?$/i, "")
    .replace(/[.,;:!?'"()]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function matchCustomerPaymentStat(statsByCustomer, customerName) {
  if (!statsByCustomer || typeof statsByCustomer !== "object") return null;
  const key = normalizeCustomerKeyClient(customerName);
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(statsByCustomer, key)
    ? statsByCustomer[key]
    : null;
}

export function fetchCustomerPaymentStatsCached({ clientId = "", clientName = "" }) {
  const cleanId = String(clientId || "").trim();
  const cleanName = String(clientName || "").trim();
  if (!cleanId && !cleanName) return Promise.resolve({});
  const cacheKey = `${cleanId}::${cleanName.toLowerCase()}`;
  const now = Date.now();
  const cached = _clientCache.get(cacheKey);
  if (cached && now - cached.ts < CLIENT_CACHE_TTL_MS) {
    return Promise.resolve(cached.stats);
  }
  if (_inFlight.has(cacheKey)) return _inFlight.get(cacheKey);

  const qs = new URLSearchParams();
  if (cleanId) qs.set("clientId", cleanId);
  if (cleanName) qs.set("clientName", cleanName);

  const promise = fetch(`/api/portal/customer-payment-stats?${qs.toString()}`)
    .then((res) => (res.ok ? res.json().catch(() => null) : null))
    .then((data) => {
      if (data?.success && data?.statsByCustomer) {
        _clientCache.set(cacheKey, { ts: Date.now(), stats: data.statsByCustomer });
        return data.statsByCustomer;
      }
      return {};
    })
    .catch(() => ({}))
    .finally(() => {
      _inFlight.delete(cacheKey);
    });

  _inFlight.set(cacheKey, promise);
  return promise;
}

export function useCustomerPaymentStatsHint({
  enabled = true,
  clientId = "",
  clientName = "",
  customerName = "",
}) {
  const [statsByCustomer, setStatsByCustomer] = useState(null);

  useEffect(() => {
    if (!enabled || (!clientId && !clientName)) {
      setStatsByCustomer(null);
      return;
    }
    let active = true;
    fetchCustomerPaymentStatsCached({ clientId, clientName }).then((stats) => {
      if (active) setStatsByCustomer(stats);
    });
    return () => {
      active = false;
    };
  }, [enabled, clientId, clientName]);

  const stat = customerName ? matchCustomerPaymentStat(statsByCustomer, customerName) : null;
  return { statsByCustomer, stat };
}
