const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isValidCacheKeyPart(val) {
  return typeof val === "string" && val.length > 0 && !PROTOTYPE_KEYS.has(val);
}

/**
 * @param {any} email
 * @returns {string}
 */
function normalizeCacheOwnerEmail(email) {
  return String(email || "").trim().toLowerCase();
}

/**
 * @param {any} sessionUser
 * @returns {boolean}
 */
function isFullSysAdminUser(sessionUser) {
  return Boolean(
    sessionUser &&
      !sessionUser.isReadOnly &&
      (sessionUser.isAdmin || sessionUser.role === "Admin")
  );
}

/**
 * Reads a user-scoped JSON envelope from `window.localStorage`.
 * Removes the key and returns `null` when unauthenticated, legacy bare payload
 * lacks `ownerEmail`, `ownerEmail` mismatches, or `requireSysAdminMatch` fails.
 *
 * @param {string} storageKey
 * @param {{ email?: string | null, isAdmin?: boolean | null, role?: string | null, isReadOnly?: boolean | null } | null | undefined} sessionUser
 * @param {{ requireSysAdminMatch?: boolean }} [options]
 * @returns {any}
 */
export function readScopedLocalCache(
  storageKey,
  sessionUser,
  { requireSysAdminMatch = false } = {}
) {
  if (typeof window === "undefined" || !storageKey) return null;
  const sessionEmail = normalizeCacheOwnerEmail(sessionUser?.email);
  if (!sessionEmail) {
    try {
      window.localStorage.removeItem(storageKey);
    } catch { }
    return null;
  }

  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      !parsed.ownerEmail
    ) {
      window.localStorage.removeItem(storageKey);
      return null;
    }

    const ownerEmail = normalizeCacheOwnerEmail(parsed.ownerEmail);
    const isFullAdmin = isFullSysAdminUser(sessionUser);
    if (
      ownerEmail !== sessionEmail ||
      (requireSysAdminMatch && Boolean(parsed.isSysAdmin) !== isFullAdmin)
    ) {
      window.localStorage.removeItem(storageKey);
      return null;
    }

    return parsed.data;
  } catch {
    return null;
  }
}

/**
 * Writes a user-scoped JSON envelope (`{ v: 1, ownerEmail, isSysAdmin, savedAt, data }`)
 * to `window.localStorage`. Safely no-ops and returns `false` without `sessionUser.email`.
 *
 * @param {string} storageKey
 * @param {{ email?: string | null, isAdmin?: boolean | null, role?: string | null, isReadOnly?: boolean | null } | null | undefined} sessionUser
 * @param {any} data
 * @returns {boolean}
 */
export function writeScopedLocalCache(storageKey, sessionUser, data) {
  if (typeof window === "undefined" || !storageKey) return false;
  const ownerEmail = normalizeCacheOwnerEmail(sessionUser?.email);
  if (!ownerEmail) return false;

  try {
    const envelope = {
      v: 1,
      ownerEmail,
      isSysAdmin: isFullSysAdminUser(sessionUser),
      savedAt: Date.now(),
      data,
    };
    window.localStorage.setItem(storageKey, JSON.stringify(envelope));
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a bounded per-client in-memory cache store with monotonic invalidation
 * epochs so stale in-flight prefetches that began before a mutation cannot
 * repopulate cleared caches when they resolve later.
 */
export function createPmaClientCacheStore(maxClients = 35) {
  const cache = Object.create(null);
  const invalidatedSeq = Object.create(null);
  let seq = 0;

  const getEpoch = () => seq;

  const get = (cleanId, dataType, maxAgeMs = 600000) => {
    if (!isValidCacheKeyPart(cleanId) || !isValidCacheKeyPart(dataType)) return null;
    const clientEntry = cache[cleanId];
    if (!clientEntry) return null;
    const entry = clientEntry[dataType];
    if (!entry) return null;
    clientEntry.lastAccessed = Date.now();
    const age = Date.now() - (entry.timestamp || 0);
    return {
      data: entry.data,
      timestamp: entry.timestamp,
      isStale: age > maxAgeMs,
    };
  };

  const set = (cleanId, dataType, data, fetchEpoch = null) => {
    if (!isValidCacheKeyPart(cleanId) || !isValidCacheKeyPart(dataType) || data === undefined) {
      return false;
    }
    if (typeof fetchEpoch === "number" && Number.isFinite(fetchEpoch)) {
      const seqMap = invalidatedSeq[cleanId];
      if (seqMap) {
        const invSeq = Math.max(seqMap.__all || 0, seqMap[dataType] || 0);
        if (invSeq > 0 && fetchEpoch < invSeq) {
          return false;
        }
      }
    }

    if (!cache[cleanId]) {
      cache[cleanId] = Object.create(null);
    }
    const now = Date.now();
    cache[cleanId][dataType] = { data, timestamp: now };
    cache[cleanId].lastAccessed = now;

    // LRU eviction: keep at most `maxClients` cached clients
    const clientKeys = Object.keys(cache);
    if (clientKeys.length > maxClients) {
      let oldestKey = null;
      let oldestTime = Infinity;
      for (const k of clientKeys) {
        const t = cache[k]?.lastAccessed || 0;
        if (t < oldestTime) {
          oldestTime = t;
          oldestKey = k;
        }
      }
      if (oldestKey && oldestKey !== cleanId) {
        delete cache[oldestKey];
      }
    }
    return true;
  };

  const invalidate = (cleanId, dataType = null) => {
    if (!isValidCacheKeyPart(cleanId)) return seq;
    const nextSeq = ++seq;
    if (!invalidatedSeq[cleanId]) {
      invalidatedSeq[cleanId] = Object.create(null);
    }

    if (!dataType) {
      delete cache[cleanId];
      invalidatedSeq[cleanId].__all = nextSeq;
      return nextSeq;
    }

    const types = Array.isArray(dataType) ? dataType : [dataType];
    for (const dt of types) {
      if (!isValidCacheKeyPart(dt)) continue;
      if (cache[cleanId]) {
        delete cache[cleanId][dt];
      }
      invalidatedSeq[cleanId][dt] = nextSeq;
    }
    return nextSeq;
  };

  return {
    getEpoch,
    get,
    set,
    invalidate,
  };
}
