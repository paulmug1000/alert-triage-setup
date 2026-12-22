export const CLIENT_SYNC_CHANNEL = "pulse:client-data-sync:v1";
export const CLIENT_SYNC_STORAGE_KEY = "pulse:client-data-sync:v1";

const TAB_ID = `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

const ALL_PORTAL_CACHE_KEYS = [
  "portal_payload",
  "portal_perf",
  "portal_cash",
  "portal_cash_weekly",
  "portal_cash_weekly_senior",
  "portal_payment_stats",
  "portal_key_data",
  "portal_key_outgoings",
  "portal_key_nbtofind",
  "portal_invoices",
  "portal_direct_costs",
  "portal_budget",
  "portal_salaries_matrix",
  "portal_nbtofind_detail",
  "portal_taxes_mgr",
  "portal_taxes_sr",
  "portal_taxes_std",
  "portal_commissions",
  "portal_commissions_totals",
  "pma_commissions",
  "portal_scenarios",
  "portal_scenarios_senior",
  "portal_lead_source",
];

const BROAD_PORTAL_INVALIDATION_TRIGGERS = new Set([
  "views",
  "all",
  "jobs",
  "invoices",
  "retainers",
  "outgoings",
  "expenses",
  "salaries",
  "nbtofind",
  "commissions",
  "budget",
  "dashboard",
  "performance",
  "direct_costs",
  "jobs_All",
  "invoice_jobs_active",
  "direct_costs_jobs_active",
]);

const CASH_PORTAL_INVALIDATION_TRIGGERS = new Set(["cash", "vat"]);

export function getClientSyncTabId() {
  return TAB_ID;
}

export function doesSyncEventMatchClient(event, client) {
  if (!event || !client) return false;
  const eventClientId = String(event.clientId || "").trim();
  const targetClientId = String(client.clientId || "").trim();
  if (eventClientId && targetClientId) {
    return eventClientId === targetClientId;
  }
  const eventClientName = String(event.clientName || "").trim().toLowerCase();
  const targetClientName = String(client.clientName || client.name || "").trim().toLowerCase();
  return Boolean(eventClientName && targetClientName && eventClientName === targetClientName);
}

export function expandPmaInvalidationDataTypes(dataType) {
  if (!dataType) return null;
  const rawList = Array.isArray(dataType) ? dataType : [dataType];
  const cleaned = rawList.map((item) => String(item || "").trim()).filter(Boolean);
  if (cleaned.length === 0) return null;

  const expanded = new Set(cleaned);
  let expandAllPortal = false;
  let expandCashPortal = false;

  for (const item of cleaned) {
    if (BROAD_PORTAL_INVALIDATION_TRIGGERS.has(item)) {
      expandAllPortal = true;
      break;
    }
    if (CASH_PORTAL_INVALIDATION_TRIGGERS.has(item)) {
      expandCashPortal = true;
    }
  }

  if (expandAllPortal) {
    for (const k of ALL_PORTAL_CACHE_KEYS) {
      expanded.add(k);
    }
    expanded.add("jobs_All");
  } else if (expandCashPortal) {
    expanded.add("portal_cash");
    expanded.add("portal_cash_weekly");
    expanded.add("portal_cash_weekly_senior");
    expanded.add("portal_taxes_mgr");
    expanded.add("portal_taxes_sr");
    expanded.add("portal_taxes_std");
    expanded.add("vat");
    expanded.add("portal_payload");
    expanded.add("portal_key_data");
    expanded.add("portal_key_outgoings");
  }

  return [...expanded];
}

export function broadcastClientDataChanged({
  clientId = "",
  clientName = "",
  scopes = ["all"],
  source = "portal",
} = {}) {
  if (typeof window === "undefined") return null;
  const cid = String(clientId || "").trim();
  const cname = String(clientName || "").trim().toLowerCase();
  if (!cid && !cname) return null;

  const cleanScopes =
    Array.isArray(scopes) && scopes.length > 0
      ? scopes.map((s) => String(s || "").trim()).filter(Boolean)
      : ["all"];

  const payload = {
    v: 1,
    tabId: TAB_ID,
    clientId: cid,
    clientName: cname,
    scopes: cleanScopes.length > 0 ? cleanScopes : ["all"],
    source: String(source || "portal"),
    at: Date.now(),
    nonce: Math.random().toString(36).slice(2, 10),
  };

  if (typeof BroadcastChannel === "function") {
    let channel = null;
    try {
      channel = new BroadcastChannel(CLIENT_SYNC_CHANNEL);
      channel.postMessage(payload);
    } catch {
      // Ignore BroadcastChannel restriction errors; localStorage fallback handles delivery
    } finally {
      try {
        channel?.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  try {
    window.localStorage?.setItem(CLIENT_SYNC_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota / privacy mode errors
  }

  return payload;
}

export function subscribeClientDataChanged(listener) {
  if (typeof window === "undefined" || typeof listener !== "function") {
    return () => {};
  }

  const seenEventKeys = new Set();

  const handlePayload = (payload) => {
    if (!payload || typeof payload !== "object") return;
    if (payload.v !== 1 || payload.tabId === TAB_ID) return;
    const eventKey = `${String(payload.tabId || "")}:${String(payload.nonce || "")}`;
    if (seenEventKeys.has(eventKey)) return;
    seenEventKeys.add(eventKey);
    if (seenEventKeys.size > 60) {
      const oldest = seenEventKeys.values().next().value;
      if (oldest !== undefined) seenEventKeys.delete(oldest);
    }
    listener(payload);
  };

  let channel = null;
  if (typeof BroadcastChannel === "function") {
    try {
      channel = new BroadcastChannel(CLIENT_SYNC_CHANNEL);
      channel.onmessage = (event) => {
        handlePayload(event?.data);
      };
    } catch {
      channel = null;
    }
  }

  const handleStorage = (event) => {
    if (!event || event.key !== CLIENT_SYNC_STORAGE_KEY || !event.newValue) return;
    try {
      const parsed = JSON.parse(event.newValue);
      handlePayload(parsed);
    } catch {
      // Ignore malformed storage payload
    }
  };

  window.addEventListener("storage", handleStorage);

  return () => {
    try {
      channel?.close();
    } catch {
      // Ignore close errors
    }
    window.removeEventListener("storage", handleStorage);
  };
}
