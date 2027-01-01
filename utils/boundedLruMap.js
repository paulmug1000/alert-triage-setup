/**
 * Universal bounded LRU + optional TTL expiry Map utility.
 * Safe for both server-side Node services and client-side browser bundles.
 */

export function safeCloneCacheValue(value) {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(value);
    } catch {
      return value;
    }
  }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function isTestFreezeEnv_() {
  return Boolean(
    (typeof process !== "undefined" && process.env && (process.env.NODE_ENV === "test" || process.env.NODE_TEST_CONTEXT)) ||
    /** @type {any} */ (globalThis).__pulseOfflineFetchInstalled
  );
}

/**
 * Recursively freezes an object/array tree in non-production test environments
 * so accidental in-place mutation of L1 cache entries throws loudly in tests.
 * @template T
 * @param {T} value
 * @param {WeakSet<object>} [seen]
 * @returns {T}
 */
export function deepFreezeInTests(value, seen = new WeakSet()) {
  if (!isTestFreezeEnv_()) {
    return value;
  }
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreezeInTests(value[i], seen);
    return Object.freeze(value);
  }
  if (value instanceof Map || value instanceof Set || value instanceof Date || value instanceof RegExp) {
    return value;
  }
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    deepFreezeInTests(value[keys[i]], seen);
  }
  return Object.freeze(value);
}

export class BoundedLruMap {
  /**
   * @param {number} maxEntries Maximum entries retained in memory (min 1)
   * @param {object} [options]
   * @param {(value: any, key: any) => boolean} [options.isExpired] Optional predicate returning true when an entry is expired
   * @param {(key: any, value: any) => void} [options.onEvict] Optional callback invoked when an entry is expired or evicted
   * @param {number} [options.sweepEveryWrites] Opportunistically sweep expired entries every N writes
   * @param {boolean} [options.cloneOnRead] Return a defensive clone from `.get()`
   * @param {boolean} [options.freezeInTests] Clone + deep-freeze stored values in test environments
   */
  constructor(maxEntries = 100, options = {}) {
    this._maxEntries = Math.max(1, Math.trunc(Number(maxEntries) || 100));
    this._isExpired = typeof options.isExpired === "function" ? options.isExpired : null;
    this._onEvict = typeof options.onEvict === "function" ? options.onEvict : null;
    this._sweepEveryWrites = Math.max(1, Math.trunc(Number(options.sweepEveryWrites) || 16));
    this._cloneOnRead = Boolean(options.cloneOnRead);
    this._freezeInTests = Boolean(options.freezeInTests);
    this._writesSinceSweep = 0;
    this._map = new Map();
  }

  get size() {
    return this._map.size;
  }

  get maxEntries() {
    return this._maxEntries;
  }

  _sweepExpired() {
    if (!this._isExpired || this._map.size === 0) return 0;
    let removed = 0;
    for (const [k, v] of this._map) {
      if (this._isExpired(v, k)) {
        this._map.delete(k);
        removed += 1;
        if (this._onEvict) {
          try {
            this._onEvict(k, v);
          } catch {
            // Ignore eviction hook errors
          }
        }
      }
    }
    return removed;
  }

  has(key) {
    if (!this._map.has(key)) return false;
    if (this._isExpired) {
      const entry = this._map.get(key);
      if (this._isExpired(entry, key)) {
        this._map.delete(key);
        if (this._onEvict) {
          try {
            this._onEvict(key, entry);
          } catch {
            // Ignore eviction hook errors
          }
        }
        return false;
      }
    }
    return true;
  }

  get(key) {
    if (!this._map.has(key)) return undefined;
    const entry = this._map.get(key);
    if (this._isExpired && this._isExpired(entry, key)) {
      this._map.delete(key);
      if (this._onEvict) {
        try {
          this._onEvict(key, entry);
        } catch {
          // Ignore eviction hook errors
        }
      }
      return undefined;
    }
    // Promote hit to most-recently-used tail
    this._map.delete(key);
    this._map.set(key, entry);
    return this._cloneOnRead ? safeCloneCacheValue(entry) : entry;
  }

  set(key, value) {
    if (this._map.has(key)) {
      this._map.delete(key);
    }
    this._writesSinceSweep += 1;
    if (this._isExpired && (this._writesSinceSweep >= this._sweepEveryWrites || this._map.size >= this._maxEntries)) {
      this._writesSinceSweep = 0;
      this._sweepExpired();
    }
    while (this._map.size >= this._maxEntries) {
      const oldestKey = this._map.keys().next().value;
      if (oldestKey === undefined && !this._map.has(undefined)) break;
      const oldestVal = this._map.get(oldestKey);
      this._map.delete(oldestKey);
      if (this._onEvict) {
        try {
          this._onEvict(oldestKey, oldestVal);
        } catch {
          // Ignore eviction hook errors
        }
      }
    }
    const storedVal = this._freezeInTests && isTestFreezeEnv_() ? deepFreezeInTests(safeCloneCacheValue(value)) : value;
    this._map.set(key, storedVal);
    return this;
  }

  delete(key) {
    return this._map.delete(key);
  }

  clear() {
    this._map.clear();
    this._writesSinceSweep = 0;
  }

  keys() {
    this._sweepExpired();
    return this._map.keys();
  }

  *values() {
    this._sweepExpired();
    for (const v of this._map.values()) {
      yield this._cloneOnRead ? safeCloneCacheValue(v) : v;
    }
  }

  *entries() {
    this._sweepExpired();
    for (const [k, v] of this._map.entries()) {
      yield [k, this._cloneOnRead ? safeCloneCacheValue(v) : v];
    }
  }

  forEach(callbackFn, thisArg) {
    this._sweepExpired();
    this._map.forEach((v, k) => {
      callbackFn.call(thisArg, this._cloneOnRead ? safeCloneCacheValue(v) : v, k, this);
    });
  }

  [Symbol.iterator]() {
    return this.entries();
  }
}

export function createBoundedMap(maxEntries = 100, options = {}) {
  return new BoundedLruMap(maxEntries, options);
}
