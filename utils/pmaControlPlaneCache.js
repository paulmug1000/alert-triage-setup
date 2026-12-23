// Browser-side stale-while-revalidate cache and request deduplicator for PMA System Settings
// Uses the `pulse_cached_` localStorage prefix so hooks/useAuth.js clears entries automatically on logout.

const CLIENTS_STORAGE_KEY = "pulse_cached_pma_clients_registry_v1";
const USERS_STORAGE_KEY = "pulse_cached_pma_users_v1";
const SOFT_FRESH_MS = 60 * 1000;
const MAX_STORAGE_AGE_MS = 24 * 60 * 60 * 1000;

let _clientsMemEntry = null;
let _usersMemEntry = null;
let _inFlightDirectory = null;
let _inFlightDirectoryEmail = "";
const _listeners = new Set();

function normEmail_(email) {
  return String(email || "").trim().toLowerCase();
}

function readEntry_(storageKey, memEntry, userEmail) {
  const email = normEmail_(userEmail);
  if (!email) return null;

  const now = Date.now();
  const isUsable = (entry) =>
    entry &&
    typeof entry === "object" &&
    entry.email === email &&
    typeof entry.cachedAt === "number" &&
    now - entry.cachedAt >= 0 &&
    now - entry.cachedAt <= MAX_STORAGE_AGE_MS &&
    entry.data &&
    typeof entry.data === "object";

  if (isUsable(memEntry)) {
    return {
      data: memEntry.data,
      cachedAt: memEntry.cachedAt,
      isFresh: now - memEntry.cachedAt < SOFT_FRESH_MS,
      entry: memEntry,
    };
  }

  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!isUsable(parsed)) return null;
    return {
      data: parsed.data,
      cachedAt: parsed.cachedAt,
      isFresh: now - parsed.cachedAt < SOFT_FRESH_MS,
      entry: parsed,
    };
  } catch {
    return null;
  }
}

function writeEntry_(storageKey, userEmail, data) {
  const email = normEmail_(userEmail);
  if (!email || !data || typeof data !== "object") return null;
  const entry = {
    email,
    cachedAt: Date.now(),
    data,
  };
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(entry));
    } catch {
      // Ignore quota / storage errors
    }
  }
  return entry;
}

function notifyListeners_(scope) {
  for (const listener of _listeners) {
    try {
      listener({ scope });
    } catch {
      // Listener errors must not interrupt cache invalidation
    }
  }
}

export function getCachedClientsRegistry(userEmail) {
  const hit = readEntry_(CLIENTS_STORAGE_KEY, _clientsMemEntry, userEmail);
  if (!hit || !Array.isArray(hit.data?.clients)) return null;
  _clientsMemEntry = hit.entry;
  return {
    data: {
      clients: hit.data.clients,
      templates: hit.data.templates || null,
    },
    cachedAt: hit.cachedAt,
    isFresh: hit.isFresh,
  };
}

export function setCachedClientsRegistry(userEmail, { clients = [], templates = null } = {}) {
  const entry = writeEntry_(CLIENTS_STORAGE_KEY, userEmail, {
    clients: Array.isArray(clients) ? clients : [],
    templates: templates || null,
  });
  if (entry) _clientsMemEntry = entry;
}

export function getCachedUsersDirectory(userEmail) {
  const hit = readEntry_(USERS_STORAGE_KEY, _usersMemEntry, userEmail);
  if (!hit || !Array.isArray(hit.data?.users)) return null;
  _usersMemEntry = hit.entry;
  return {
    data: {
      users: hit.data.users,
      clientNames: Array.isArray(hit.data.clientNames) ? hit.data.clientNames : [],
      clientStatusMap:
        hit.data.clientStatusMap && typeof hit.data.clientStatusMap === "object"
          ? hit.data.clientStatusMap
          : {},
    },
    cachedAt: hit.cachedAt,
    isFresh: hit.isFresh,
  };
}

export function setCachedUsersDirectory(
  userEmail,
  { users = [], clientNames = [], clientStatusMap = {} } = {}
) {
  const entry = writeEntry_(USERS_STORAGE_KEY, userEmail, {
    users: Array.isArray(users) ? users : [],
    clientNames: Array.isArray(clientNames) ? clientNames : [],
    clientStatusMap: clientStatusMap && typeof clientStatusMap === "object" ? clientStatusMap : {},
  });
  if (entry) _usersMemEntry = entry;
}

export function invalidateClientsRegistryBrowserCache({ notify = false } = {}) {
  _clientsMemEntry = null;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(CLIENTS_STORAGE_KEY);
    } catch { }
  }
  if (notify) notifyListeners_("clients");
}

export function invalidateUsersDirectoryBrowserCache({ notify = false } = {}) {
  _usersMemEntry = null;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(USERS_STORAGE_KEY);
    } catch { }
  }
  if (notify) notifyListeners_("users");
}

export function invalidateAllControlPlaneBrowserCaches({ notify = false } = {}) {
  _clientsMemEntry = null;
  _usersMemEntry = null;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(CLIENTS_STORAGE_KEY);
      window.localStorage.removeItem(USERS_STORAGE_KEY);
    } catch { }
  }
  if (notify) notifyListeners_("all");
}

export function subscribeControlPlaneCacheInvalidation(listener) {
  if (typeof listener !== "function") return () => {};
  _listeners.add(listener);
  return () => {
    _listeners.delete(listener);
  };
}

export async function fetchAdminDirectory({ userEmail = "", bypassCache = false } = {}) {
  const email = normEmail_(userEmail);
  if (!bypassCache && _inFlightDirectory && _inFlightDirectoryEmail === email) {
    return _inFlightDirectory;
  }

  const runFetch = async () => {
    const res = await fetch("/api/pma/control-plane", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "get_admin_directory",
        bypassCache: Boolean(bypassCache),
      }),
    });
    const data = await res.json();
    if (!res.ok || !data?.success) {
      throw new Error(data?.error || "Failed to load admin directory.");
    }
    if (email) {
      setCachedClientsRegistry(email, {
        clients: data.clients || [],
        templates: data.templates || null,
      });
      setCachedUsersDirectory(email, {
        users: data.users || [],
        clientNames: data.clientNames || [],
        clientStatusMap: data.clientStatusMap || {},
      });
    }
    return data;
  };

  if (bypassCache) {
    return runFetch();
  }

  _inFlightDirectoryEmail = email;
  _inFlightDirectory = runFetch();
  try {
    return await _inFlightDirectory;
  } finally {
    _inFlightDirectory = null;
    _inFlightDirectoryEmail = "";
  }
}
