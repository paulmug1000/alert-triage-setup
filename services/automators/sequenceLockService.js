/**
 * ============================================================================
 * PULSE PHASE 11 STAGE 2: RELATIONAL AUTOMATOR SEQUENCE LOCKS
 * ============================================================================
 * Replaces legacy `DataChgAlert!B4:I4` lock cells with relational state stored
 * inside `sync_schedules.flags.sequence_locks`:
 *   {
 *     invoice:   { locked: boolean, locked_at: string },
 *     outgoings: { locked: boolean, locked_at: string },
 *     expense:   { locked: boolean, locked_at: string },
 *     crm:       { locked: boolean, locked_at: string },
 *   }
 * Preserves verbatim stale-timeout detection (10m) and auto-clear (30m)
 * plus 6m dispatch-recovery lease semantics.
 * ============================================================================
 */

import { getSupabaseAdmin } from "../supabaseClient.js";
import { redisClient, ensureRedisConnected } from "../redisClient.js";
import crypto from "node:crypto";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/automators/sequenceLockService.js is server-only.");
}

export const SEQUENCE_LOCK_DOMAINS = Object.freeze(["invoice", "outgoings", "expense", "crm"]);
export const SEQUENCE_LOCK_STALE_MS = 10 * 60 * 1000;
export const SEQUENCE_LOCK_FORCE_CLEAR_MS = 30 * 60 * 1000;
export const SEQUENCE_LOCK_DISPATCH_LEASE_MS = 360_000;

const VALID_ROLLING_HISTORY_DOMAINS = ["invoice", "crm", "expense"];
const _clientScheduleMutationQueues = new Map();
const _activeSeqLockTokens = new Map();
const SEQ_LOCK_REDIS_PREFIX = "pulse:seq_lock:";

function seqLockRedisKey_(ctxOrClient, domain) {
  const raw =
    typeof ctxOrClient === "object"
      ? String(ctxOrClient?.clientId || ctxOrClient?.id || ctxOrClient?.clientName || ctxOrClient?.client_name || "")
      : String(ctxOrClient || "");
  const norm = raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  return norm ? `${SEQ_LOCK_REDIS_PREFIX}${norm}:${domain}` : null;
}

async function enqueueClientScheduleMutation_(ctxOrClient, fn) {
  const clientId = typeof ctxOrClient === "object" ? ctxOrClient?.clientId || ctxOrClient?.id || null : null;
  const clientName =
    typeof ctxOrClient === "string"
      ? ctxOrClient.trim()
      : String(ctxOrClient?.clientName || ctxOrClient?.client_name || "").trim();
  const queueKey = String(clientId || clientName || "_global");
  const prev = _clientScheduleMutationQueues.get(queueKey) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => fn());
  const tracked = next.finally(() => {
    if (_clientScheduleMutationQueues.get(queueKey) === tracked) {
      _clientScheduleMutationQueues.delete(queueKey);
    }
  });
  _clientScheduleMutationQueues.set(queueKey, tracked);
  return next;
}

const LOCK_META_BY_DOMAIN = Object.freeze({
  invoice: { category: "INVOICES", label: "Invoice Sequence" },
  outgoings: { category: null, label: "Outgoings Sequence" },
  expense: { category: "EXPENSES", label: "Expenses Sequence" },
  crm: { category: "CRM", label: "CRM Sequence" },
});

function toIsoSafe_(nowDate) {
  if (nowDate instanceof Date && !Number.isNaN(nowDate.getTime())) {
    return nowDate.toISOString();
  }
  if (nowDate) {
    const parsed = new Date(nowDate);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

export function parseSequenceLockTimestampMs(rawTs) {
  if (!rawTs) return NaN;
  if (typeof rawTs === "number" && rawTs > 20000 && rawTs < 100000) {
    const epochMs = Date.UTC(1899, 11, 30);
    return epochMs + Math.round(rawTs * 86400 * 1000);
  }
  if (rawTs instanceof Date) {
    return rawTs.getTime();
  }
  const str = String(rawTs).trim();
  if (!str) return NaN;
  const d = new Date(str);
  if (Number.isNaN(d.getTime())) return NaN;
  const yr = d.getUTCFullYear();
  if (yr < 2020 || yr > 2050) return NaN;
  return d.getTime();
}

export function readSequenceLocksFromFlags(flags) {
  const src = flags?.sequence_locks && typeof flags.sequence_locks === "object" ? flags.sequence_locks : {};
  const normSlot = (slot) => ({
    locked: Boolean(slot && (slot.locked === true || String(slot.locked || "").trim().toUpperCase() === "YES")),
    locked_at: slot?.locked_at ? String(slot.locked_at) : "",
  });
  return {
    invoice: normSlot(src.invoice),
    outgoings: normSlot(src.outgoings),
    expense: normSlot(src.expense),
    crm: normSlot(src.crm),
  };
}

export function buildLegacyGasLocksRowFromFlags(flags) {
  const locks = readSequenceLocksFromFlags(flags);
  return [
    locks.invoice.locked ? "YES" : "NO",
    locks.invoice.locked_at || "",
    locks.outgoings.locked ? "YES" : "NO",
    locks.outgoings.locked_at || "",
    locks.expense.locked ? "YES" : "NO",
    locks.expense.locked_at || "",
    locks.crm.locked ? "YES" : "NO",
    locks.crm.locked_at || "",
  ];
}

export function evaluateRelationalSequenceLocks(
  flags,
  {
    nowMs = Date.now(),
    staleMs = SEQUENCE_LOCK_STALE_MS,
    forceClearMs = SEQUENCE_LOCK_FORCE_CLEAR_MS,
  } = {}
) {
  const locks = readSequenceLocksFromFlags(flags);
  const forceClearedDomains = [];

  const evalDomain = (domain) => {
    const slot = locks[domain];
    if (!slot || !slot.locked) return { locked: false };
    const tsMs = parseSequenceLockTimestampMs(slot.locked_at);
    if (Number.isFinite(tsMs)) {
      const ageMs = nowMs - tsMs;
      if (ageMs > staleMs) {
        const meta = LOCK_META_BY_DOMAIN[domain] || { category: domain.toUpperCase(), label: `${domain} Sequence` };
        const startedIso = new Date(tsMs).toISOString();
        const staleTimeout = {
          category: meta.category,
          label: meta.label,
          startedAt: startedIso,
          summary: `Error: ${meta.label} Timeout`,
          errorText: `${meta.label} - Execution timed out or terminated unexpectedly (exceeded execution lease).`,
        };
        if (ageMs > forceClearMs) {
          forceClearedDomains.push(domain);
        }
        return { locked: false, staleTimeout };
      }
    }
    return {
      locked: true,
      lockedAt: slot.locked_at || "",
      message: `The ${domain} automation sequence is currently running for this client.`,
    };
  };

  return {
    invoice: evalDomain("invoice"),
    outgoings: evalDomain("outgoings"),
    expense: evalDomain("expense"),
    crm: evalDomain("crm"),
    forceClearedDomains,
  };
}

async function resolveScheduleRow_(supabase, ctxOrClient) {
  if (!supabase || !ctxOrClient) return null;
  const clientId = typeof ctxOrClient === "object" ? ctxOrClient.clientId || ctxOrClient.id || null : null;
  const clientName =
    typeof ctxOrClient === "string"
      ? ctxOrClient.trim()
      : String(ctxOrClient.clientName || ctxOrClient.client_name || "").trim();

  if (clientId) {
    const { data, error } = await supabase
      .from("sync_schedules")
      .select("id, client_id, client_name, flags")
      .eq("client_id", clientId)
      .maybeSingle();
    if (!error && data) return data;
  }
  if (clientName) {
    const { data, error } = await supabase
      .from("sync_schedules")
      .select("id, client_id, client_name, flags")
      .eq("client_name", clientName)
      .maybeSingle();
    if (!error && data) return data;
  }
  return null;
}

export async function readRelationalSequenceLocksForClient(
  ctxOrClient,
  { supabase = null, nowMs = Date.now(), autoForceClear = true } = {}
) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) {
    return {
      invoice: { locked: false },
      outgoings: { locked: false },
      expense: { locked: false },
      crm: { locked: false },
      forceClearedDomains: [],
    };
  }
  const row = await resolveScheduleRow_(sb, ctxOrClient);
  if (!row) {
    return {
      invoice: { locked: false },
      outgoings: { locked: false },
      expense: { locked: false },
      crm: { locked: false },
      forceClearedDomains: [],
    };
  }
  const evalRes = evaluateRelationalSequenceLocks(row.flags || {}, { nowMs });
  if (autoForceClear && evalRes.forceClearedDomains.length > 0 && row.id) {
    const existingFlags = row.flags && typeof row.flags === "object" ? row.flags : {};
    const nextLocks = readSequenceLocksFromFlags(existingFlags);
    for (const dom of evalRes.forceClearedDomains) {
      nextLocks[dom] = { locked: false, locked_at: "" };
    }
    try {
      const { error } = await sb
        .from("sync_schedules")
        .update({
          flags: { ...existingFlags, sequence_locks: nextLocks },
          updated_at: new Date(nowMs).toISOString(),
        })
        .eq("id", row.id);
      if (error) {
        console.warn("[sequenceLockService] Auto force-clear update warning:", error.message);
      }
    } catch (_) { }
  }
  return evalRes;
}

async function updateSequenceLockSlot_(ctxOrClient, domain, slotVal, { supabase = null, nowDate = new Date() } = {}) {
  if (!SEQUENCE_LOCK_DOMAINS.includes(domain)) return { ok: false, reason: "invalid_domain" };
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return { ok: false, reason: "no_supabase" };

  return enqueueClientScheduleMutation_(ctxOrClient, async () => {
    const row = await resolveScheduleRow_(sb, ctxOrClient);
    const nowIso = toIsoSafe_(nowDate);
    const rowFilterCol = row?.id ? "id" : row?.client_id ? "client_id" : row?.client_name ? "client_name" : null;
    if (rowFilterCol) {
      const existingFlags = row.flags && typeof row.flags === "object" ? row.flags : {};
      const nextLocks = readSequenceLocksFromFlags(existingFlags);
      nextLocks[domain] = slotVal;
      const { error } = await sb
        .from("sync_schedules")
        .update({
          flags: { ...existingFlags, sequence_locks: nextLocks },
          updated_at: nowIso,
        })
        .eq(rowFilterCol, row[rowFilterCol]);
      if (error) {
        console.warn(`[sequenceLockService] update failed (${domain}): ${error.message}`);
        return { ok: false, reason: error.message };
      }
      return { ok: true };
    }

    const clientId = typeof ctxOrClient === "object" ? ctxOrClient.clientId || ctxOrClient.id || null : null;
    const clientName =
      typeof ctxOrClient === "string"
        ? ctxOrClient.trim()
        : String(ctxOrClient?.clientName || ctxOrClient?.client_name || "").trim();
    if (!clientName) return { ok: false, reason: "missing_client_name" };

    const nextLocks = readSequenceLocksFromFlags({});
    nextLocks[domain] = slotVal;
    const { error: upErr } = await sb.from("sync_schedules").upsert(
      {
        ...(clientId ? { client_id: clientId } : {}),
        client_name: clientName,
        automation_enabled: true,
        flags: { sequence_locks: nextLocks },
        updated_at: nowIso,
      },
      { onConflict: "client_name" }
    );
    if (upErr) {
      console.warn(`[sequenceLockService] upsert failed (${domain}): ${upErr.message}`);
      return { ok: false, reason: upErr.message };
    }
    return { ok: true };
  });
}

export async function persistRollingExecHistory(
  ctxOrClient,
  domain,
  historyJson,
  { supabase = null, nowDate = new Date() } = {}
) {
  if (!VALID_ROLLING_HISTORY_DOMAINS.includes(domain)) return { ok: false, reason: "invalid_domain" };
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return { ok: false, reason: "no_supabase" };

  return enqueueClientScheduleMutation_(ctxOrClient, async () => {
    const row = await resolveScheduleRow_(sb, ctxOrClient);
    const nowIso = toIsoSafe_(nowDate);
    const serialized = typeof historyJson === "string" ? historyJson : JSON.stringify(historyJson || {});
    const rowFilterCol = row?.id ? "id" : row?.client_id ? "client_id" : row?.client_name ? "client_name" : null;
    if (rowFilterCol) {
      const existingFlags = row.flags && typeof row.flags === "object" ? row.flags : {};
      const prevHist =
        existingFlags.rolling_exec_history && typeof existingFlags.rolling_exec_history === "object"
          ? existingFlags.rolling_exec_history
          : {};
      const { error } = await sb
        .from("sync_schedules")
        .update({
          flags: {
            ...existingFlags,
            rolling_exec_history: {
              ...prevHist,
              [domain]: serialized,
            },
          },
          updated_at: nowIso,
        })
        .eq(rowFilterCol, row[rowFilterCol]);
      if (error) {
        console.warn(`[sequenceLockService] rolling history update failed (${domain}): ${error.message}`);
        return { ok: false, reason: error.message };
      }
      return { ok: true };
    }

    const clientId = typeof ctxOrClient === "object" ? ctxOrClient.clientId || ctxOrClient.id || null : null;
    const clientName =
      typeof ctxOrClient === "string"
        ? ctxOrClient.trim()
        : String(ctxOrClient?.clientName || ctxOrClient?.client_name || "").trim();
    if (!clientName) return { ok: false, reason: "missing_client_name" };

    const { error: upErr } = await sb.from("sync_schedules").upsert(
      {
        ...(clientId ? { client_id: clientId } : {}),
        client_name: clientName,
        automation_enabled: true,
        flags: {
          rolling_exec_history: { [domain]: serialized },
        },
        updated_at: nowIso,
      },
      { onConflict: "client_name" }
    );
    if (upErr) {
      console.warn(`[sequenceLockService] rolling history upsert failed (${domain}): ${upErr.message}`);
      return { ok: false, reason: upErr.message };
    }
    return { ok: true };
  });
}

export async function acquireSequenceLock(ctxOrClient, domain, nowDate = new Date(), opts = {}) {
  if (!SEQUENCE_LOCK_DOMAINS.includes(domain)) return { ok: false, reason: "invalid_domain" };
  const nowMs = (() => {
    const t = new Date(toIsoSafe_(nowDate)).getTime();
    return Number.isFinite(t) ? t : Date.now();
  })();
  const sb = opts?.supabase || getSupabaseAdmin();
  const rKey = seqLockRedisKey_(ctxOrClient, domain);
  const candidateToken = crypto.randomUUID();
  let rToken = candidateToken;
  let acquiredRedis = false;

  if (rKey) {
    try {
      if (!redisClient?.isOpen) {
        await ensureRedisConnected(300).catch(() => false);
      }
      if (redisClient?.isOpen) {
        const ttlSecs = Math.max(60, Math.ceil(SEQUENCE_LOCK_STALE_MS / 1000));
        const res = opts?.force
          ? await redisClient.set(rKey, candidateToken, { EX: ttlSecs })
          : await redisClient.set(rKey, candidateToken, { NX: true, EX: ttlSecs });
        if (res !== "OK") {
          return { ok: false, alreadyLocked: true, reason: "already_locked" };
        }
        rToken = candidateToken;
        acquiredRedis = true;
      }
    } catch { }
  }

  try {
    if (sb && !opts?.force) {
      const existingRow = await resolveScheduleRow_(sb, ctxOrClient);
      if (existingRow) {
        const evaluated = evaluateRelationalSequenceLocks(existingRow.flags || {}, { nowMs });
        if (evaluated?.[domain]?.locked) {
          if (acquiredRedis && rKey && rToken && redisClient?.isOpen) {
            try {
              const cur = await redisClient.get(rKey);
              if (cur === rToken) await redisClient.del(rKey);
            } catch { }
          }
          return {
            ok: false,
            alreadyLocked: true,
            reason: "already_locked",
            lockedAt: evaluated[domain].lockedAt || "",
          };
        }
      }
    }

    const res = await updateSequenceLockSlot_(
      ctxOrClient,
      domain,
      { locked: true, locked_at: toIsoSafe_(nowDate), lock_token: rToken },
      { ...opts, nowDate }
    );
    if (res?.ok && sb && !opts?.force && !acquiredRedis) {
      const verifyRow = await resolveScheduleRow_(sb, ctxOrClient);
      const verifyToken = verifyRow?.flags?.sequence_locks?.[domain]?.lock_token || "";
      if (verifyToken && verifyToken !== rToken) {
        return { ok: false, alreadyLocked: true, reason: "already_locked" };
      }
    }
    if (res?.ok && rKey && rToken) {
      _activeSeqLockTokens.set(rKey, rToken);
    } else if (!res?.ok && acquiredRedis && rKey && rToken && redisClient?.isOpen) {
      try {
        const cur = await redisClient.get(rKey);
        if (cur === rToken) await redisClient.del(rKey);
      } catch { }
    }
    return res?.ok ? { ...res, lockToken: rToken } : res;
  } catch (err) {
    if (acquiredRedis && rKey && rToken && redisClient?.isOpen) {
      try {
        const cur = await redisClient.get(rKey);
        if (cur === rToken) await redisClient.del(rKey);
      } catch { }
    }
    throw err;
  }
}

export async function releaseSequenceLock(ctxOrClient, domain, nowDate = new Date(), opts = {}) {
  const rKey = seqLockRedisKey_(ctxOrClient, domain);
  const expectedToken = opts?.lockToken ? String(opts.lockToken) : (rKey ? _activeSeqLockTokens.get(rKey) || "" : "");
  const sb = opts?.supabase || getSupabaseAdmin();
  if (sb && expectedToken && !opts?.force) {
    const existingRow = await resolveScheduleRow_(sb, ctxOrClient);
    const storedToken = existingRow?.flags?.sequence_locks?.[domain]?.lock_token || "";
    if (storedToken && storedToken !== expectedToken) {
      return { ok: false, reason: "not_lock_owner" };
    }
  }
  const res = await updateSequenceLockSlot_(
    ctxOrClient,
    domain,
    { locked: false, locked_at: "" },
    { ...opts, nowDate }
  );
  if (rKey) {
    const heldToken = expectedToken || _activeSeqLockTokens.get(rKey) || null;
    if (_activeSeqLockTokens.get(rKey) === heldToken) _activeSeqLockTokens.delete(rKey);
    try {
      if (!redisClient?.isOpen) {
        await ensureRedisConnected(250).catch(() => false);
      }
      if (redisClient?.isOpen) {
        if (heldToken) {
          const cur = await redisClient.get(rKey);
          if (cur === heldToken) await redisClient.del(rKey);
        } else if (opts?.force) {
          await redisClient.del(rKey);
        }
      }
    } catch { }
  }
  return res;
}
