/**
 * ============================================================================
 * DEFERRED COMMIT, COALESCING & INTERACTIVE BACKGROUND RECALC COORDINATOR
 * ============================================================================
 * Server-only module providing:
 *   1. `withDeferredClientCommit(ctx, fn)` — `AsyncLocalStorage` transaction
 *      frame that coalesces nested `commitDirectRelationalProjectionToEngine_`
 *      and `recalculateClientPureRelational({ persist: true })` calls into one
 *      single flush at the end of a compound workflow.
 *   2. `scheduleOrRunInteractivePureRecalc(...)` — runs derived-series
 *      persistence in the background via Vercel `waitUntil(...)` on live HTTP
 *      requests (serialized per client so rapid edits coalesce cleanly), while
 *      remaining synchronous inside automated tests unless explicitly forced.
 *   3. `ensureClientPureRelationalFreshForRead(...)` — zero-cost freshness
 *      barrier for derived-statement SQL readers when a background recalc is
 *      in flight or `dirtySeq > cleanSeq`.
 * ============================================================================
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { waitUntil } from "@vercel/functions";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/deferredCommitAndRecalcCoordinator.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * @typedef {Object} DeferredCommitFrame
 * @property {string} idKey
 * @property {string} nameKey
 * @property {Record<string, any>} latestCtx
 * @property {Set<string>} tabs
 * @property {Set<string>} notesChangedTabs
 * @property {Set<string>} allowClearAllNotesTabs
 * @property {any[]} structuralRequests
 * @property {Map<any, any>} sheetGidByTabName
 * @property {Set<string>} editedJobIds
 * @property {boolean} hasUnscopedJobFormulaSync
 * @property {boolean} skipJobCustomFormulaSync
 * @property {boolean} skipComparisonRecompute
 * @property {boolean} deferComparisonRecompute
 * @property {boolean} skipPureRelationalRecalc
 * @property {boolean} awaitPureRelationalRecalc
 * @property {boolean} forceBackgroundRecalcInTests
 * @property {Set<string>} extraDirtyDomains
 * @property {boolean} forceFullDirtyDomains
 * @property {boolean} hasPendingProjectionCommit
 * @property {boolean} hasPendingDirectRecalc
 * @property {boolean} anyUnsuppressedBridgeOutbound
 * @property {Array<(flushRes: any) => any>} postFlushCallbacks
 */

/** @type {AsyncLocalStorage<Map<string, DeferredCommitFrame>>} */
const _deferredCommitAls = new AsyncLocalStorage();

/** @type {Map<string, Promise<any>>} */
const _bgInteractiveRecalcByClient = new Map();

/**
 * Returns `true` when executing inside offline/node automated test suites
 * where derived SQL persistence must remain deterministic and synchronous
 * unless `forceBackgroundRecalcInTests: true` is explicitly passed.
 *
 * @returns {boolean}
 */
export function isSynchronousTestRecalcEnvironment() {
  return Boolean(
    /** @type {any} */ (globalThis).__pulseOfflineFetchInstalled ||
      process.env.NODE_TEST_CONTEXT ||
      process.env.NODE_ENV === "test"
  );
}

/**
 * @param {string} [idKey]
 * @param {string} [nameKey]
 * @returns {DeferredCommitFrame | null}
 */
function findActiveFrame_(idKey = "", nameKey = "") {
  const store = _deferredCommitAls.getStore();
  if (!store) return null;
  if (idKey && store.has(idKey)) return store.get(idKey) || null;
  if (nameKey && store.has(nameKey)) return store.get(nameKey) || null;
  return null;
}

function registerFrameAliases_(frame, idKey = "", nameKey = "") {
  if (!frame) return;
  const store = _deferredCommitAls.getStore();
  if (idKey && !frame.idKey) {
    frame.idKey = idKey;
    if (store) store.set(idKey, frame);
  }
  if (nameKey && !frame.nameKey) {
    frame.nameKey = nameKey;
    if (store) store.set(nameKey, frame);
  }
}

/**
 * Wraps a compound client mutation so all nested calls to
 * `commitDirectRelationalProjectionToEngine_` and
 * `recalculateClientPureRelational({ persist: true })` merge their dirty tabs,
 * domains, structural ops, and edited job IDs and flush ONCE after `fn()`
 * resolves cleanly. Re-entrant for the same client.
 *
 * @param {Record<string, any> | string | null | undefined} ctxOrClientInfo
 * @param {() => Promise<any>} fn
 * @returns {Promise<any>}
 */
export async function withDeferredClientCommit(ctxOrClientInfo, fn) {
  const ctx =
    typeof ctxOrClientInfo === "string"
      ? { clientName: ctxOrClientInfo }
      : ctxOrClientInfo && typeof ctxOrClientInfo === "object"
        ? ctxOrClientInfo
        : {};
  const idKey = String(ctx?.clientId || "").trim().toLowerCase();
  const nameKey = String(ctx?.clientName || "").trim().toLowerCase();
  if (!idKey && !nameKey) {
    return await fn();
  }

  const existing = findActiveFrame_(idKey, nameKey);
  if (existing) {
    registerFrameAliases_(existing, idKey, nameKey);
    if (ctx?.clientName && !existing.latestCtx?.clientName) {
      existing.latestCtx = ctx;
    } else if (ctx?.clientName && ctx?.clientId) {
      existing.latestCtx = { ...existing.latestCtx, ...ctx };
    }
    return await fn();
  }

  /** @type {DeferredCommitFrame} */
  const frame = {
    idKey,
    nameKey,
    latestCtx: { ...ctx },
    tabs: new Set(),
    notesChangedTabs: new Set(),
    allowClearAllNotesTabs: new Set(),
    structuralRequests: [],
    sheetGidByTabName: new Map(),
    editedJobIds: new Set(),
    hasUnscopedJobFormulaSync: false,
    skipJobCustomFormulaSync: true,
    skipComparisonRecompute: true,
    deferComparisonRecompute: true,
    skipPureRelationalRecalc: true,
    awaitPureRelationalRecalc: false,
    forceBackgroundRecalcInTests: false,
    extraDirtyDomains: new Set(),
    forceFullDirtyDomains: false,
    hasPendingProjectionCommit: false,
    hasPendingDirectRecalc: false,
    anyUnsuppressedBridgeOutbound: false,
    postFlushCallbacks: [],
  };

  const outerStore = _deferredCommitAls.getStore();
  const nextStore = new Map(outerStore ? outerStore.entries() : []);
  if (idKey) nextStore.set(idKey, frame);
  if (nameKey) nextStore.set(nameKey, frame);

  const result = await _deferredCommitAls.run(nextStore, fn);

  // Flush outside the ALS frame so nested calls inside commit execute normally
  if (frame.hasPendingProjectionCommit && frame.latestCtx?.clientName) {
    const { commitDirectRelationalProjectionToEngine_ } = await import(
      "./masterEngineRecomputeService.js"
    );
    const onlyCross = !frame.hasUnscopedJobFormulaSync && frame.editedJobIds.size > 0;
    const editedIdsList = [...frame.editedJobIds];
    const flushCtx = {
      ...frame.latestCtx,
      _suppressBridgeOutbound: !frame.anyUnsuppressedBridgeOutbound,
    };
    const flushRes = await commitDirectRelationalProjectionToEngine_(flushCtx, [...frame.tabs], {
      notesChangedTabs: [...frame.notesChangedTabs],
      allowClearAllNotesTabs: [...frame.allowClearAllNotesTabs],
      structuralRequests: frame.structuralRequests,
      sheetGidByTabName: frame.sheetGidByTabName,
      skipJobCustomFormulaSync: frame.skipJobCustomFormulaSync,
      onlyCrossJobFormulas: onlyCross,
      editedJobIds: editedIdsList,
      editedJobId: editedIdsList.length === 1 ? editedIdsList[0] : null,
      skipComparisonRecompute: frame.skipComparisonRecompute,
      deferComparisonRecompute: frame.deferComparisonRecompute,
      skipPureRelationalRecalc: frame.skipPureRelationalRecalc,
      awaitPureRelationalRecalc: frame.awaitPureRelationalRecalc,
      forceBackgroundRecalcInTests: frame.forceBackgroundRecalcInTests,
      extraDirtyDomains: frame.forceFullDirtyDomains ? null : [...frame.extraDirtyDomains],
      forceFullDirtyDomains: frame.forceFullDirtyDomains,
      _flushingDeferredCommit: true,
    });
    for (const cb of frame.postFlushCallbacks) {
      try {
        await cb(flushRes);
      } catch (err) {
        console.warn(
          `[deferredCommitCoordinator] Post-flush callback warning (${frame.latestCtx?.clientName || frame.idKey}):`,
          err?.message || err
        );
      }
    }
  } else if ((frame.hasPendingProjectionCommit || frame.hasPendingDirectRecalc) && (frame.idKey || frame.latestCtx?.clientId)) {
    const directFlushRes = await scheduleOrRunInteractivePureRecalc({
      clientId: frame.latestCtx?.clientId || frame.idKey,
      clientName: frame.latestCtx?.clientName || "",
      dirtyDomains: frame.forceFullDirtyDomains
        ? undefined
        : frame.extraDirtyDomains.size > 0
          ? [...frame.extraDirtyDomains]
          : undefined,
      awaitRecalc: frame.awaitPureRelationalRecalc,
      forceBackgroundInTests: frame.forceBackgroundRecalcInTests,
    });
    for (const cb of frame.postFlushCallbacks) {
      try {
        await cb(directFlushRes);
      } catch (err) {
        console.warn(
          `[deferredCommitCoordinator] Post-flush callback warning (${frame.latestCtx?.clientName || frame.idKey}):`,
          err?.message || err
        );
      }
    }
  }

  return result;
}

/**
 * Attempts to fold a `commitDirectRelationalProjectionToEngine_` call into the
 * active `withDeferredClientCommit` frame for the same client.
 *
 * @param {Record<string, any> | null | undefined} ctx
 * @param {string[]} tabs
 * @param {Record<string, any>} [options={}]
 * @returns {{ captured: boolean, placeholderResult: Record<string, any> | null }}
 */
export function tryCaptureDeferredProjectionCommit_(ctx, tabs, options = {}) {
  if (options?._flushingDeferredCommit) {
    return { captured: false, placeholderResult: null };
  }
  const idKey = String(ctx?.clientId || "").trim().toLowerCase();
  const nameKey = String(ctx?.clientName || "").trim().toLowerCase();
  const frame = findActiveFrame_(idKey, nameKey);
  if (!frame) {
    return { captured: false, placeholderResult: null };
  }

  registerFrameAliases_(frame, idKey, nameKey);
  if (ctx?.clientName) {
    frame.latestCtx = { ...frame.latestCtx, ...ctx };
  } else if (ctx?.clientId && !frame.latestCtx?.clientId) {
    frame.latestCtx = { ...frame.latestCtx, clientId: ctx.clientId };
  }
  if (!ctx?._suppressBridgeOutbound) {
    frame.anyUnsuppressedBridgeOutbound = true;
  }
  for (const t of Array.isArray(tabs) ? tabs : []) {
    if (t) frame.tabs.add(t);
  }
  for (const t of Array.isArray(options?.notesChangedTabs) ? options.notesChangedTabs : []) {
    if (t) frame.notesChangedTabs.add(t);
  }
  for (const t of Array.isArray(options?.allowClearAllNotesTabs) ? options.allowClearAllNotesTabs : []) {
    if (t) frame.allowClearAllNotesTabs.add(t);
  }
  if (Array.isArray(options?.structuralRequests) && options.structuralRequests.length > 0) {
    frame.structuralRequests.push(...options.structuralRequests);
  }
  if (options?.sheetGidByTabName instanceof Map) {
    for (const [k, v] of options.sheetGidByTabName.entries()) {
      if (!PROTOTYPE_KEYS.has(String(k))) frame.sheetGidByTabName.set(k, v);
    }
  } else if (options?.sheetGidByTabName && typeof options.sheetGidByTabName === "object") {
    for (const [k, v] of Object.entries(options.sheetGidByTabName)) {
      if (!PROTOTYPE_KEYS.has(k)) frame.sheetGidByTabName.set(k, v);
    }
  }

  const hasEditedIds = Boolean(
    options?.editedJobId || (Array.isArray(options?.editedJobIds) && options.editedJobIds.length > 0)
  );
  if (options?.editedJobId) {
    frame.editedJobIds.add(String(options.editedJobId).trim());
  }
  if (Array.isArray(options?.editedJobIds)) {
    for (const jid of options.editedJobIds) {
      if (jid) frame.editedJobIds.add(String(jid).trim());
    }
  }

  const touchesJobTabs = (Array.isArray(tabs) ? tabs : []).some(
    (t) => t === "Confirmed" || t === "Pipeline"
  );
  if (touchesJobTabs && !options?.skipJobCustomFormulaSync) {
    frame.skipJobCustomFormulaSync = false;
    if (!options?.onlyCrossJobFormulas && !hasEditedIds) {
      frame.hasUnscopedJobFormulaSync = true;
    }
  }

  if (!options?.skipPureRelationalRecalc) frame.skipPureRelationalRecalc = false;
  if (!options?.skipComparisonRecompute) frame.skipComparisonRecompute = false;
  if (options?.deferComparisonRecompute === false) frame.deferComparisonRecompute = false;
  if (options?.awaitPureRelationalRecalc) frame.awaitPureRelationalRecalc = true;
  if (options?.forceBackgroundRecalcInTests) frame.forceBackgroundRecalcInTests = true;
  if (Array.isArray(options?.extraDirtyDomains)) {
    for (const d of options.extraDirtyDomains) {
      if (d) frame.extraDirtyDomains.add(String(d));
    }
  }
  if (options?.forceFullDirtyDomains) frame.forceFullDirtyDomains = true;
  frame.hasPendingProjectionCommit = true;

  return {
    captured: true,
    placeholderResult: {
      grids: {},
      inputsBundle: { outgoingItems: [] },
      phase9CalcMode: "pure_relational",
      counts: null,
      budgetResult: null,
      budgetRollups: null,
      commSyncDirtyDomains: [],
      commSyncOutboundTabs: [],
      didInvalidateCache: true,
      coalescedToOuterCommit: true,
    },
  };
}

/**
 * Registers a callback to execute immediately after the active
 * `withDeferredClientCommit` frame flushes its coalesced projection commit.
 * Returns `false` when no deferred commit frame is active.
 *
 * @param {Record<string, any> | string | null | undefined} ctxOrClientInfo
 * @param {(flushRes: any) => any} cb
 * @returns {boolean}
 */
export function registerDeferredPostFlushCallback(ctxOrClientInfo, cb) {
  if (typeof cb !== "function") return false;
  const ctx =
    typeof ctxOrClientInfo === "string"
      ? { clientName: ctxOrClientInfo }
      : ctxOrClientInfo && typeof ctxOrClientInfo === "object"
        ? ctxOrClientInfo
        : {};
  const idKey = String(ctx?.clientId || "").trim().toLowerCase();
  const nameKey = String(ctx?.clientName || "").trim().toLowerCase();
  const frame = findActiveFrame_(idKey, nameKey);
  if (!frame) return false;
  frame.postFlushCallbacks.push(cb);
  return true;
}

/**
 * Attempts to fold a `recalculateClientPureRelational({ persist: true })` call
 * into the active `withDeferredClientCommit` frame for the same client.
 *
 * @param {Object} params
 * @param {string} [params.clientId]
 * @param {string} [params.clientName]
 * @param {boolean} [params.persist]
 * @param {string[] | null} [params.dirtyDomains]
 * @param {boolean} [params._flushingDeferredCommit=false]
 * @returns {{ captured: boolean, placeholderResult: Record<string, any> | null }}
 */
export function tryCaptureDeferredPureRecalc_({
  clientId = "",
  clientName = "",
  persist = false,
  dirtyDomains = null,
  _flushingDeferredCommit = false,
}) {
  if (!persist || _flushingDeferredCommit) {
    return { captured: false, placeholderResult: null };
  }
  const idKey = String(clientId || "").trim().toLowerCase();
  const nameKey = String(clientName || "").trim().toLowerCase();
  const frame = findActiveFrame_(idKey, nameKey);
  if (!frame) {
    return { captured: false, placeholderResult: null };
  }
  registerFrameAliases_(frame, idKey, nameKey);
  frame.hasPendingDirectRecalc = true;
  frame.skipPureRelationalRecalc = false;
  if (Array.isArray(dirtyDomains) && dirtyDomains.length > 0) {
    for (const d of dirtyDomains) {
      if (d) frame.extraDirtyDomains.add(String(d));
    }
  } else {
    frame.forceFullDirtyDomains = true;
  }
  return {
    captured: true,
    placeholderResult: {
      ok: true,
      persisted: false,
      coalescedToOuterCommit: true,
      clientId,
      clientName: clientName || frame.latestCtx?.clientName || "",
      commSyncDirtyDomains: [],
    },
  };
}

/**
 * Runs derived-series persistence synchronously in automated tests (or when
 * `awaitRecalc: true`) and in the background via Vercel `waitUntil(...)` on
 * live interactive HTTP requests, serialized per client so rapid edits coalesce
 * cleanly without blocking the user's save response.
 *
 * @param {Object} params
 * @param {string} params.clientId
 * @param {string} [params.clientName=""]
 * @param {string[] | null | undefined} [params.dirtyDomains]
 * @param {boolean} [params.awaitRecalc=false]
 * @param {boolean} [params.forceBackgroundInTests=false]
 * @param {boolean} [params.skipCommissionsSync=false]
 * @param {((res: any) => Promise<void> | void) | null} [params.onPersisted=null]
 * @returns {Promise<{ deferred: boolean, result: any, promise?: Promise<any> }>}
 */
export async function scheduleOrRunInteractivePureRecalc({
  clientId,
  clientName = "",
  dirtyDomains = undefined,
  awaitRecalc = false,
  forceBackgroundInTests = false,
  skipCommissionsSync = false,
  onPersisted = null,
}) {
  const cid = String(clientId || "").trim();
  if (!cid) return { deferred: false, result: null };

  const runSync =
    Boolean(awaitRecalc) || (!forceBackgroundInTests && isSynchronousTestRecalcEnvironment());

  const execTask = async () => {
    const { recalculateClientPureRelational } = await import(
      "./calcEngine/pureRelationalCalcEngine.js"
    );
    const res = await recalculateClientPureRelational({
      clientId: cid,
      clientName,
      persist: true,
      ...(Array.isArray(dirtyDomains) && dirtyDomains.length > 0 ? { dirtyDomains } : {}),
      ...(skipCommissionsSync ? { skipCommissionsSync: true } : {}),
      _flushingDeferredCommit: true,
    });
    if (typeof onPersisted === "function") {
      try {
        await onPersisted(res);
      } catch (err) {
        console.warn(
          `[deferredCommitCoordinator] onPersisted callback warning (${clientName || cid}):`,
          err?.message || err
        );
      }
    }
    return res;
  };

  if (runSync) {
    const res = await execTask();
    return { deferred: false, result: res };
  }

  try {
    const { markClientRelationalInputsDirty } = await import(
      "./calcEngine/pureRelationalCalcEngine.js"
    );
    await markClientRelationalInputsDirty(cid);
  } catch { }

  const prev = _bgInteractiveRecalcByClient.get(cid);
  const bgPromise = (async () => {
    if (prev) await prev.catch(() => {});
    return await execTask();
  })().catch((err) => {
    console.warn(
      `[deferredCommitCoordinator] Background pure-relational recalc warning (${clientName || cid}):`,
      err?.message || err
    );
    return null;
  });

  _bgInteractiveRecalcByClient.set(cid, bgPromise);
  bgPromise.finally(() => {
    if (_bgInteractiveRecalcByClient.get(cid) === bgPromise) {
      _bgInteractiveRecalcByClient.delete(cid);
    }
  });
  try {
    waitUntil(bgPromise);
  } catch { }
  return { deferred: true, result: null, promise: bgPromise };
}

/**
 * Lightweight read-after-write freshness barrier for derived-statement SQL
 * readers (`preloadClientRelationalFinancialsBundle`, `nbToFindService`, etc.).
 * Zero-cost when clean; awaits any in-flight background recalculation or runs
 * a catch-up recalculation if `dirtySeq > cleanSeq`.
 *
 * @param {string} clientId
 * @param {string} [clientName=""]
 * @returns {Promise<boolean>}
 */
export async function ensureClientPureRelationalFreshForRead(clientId, clientName = "") {
  const cid = String(clientId || "").trim();
  if (!cid) return false;

  let waitedForInFlight = false;
  if (_bgInteractiveRecalcByClient.has(cid)) {
    await _bgInteractiveRecalcByClient.get(cid).catch(() => {});
    waitedForInFlight = true;
  }

  const {
    hasInFlightPersistRecalc,
    readCurrentRecalcSeqs_,
    recalculateClientPureRelational,
    _inFlightPersistRecalcByClient,
  } = await import("./calcEngine/pureRelationalCalcEngine.js");

  if (hasInFlightPersistRecalc(cid)) {
    const entry = _inFlightPersistRecalcByClient.get(cid);
    await (entry?.promise || entry)?.catch?.(() => {});
    waitedForInFlight = true;
  }

  const seqs = await readCurrentRecalcSeqs_(cid).catch(() => ({ dirtySeq: 0, cleanSeq: 0 }));
  const dirtySeq = Number(seqs?.dirtySeq || 0);
  const cleanSeq = Number(seqs?.cleanSeq || 0);
  if (dirtySeq > cleanSeq && (!isSynchronousTestRecalcEnvironment() || dirtySeq > 0)) {
    await recalculateClientPureRelational({
      clientId: cid,
      clientName,
      persist: true,
      _flushingDeferredCommit: true,
    }).catch(() => null);
    return true;
  }
  return waitedForInFlight;
}
