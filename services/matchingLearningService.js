// @ts-check
/**
 * ============================================================================
 * MATCHING & TRIAGE LEARNING SERVICE (`services/matchingLearningService.js`)
 * ============================================================================
 * Tenant-isolated repository, LRU cache, explicit rule CRUD, and historical
 * backfill miner for `public.pulse_matching_affinities` (Migration 0099).
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 18).
 * Always paginates `HIGH_VOLUME_TABLES` via `fetchAllPagedRows`.
 * ============================================================================
 */

import { fetchAllPagedRows, getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { checkMatchingLearningSchemaStatus } from "./matchingLearningSchemaStatus.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { createBoundedMap } from "../utils/boundedLruMap.js";
import {
  AFFINITY_KINDS,
  ALL_AFFINITY_KINDS,
  ALL_TARGET_KINDS,
  TARGET_KINDS,
  compileLearnedMatchingBundle,
  createEmptyLearnedMatchingBundle,
  deriveJobLearningTarget,
  deriveRecurringAlertIgnoreDescriptor,
  extractSupplierStemAndContext,
  isSmartMatchingEnabled,
  normalizeInvoiceLineStem,
  normalizeLearningPartyKey,
  normalizeSimpleKey,
  normalizeSupplierContextRuleKey,
} from "../utils/matchingLearningEngine.js";
import { scoreClientMatch_ } from "./nativeInvoiceAutomatorService.js";
import { isFuzzyMatch_ } from "./nativeExpenseAutomatorService.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/matchingLearningService.js must never run in browser code."
  );
}

const BUNDLE_CACHE_TTL_MS = 60_000;
const _bundleCache = createBoundedMap(120, {
  isExpired: (entry) => !entry || Date.now() - entry.ts >= BUNDLE_CACHE_TTL_MS,
});
const _upsertLocks = new Map();

function httpError_(msg, statusCode = 400) {
  return Object.assign(new Error(msg), { statusCode });
}

function withTupleLock_(lockKey, fn) {
  const prev = _upsertLocks.get(lockKey) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  _upsertLocks.set(lockKey, next);
  const cleanup = () => {
    if (_upsertLocks.get(lockKey) === next) _upsertLocks.delete(lockKey);
  };
  next.then(cleanup, cleanup);
  return next;
}

async function verifyOwnedTargetFks_(sb, clientId, { jobId, retainerSeriesId, outgoingItemId, strict = false }) {
  let outJobId = cleanUuidOrNull_(jobId);
  let outSeriesId = cleanUuidOrNull_(retainerSeriesId);
  let outItemId = cleanUuidOrNull_(outgoingItemId);
  if (outJobId) {
    const { data, error } = await sb.from("pulse_jobs").select("id").eq("id", outJobId).eq("client_id", clientId).maybeSingle();
    if (error || !data?.id) {
      if (strict) throw httpError_("Selected target job does not belong to this client.", 400);
      outJobId = null;
    }
  }
  if (outSeriesId) {
    const { data, error } = await sb.from("pulse_retainer_series").select("id").eq("id", outSeriesId).eq("client_id", clientId).maybeSingle();
    if (error || !data?.id) {
      if (strict) throw httpError_("Selected retainer series does not belong to this client.", 400);
      outSeriesId = null;
    }
  }
  if (outItemId) {
    const { data, error } = await sb.from("pulse_outgoing_items").select("id, section").eq("id", outItemId).eq("client_id", clientId).maybeSingle();
    if (error || !data?.id || String(data.section || "").trim().toLowerCase() !== "contractor") {
      if (strict) throw httpError_("Selected contractor does not belong to this client.", 400);
      outItemId = null;
    }
  }
  return { targetJobId: outJobId, targetRetainerSeriesId: outSeriesId, targetOutgoingItemId: outItemId };
}

const VALID_AFFINITY_KIND_SET = new Set(ALL_AFFINITY_KINDS);
const VALID_TARGET_KIND_SET = new Set(ALL_TARGET_KINDS);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRANSITION_IGNORE_RE = /transition issue|alert approach|fixed in dashboard|moved to/i;
const MAX_AFFINITIES_PER_CLIENT = 1000;

function cleanText_(val, maxLen = 200) {
  return String(sanitizeFormulaInput(String(val ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, maxLen)));
}

function cleanUuidOrNull_(val) {
  const s = String(val ?? "").trim();
  return UUID_RE.test(s) ? s : null;
}

/**
 * Invalidates the L1 matching learning bundle cache for one or all clients.
 * @param {string} [clientId=""]
 */
export function invalidateClientMatchingLearningCache(clientId = "") {
  if (!clientId) {
    _bundleCache.clear();
    return;
  }
  _bundleCache.delete(String(clientId));
}

/**
 * Loads and compiles a client's active matching affinities bundle (60s L1 cache).
 * Degrades gracefully when Migration 0099 is not yet applied or when
 * `tenant_key_info.automation_config.smartMatchingEnabled === false`.
 *
 * @param {any} supabase
 * @param {{ clientId?: string, tenantKeyInfo?: any, forceRefresh?: boolean }} [opts]
 */
export async function loadClientMatchingLearningBundle(
  supabase,
  { clientId = "", tenantKeyInfo = null, forceRefresh = false } = {}
) {
  const cid = String(clientId || "").trim();
  const adminSb = isSupabaseConfigured() ? getSupabaseAdmin() : null;
  const sb = supabase || adminSb;
  if (!sb || !cid) return createEmptyLearnedMatchingBundle(false);

  const isSharedClient = !supabase || (Boolean(adminSb) && supabase === adminSb);
  if (tenantKeyInfo && !isSmartMatchingEnabled(tenantKeyInfo)) {
    return createEmptyLearnedMatchingBundle(false);
  }

  // Only use shared module cache when caller uses the default admin client
  const canCache = isSharedClient && !forceRefresh;
  if (canCache) {
    const cached = _bundleCache.get(cid);
    if (cached && Date.now() - cached.ts < BUNDLE_CACHE_TTL_MS) {
      return cached.bundle;
    }
  }

  // Enforce tenant kill-switch even when callers omit `tenantKeyInfo`
  if (!tenantKeyInfo) {
    const tki = await loadTenantKeyInfo(cid, { includeConnectorState: false, supabase: sb }).catch(() => null);
    if (tki && !isSmartMatchingEnabled(tki)) {
      const disabledBundle = createEmptyLearnedMatchingBundle(false);
      if (isSharedClient) _bundleCache.set(cid, { ts: Date.now(), bundle: disabledBundle });
      return disabledBundle;
    }
  }

  const schema = await checkMatchingLearningSchemaStatus({ supabase: sb });
  if (!schema.affinitiesTableReady) {
    return createEmptyLearnedMatchingBundle(false);
  }

  const { data, error } = await fetchAllPagedRows((from, to) =>
    sb
      .from("pulse_matching_affinities")
      .select("*")
      .eq("client_id", cid)
      .eq("is_active", true)
      .order("last_matched_at", { ascending: false })
      .order("id", { ascending: true })
      .range(from, to)
  );

  if (error) {
    console.warn("[matchingLearningService] loadClientMatchingLearningBundle warning:", error.message);
    return createEmptyLearnedMatchingBundle(true);
  }

  const bundle = compileLearnedMatchingBundle(Array.isArray(data) ? data : [], { enabled: true });
  if (isSharedClient) {
    _bundleCache.set(cid, { ts: Date.now(), bundle });
  }
  return bundle;
}

/**
 * Lists all matching affinities (including paused/suppressed) for the management drawer,
 * enriched with computed `tier`, `netPositive`, and `consistency`.
 * @param {any} supabase
 * @param {string} clientId
 * @returns {Promise<{ schemaReady: boolean, affinities: any[], summaryCounts: Record<string, number> }>}
 */
export async function listClientMatchingAffinities(supabase, clientId) {
  const cid = String(clientId || "").trim();
  const emptyCounts = { total: 0, confirmed: 0, high: 0, emerging: 0, suppressed: 0, pinned: 0, paused: 0 };
  if (!supabase || !cid) {
    return { schemaReady: false, affinities: [], summaryCounts: emptyCounts };
  }
  const schema = await checkMatchingLearningSchemaStatus({ supabase });
  if (!schema.affinitiesTableReady) {
    return { schemaReady: false, affinities: [], summaryCounts: emptyCounts };
  }

  const { data, error } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_matching_affinities")
      .select("*")
      .eq("client_id", cid)
      .order("is_pinned", { ascending: false })
      .order("positive_count", { ascending: false })
      .order("last_matched_at", { ascending: false })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (error) {
    throw new Error(`Failed loading learned mappings: ${error.message}`);
  }

  const rawRows = Array.isArray(data) ? data : [];
  const activeBundle = compileLearnedMatchingBundle(
    rawRows.filter((r) => r?.is_active !== false),
    { enabled: true }
  );
  const compiledById = new Map();
  for (const r of activeBundle.rows) {
    if (r.id) compiledById.set(r.id, r);
  }

  const counts = { ...emptyCounts, total: rawRows.length };
  const affinities = rawRows.map((r) => {
    const comp = r.id ? compiledById.get(r.id) : null;
    const isActive = r.is_active !== false;
    const tier = !isActive ? "paused" : (comp?.tier || "emerging");
    if (!isActive) counts.paused += 1;
    else if (tier === "confirmed") counts.confirmed += 1;
    else if (tier === "high") counts.high += 1;
    else if (tier === "emerging") counts.emerging += 1;
    else if (tier === "suppressed") counts.suppressed += 1;
    if (r.is_pinned && isActive) counts.pinned += 1;

    return {
      id: r.id,
      client_id: r.client_id,
      affinity_kind: r.affinity_kind,
      source_key: r.source_key,
      source_display: r.source_display || r.source_key,
      context_key: r.context_key || "",
      context_display: r.context_display || "",
      target_kind: r.target_kind,
      target_key: r.target_key,
      target_display: r.target_display || r.target_key,
      target_job_id: r.target_job_id || null,
      target_retainer_series_id: r.target_retainer_series_id || null,
      target_outgoing_item_id: r.target_outgoing_item_id || null,
      target_client_name: r.target_client_name || "",
      target_series_name: r.target_series_name || "",
      positive_count: Math.max(0, Number(r.positive_count) || 0),
      negative_count: Math.max(0, Number(r.negative_count) || 0),
      net_positive: comp?.netPositive ?? 0,
      consistency: comp?.consistency ?? 0,
      tier,
      is_pinned: Boolean(r.is_pinned),
      is_active: isActive,
      origin: r.origin || "learned",
      metadata: r.metadata && typeof r.metadata === "object" ? r.metadata : {},
      created_by: r.created_by || "",
      updated_by: r.updated_by || "",
      first_seen_at: r.first_seen_at || r.created_at || null,
      last_matched_at: r.last_matched_at || r.updated_at || null,
    };
  });

  return { schemaReady: true, affinities, summaryCounts: counts };
}

/**
 * Inserts or increments a single `(client_id, affinity_kind, source_key, context_key, target_kind, target_key)`
 * affinity tuple safely.
 *
 * @param {any} supabase
 * @param {any} obs
 * @returns {Promise<{ ok: boolean, skipped?: boolean, reason?: string, row?: any }>}
 */
export async function upsertMatchingAffinityObservation(supabase, obs) {
  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  const clientId = cleanUuidOrNull_(obs?.clientId);
  if (!sb || !clientId) return { ok: false, skipped: true, reason: "missing_client" };

  const schema = await checkMatchingLearningSchemaStatus({ supabase: sb });
  if (!schema.affinitiesTableReady) {
    return { ok: false, skipped: true, reason: "schema_not_ready" };
  }

  const affinityKind = String(obs?.affinityKind || "").trim();
  const targetKind = String(obs?.targetKind || "").trim();
  const sourceKey = String(obs?.sourceKey || "").trim().slice(0, 140);
  const contextKey = String(obs?.contextKey || "").trim().slice(0, 140);
  const targetKey = String(obs?.targetKey || "").trim().slice(0, 160);
  if (!VALID_AFFINITY_KIND_SET.has(/** @type {any} */ (affinityKind)) || !VALID_TARGET_KIND_SET.has(/** @type {any} */ (targetKind)) || !sourceKey || !targetKey) {
    return { ok: false, skipped: true, reason: "invalid_tuple" };
  }

  const deltaPos = Math.max(0, Number(obs?.deltaPositive ?? 1) || 0);
  const deltaNeg = Math.max(0, Number(obs?.deltaNegative ?? 0) || 0);
  const pinExplicit = Boolean(obs?.pinExplicit);
  const userEmail = cleanText_(obs?.userEmail || "", 160);
  const nowIso = new Date().toISOString();

  const lockKey = `${clientId}||${affinityKind}||${sourceKey}||${contextKey}||${targetKind}||${targetKey}`;
  return withTupleLock_(lockKey, async () => {
    const ownedFks = await verifyOwnedTargetFks_(sb, clientId, {
      jobId: obs?.targetJobId,
      retainerSeriesId: obs?.targetRetainerSeriesId,
      outgoingItemId: obs?.targetOutgoingItemId,
      strict: false,
    });
    const docIdRaw = String(obs?.docId || "").trim().slice(0, 120);
    const dirTag = deltaNeg > 0 && deltaPos === 0 ? "-" : "+";
    const docToken = docIdRaw ? `${dirTag}:${docIdRaw}` : "";

    const runOnce = async (allowRetry) => {
      const { data: existing, error: selErr } = await sb
        .from("pulse_matching_affinities")
        .select("*")
        .eq("client_id", clientId)
        .eq("affinity_kind", affinityKind)
        .eq("source_key", sourceKey)
        .eq("context_key", contextKey)
        .eq("target_kind", targetKind)
        .eq("target_key", targetKey)
        .maybeSingle();

      if (selErr) {
        console.warn("[matchingLearningService] upsert lookup warning:", selErr.message);
        return { ok: false, skipped: true, reason: selErr.message };
      }

      if (existing?.id) {
        const prevMeta = existing.metadata && typeof existing.metadata === "object" ? existing.metadata : {};
        const prevDocKeys = Array.isArray(prevMeta.recentDocKeys) ? prevMeta.recentDocKeys.map(String) : [];
        const isDuplicateDoc = Boolean(docToken && prevDocKeys.includes(docToken));
        const effDeltaPos = isDuplicateDoc ? 0 : deltaPos;
        const effDeltaNeg = isDuplicateDoc ? 0 : deltaNeg;
        if (isDuplicateDoc && (!pinExplicit || existing.is_pinned)) {
          return { ok: true, skipped: true, reason: "duplicate_doc_id", row: existing };
        }
        const nextDocKeys = docToken && !isDuplicateDoc ? [...prevDocKeys, docToken].slice(-50) : prevDocKeys;
        const nextPos = Math.max(0, (Number(existing.positive_count) || 0) + effDeltaPos);
        const nextNeg = Math.max(0, (Number(existing.negative_count) || 0) + effDeltaNeg);
        const nextMeta = {
          ...prevMeta,
          ...(obs?.metadataPatch && typeof obs.metadataPatch === "object" ? obs.metadataPatch : {}),
          ...(nextDocKeys.length > 0 ? { recentDocKeys: nextDocKeys } : {}),
        };
        const shouldUnpin =
          effDeltaNeg > 0 &&
          !pinExplicit &&
          (existing.origin !== "explicit_rule" || (nextNeg >= 2 && nextNeg > nextPos));
        const nextPinned = pinExplicit ? true : shouldUnpin ? false : Boolean(existing.is_pinned);
        const patch = {
          positive_count: nextPos,
          negative_count: nextNeg,
          is_pinned: nextPinned,
          is_active: pinExplicit ? true : existing.is_active,
          source_display: cleanText_(obs?.sourceDisplay || existing.source_display || sourceKey, 160),
          context_display: cleanText_(obs?.contextDisplay || existing.context_display || contextKey, 160),
          target_display: cleanText_(obs?.targetDisplay || existing.target_display || targetKey, 200),
          target_job_id: ownedFks.targetJobId || existing.target_job_id || null,
          target_retainer_series_id: ownedFks.targetRetainerSeriesId || existing.target_retainer_series_id || null,
          target_outgoing_item_id: ownedFks.targetOutgoingItemId || existing.target_outgoing_item_id || null,
          target_client_name: cleanText_(obs?.targetClientName || existing.target_client_name || "", 160),
          target_series_name: cleanText_(obs?.targetSeriesName || existing.target_series_name || "", 160),
          metadata: nextMeta,
          updated_by: userEmail || existing.updated_by || "",
          last_matched_at: effDeltaPos > 0 || pinExplicit ? nowIso : existing.last_matched_at,
          updated_at: nowIso,
        };
        const { data: updated, error: updErr } = await sb
          .from("pulse_matching_affinities")
          .update(patch)
          .eq("id", existing.id)
          .eq("client_id", clientId)
          .select("*")
          .single();
        if (updErr) {
          console.warn("[matchingLearningService] upsert update warning:", updErr.message);
          return { ok: false, skipped: true, reason: updErr.message };
        }
        invalidateClientMatchingLearningCache(clientId);
        return { ok: true, row: updated };
      }

      if (deltaPos === 0 && !pinExplicit) {
        return { ok: true, skipped: true, reason: "no_existing_row_for_negative" };
      }

      const origin =
        obs?.origin === "explicit_rule" || obs?.origin === "backfill"
          ? obs.origin
          : "learned";
      const initMeta = {
        ...(obs?.metadataPatch && typeof obs.metadataPatch === "object" ? obs.metadataPatch : {}),
        ...(docToken ? { recentDocKeys: [docToken] } : {}),
      };

      const insertRow = {
        client_id: clientId,
        client_name: cleanText_(obs?.clientName || "", 160),
        affinity_kind: affinityKind,
        source_key: sourceKey,
        source_display: cleanText_(obs?.sourceDisplay || sourceKey, 160),
        context_key: contextKey,
        context_display: cleanText_(obs?.contextDisplay || contextKey, 160),
        target_kind: targetKind,
        target_key: targetKey,
        target_display: cleanText_(obs?.targetDisplay || targetKey, 200),
        target_job_id: ownedFks.targetJobId,
        target_retainer_series_id: ownedFks.targetRetainerSeriesId,
        target_outgoing_item_id: ownedFks.targetOutgoingItemId,
        target_client_name: cleanText_(obs?.targetClientName || "", 160),
        target_series_name: cleanText_(obs?.targetSeriesName || "", 160),
        positive_count: Math.max(pinExplicit ? 1 : 0, deltaPos),
        negative_count: deltaNeg,
        is_pinned: pinExplicit,
        is_active: true,
        origin,
        metadata: initMeta,
        created_by: userEmail,
        updated_by: userEmail,
        first_seen_at: nowIso,
        last_matched_at: nowIso,
        created_at: nowIso,
        updated_at: nowIso,
      };

      const { data: created, error: insErr } = await sb
        .from("pulse_matching_affinities")
        .insert(insertRow)
        .select("*")
        .single();
      if (insErr) {
        if (allowRetry && (insErr.code === "23505" || /duplicate key|unique constraint/i.test(String(insErr.message || "")))) {
          return runOnce(false);
        }
        console.warn("[matchingLearningService] upsert insert warning:", insErr.message);
        return { ok: false, skipped: true, reason: insErr.message };
      }
      invalidateClientMatchingLearningCache(clientId);
      return { ok: true, row: created };
    };

    return runOnce(true);
  });
}

/**
 * Saves an explicit pinned mapping rule created from the Learned Mappings drawer.
 * @param {any} supabase
 * @param {{ clientId: string, clientName: string }} ctx
 * @param {any} payload
 * @param {{ userEmail?: string }} [opts]
 */
export async function saveExplicitMatchingAffinityRule(supabase, ctx, payload, { userEmail = "" } = {}) {
  if (!supabase || !ctx?.clientId) throw httpError_("Client context is required.", 400);
  const schema = await checkMatchingLearningSchemaStatus({ supabase, forceRefresh: true });
  if (!schema.affinitiesTableReady) {
    throw httpError_("Learned mappings storage is not yet available.", 503);
  }

  const affinityKind = String(payload?.affinity_kind || payload?.affinityKind || "").trim();
  if (!VALID_AFFINITY_KIND_SET.has(/** @type {any} */ (affinityKind))) {
    throw httpError_("Select a valid mapping type.", 400);
  }

  const sourceDisplay = cleanText_(payload?.source_display || payload?.sourceDisplay || "", 160);
  const rawTargetDisplay = cleanText_(payload?.target_display || payload?.targetDisplay || "", 200);
  const contextDisplay = cleanText_(payload?.context_display || payload?.contextDisplay || "", 120);
  if (!sourceDisplay) throw httpError_("Source name is required.", 400);

  let sourceKey = normalizeLearningPartyKey(sourceDisplay);
  if (!sourceKey) throw httpError_("Please enter a valid source name.", 400);
  let contextKey = "";
  let targetKind = String(payload?.target_kind || payload?.targetKind || "").trim();
  let targetKey = "";
  let targetClientName = cleanText_(payload?.target_client_name || payload?.targetClientName || "", 160);
  let targetSeriesName = cleanText_(payload?.target_series_name || payload?.targetSeriesName || "", 160);
  let targetDisplay = rawTargetDisplay;
  if (!targetDisplay && targetClientName && targetSeriesName) {
    targetDisplay = `${targetClientName} | ${targetSeriesName}`;
  }
  if (!targetDisplay) throw httpError_("Target value is required.", 400);

  const ownedFks = await verifyOwnedTargetFks_(supabase, ctx.clientId, {
    jobId: payload?.target_job_id || payload?.targetJobId,
    retainerSeriesId: payload?.target_retainer_series_id || payload?.targetRetainerSeriesId,
    outgoingItemId: payload?.target_outgoing_item_id || payload?.targetOutgoingItemId,
    strict: true,
  });
  const { targetJobId, targetRetainerSeriesId, targetOutgoingItemId } = ownedFks;
  let metadataPatch = {};

  if (affinityKind === AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT) {
    targetKind = TARGET_KINDS.PULSE_CLIENT;
    const targetNorm = normalizeLearningPartyKey(targetDisplay);
    if (!targetNorm) throw httpError_("Please enter a valid client name.", 400);
    targetKey = targetNorm;
    targetClientName = targetDisplay;
    contextKey = "";
  } else if (affinityKind === AFFINITY_KINDS.SUPPLIER_TO_CONTRACTOR) {
    targetKind = TARGET_KINDS.OUTGOING_CONTRACTOR;
    if (targetOutgoingItemId) {
      targetKey = `contractor:${targetOutgoingItemId}`;
    } else {
      const contractorNorm = normalizeLearningPartyKey(targetDisplay);
      if (!contractorNorm) throw httpError_("Please enter a valid contractor name.", 400);
      targetKey = `contractor_name:${contractorNorm}`;
    }
    contextKey = "";
  } else if (affinityKind === AFFINITY_KINDS.SUPPLIER_TO_DESTINATION) {
    targetKind = TARGET_KINDS.EXPENSE_DESTINATION;
    const lowerT = targetDisplay.toLowerCase();
    const isOut = lowerT === "outgoings_contractor" || lowerT.includes("outgoing") || lowerT.includes("contractor");
    targetKey = isOut ? "outgoings_contractor" : "confirmed_job";
    targetDisplay = isOut ? "Monthly contractors" : "Confirmed jobs";
    contextKey = "";
  } else if (affinityKind === AFFINITY_KINDS.SUPPLIER_TO_JOB_TARGET || affinityKind === AFFINITY_KINDS.SUPPLIER_PHRASE_TO_TARGET) {
    if (!targetKind || !VALID_TARGET_KIND_SET.has(/** @type {any} */ (targetKind))) {
      targetKind = targetRetainerSeriesId
        ? TARGET_KINDS.RETAINER_SERIES
        : targetOutgoingItemId
          ? TARGET_KINDS.OUTGOING_CONTRACTOR
          : targetJobId
            ? TARGET_KINDS.PULSE_CLIENT_JOB
            : TARGET_KINDS.PULSE_CLIENT_JOB;
    }
    if (affinityKind === AFFINITY_KINDS.SUPPLIER_PHRASE_TO_TARGET) {
      contextKey = normalizeSupplierContextRuleKey(contextDisplay);
      if (!contextKey) throw httpError_("Please enter a distinguishing supplier phrase or project code.", 400);
    } else {
      contextKey = "";
    }
    if (targetKind === TARGET_KINDS.OUTGOING_CONTRACTOR) {
      if (targetOutgoingItemId) {
        targetKey = `contractor:${targetOutgoingItemId}`;
      } else {
        const contractorNorm = normalizeLearningPartyKey(targetDisplay);
        if (!contractorNorm) throw httpError_("Please enter a valid contractor name.", 400);
        targetKey = `contractor_name:${contractorNorm}`;
      }
    } else if (targetKind === TARGET_KINDS.RETAINER_SERIES && targetRetainerSeriesId) {
      targetKey = `retainer_series:${targetRetainerSeriesId}`;
    } else if (targetKind === TARGET_KINDS.PULSE_CLIENT_JOB && targetJobId) {
      targetKey = `job:${targetJobId}`;
    } else {
      const parts = targetDisplay.split("|").map((p) => p.trim()).filter(Boolean);
      const effClient = targetClientName || (parts.length >= 2 ? parts[0] : "");
      const effSeries = targetSeriesName || (parts.length >= 2 ? parts.slice(1).join(" | ") : targetDisplay);
      const cNorm = normalizeLearningPartyKey(effClient);
      const sNorm = normalizeSimpleKey(effSeries, 80);
      if (effClient && !cNorm) throw httpError_("Please enter a valid client name.", 400);
      if (!sNorm) throw httpError_("Please enter a valid job or series name.", 400);
      if (targetKind === TARGET_KINDS.VAR_RETAINER_SERIES) targetKey = `var_series:${cNorm}||${sNorm}`;
      else if (targetKind === TARGET_KINDS.RETAINER_SERIES) targetKey = `retainer_name:${cNorm}||${sNorm}`;
      else targetKey = `job_name:${cNorm}||${sNorm}`;
      targetClientName = effClient;
      targetSeriesName = effSeries;
      targetDisplay = effClient && effSeries ? `${effClient} | ${effSeries}` : effSeries;
    }
  } else if (affinityKind === AFFINITY_KINDS.INVOICE_LINE_TO_TARGET) {
    contextKey = normalizeInvoiceLineStem(contextDisplay);
    if (!contextKey) throw httpError_("Line description phrase is required for line-item mappings.", 400);
    if (!targetKind || !VALID_TARGET_KIND_SET.has(/** @type {any} */ (targetKind))) targetKind = TARGET_KINDS.PULSE_CLIENT_JOB;
    const parts = targetDisplay.split("|").map((p) => p.trim()).filter(Boolean);
    const effClient = targetClientName || (parts.length >= 2 ? parts[0] : "");
    const effSeries = targetSeriesName || (parts.length >= 2 ? parts.slice(1).join(" | ") : targetDisplay);
    if (targetJobId) {
      targetKey = `job:${targetJobId}`;
    } else if (targetRetainerSeriesId) {
      targetKey = `retainer_series:${targetRetainerSeriesId}`;
    } else {
      const cNorm = normalizeLearningPartyKey(effClient);
      const sNorm = normalizeSimpleKey(effSeries, 80);
      if (effClient && !cNorm) throw httpError_("Please enter a valid client name.", 400);
      if (!sNorm) throw httpError_("Please enter a valid job or series name.", 400);
      if (targetKind === TARGET_KINDS.VAR_RETAINER_SERIES) targetKey = `var_series:${cNorm}||${sNorm}`;
      else if (targetKind === TARGET_KINDS.RETAINER_SERIES) targetKey = `retainer_name:${cNorm}||${sNorm}`;
      else targetKey = `job_name:${cNorm}||${sNorm}`;
    }
    targetClientName = effClient;
    targetSeriesName = effSeries;
    targetDisplay = effClient && effSeries ? `${effClient} | ${effSeries}` : effSeries;
  } else if (affinityKind === AFFINITY_KINDS.PARTY_VAT_DEFAULT) {
    const scope = String(payload?.party_scope || payload?.partyScope || "exp_supplier").trim() === "inv_contact" ? "inv_contact" : "exp_supplier";
    const partyNorm = normalizeLearningPartyKey(sourceDisplay);
    if (!partyNorm) throw httpError_("Please enter a valid supplier or contact name.", 400);
    sourceKey = `${scope}:${partyNorm}`;
    targetKind = TARGET_KINDS.VAT_APPLICABLE;
    const vatLower = String(targetDisplay).trim().toLowerCase();
    if (vatLower !== "yes" && vatLower !== "no") {
      throw httpError_("VAT applicable must be Yes or No.", 400);
    }
    targetKey = vatLower;
    targetDisplay = vatLower === "yes" ? "Yes" : "No";
    contextKey = "";
  } else if (affinityKind === AFFINITY_KINDS.RECURRING_ALERT_IGNORE) {
    const ignoreScope = String(payload?.ignore_scope || payload?.ignoreScope || "crm_pipe").trim();
    const prefix = ignoreScope === "crm_conf" ? "crm_conf" : ignoreScope === "inv_draft_contact" ? "inv_draft_contact" : "crm_pipe";
    const partyNorm = normalizeLearningPartyKey(sourceDisplay);
    if (!partyNorm) throw httpError_("Please enter a valid client or contact name.", 400);
    sourceKey = `${prefix}:${partyNorm}`;
    if (contextDisplay && prefix !== "inv_draft_contact") {
      const jobContextNorm = normalizeSimpleKey(contextDisplay, 80);
      if (!jobContextNorm) throw httpError_("Please enter a valid job name.", 400);
      contextKey = `job:${jobContextNorm}`;
    } else {
      contextKey = "";
    }
    targetKind = TARGET_KINDS.IGNORE_POLICY;
    targetKey = "auto_ignore";
    metadataPatch = { ignoreReason: cleanText_(targetDisplay, 200) };
  }

  if (!sourceKey || !targetKey) {
    throw httpError_("Could not normalize mapping source or target.", 400);
  }

  // Enforce per-client cap only on net-new tuples so updating/pinning existing rows stays allowed
  const { data: existingTuple } = await supabase
    .from("pulse_matching_affinities")
    .select("id")
    .eq("client_id", ctx.clientId)
    .eq("affinity_kind", affinityKind)
    .eq("source_key", sourceKey)
    .eq("context_key", contextKey)
    .eq("target_kind", targetKind)
    .eq("target_key", targetKey)
    .maybeSingle();
  if (!existingTuple?.id) {
    const { count: existingCount, error: cntErr } = await supabase
      .from("pulse_matching_affinities")
      .select("id", { count: "exact", head: true })
      .eq("client_id", ctx.clientId);
    if (!cntErr && Number(existingCount || 0) >= MAX_AFFINITIES_PER_CLIENT) {
      throw httpError_(`Maximum of ${MAX_AFFINITIES_PER_CLIENT} learned mappings reached for this client.`, 400);
    }
  }

  const res = await upsertMatchingAffinityObservation(supabase, {
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    affinityKind,
    sourceKey,
    sourceDisplay,
    contextKey,
    contextDisplay,
    targetKind,
    targetKey,
    targetDisplay,
    targetJobId,
    targetRetainerSeriesId,
    targetOutgoingItemId,
    targetClientName,
    targetSeriesName,
    deltaPositive: 1,
    deltaNegative: 0,
    pinExplicit: payload?.is_pinned !== false && payload?.isPinned !== false,
    origin: "explicit_rule",
    userEmail,
    metadataPatch,
  });

  if (!res.ok) throw new Error(res.reason || "Could not save mapping rule.");
  return res.row;
}

/**
 * Updates `is_active` and/or `is_pinned` on an affinity row owned by `ctx.clientId`.
 * @param {any} supabase
 * @param {{ clientId: string }} ctx
 * @param {string} id
 * @param {{ isActive?: boolean, isPinned?: boolean, userEmail?: string }} patch
 */
export async function setMatchingAffinityState(supabase, ctx, id, { isActive, isPinned, userEmail = "" } = {}) {
  const cleanId = cleanUuidOrNull_(id);
  if (!supabase || !ctx?.clientId || !cleanId) throw httpError_("Valid mapping ID is required.", 400);
  const updateObj = {
    updated_by: cleanText_(userEmail, 160),
    updated_at: new Date().toISOString(),
  };
  if (typeof isActive === "boolean") updateObj.is_active = isActive;
  if (typeof isPinned === "boolean") updateObj.is_pinned = isPinned;

  const { data, error } = await supabase
    .from("pulse_matching_affinities")
    .update(updateObj)
    .eq("id", cleanId)
    .eq("client_id", ctx.clientId)
    .select("*")
    .maybeSingle();
  if (error) throw new Error(`Failed updating learned mapping: ${error.message}`);
  if (!data?.id) throw httpError_("Learned mapping not found.", 404);
  invalidateClientMatchingLearningCache(ctx.clientId);
  return data;
}

/**
 * Deletes an affinity row owned by `ctx.clientId`.
 * @param {any} supabase
 * @param {{ clientId: string }} ctx
 * @param {string} id
 */
export async function deleteMatchingAffinity(supabase, ctx, id) {
  const cleanId = cleanUuidOrNull_(id);
  if (!supabase || !ctx?.clientId || !cleanId) throw httpError_("Valid mapping ID is required.", 400);
  const { error } = await supabase
    .from("pulse_matching_affinities")
    .delete()
    .eq("id", cleanId)
    .eq("client_id", ctx.clientId);
  if (error) throw new Error(`Failed deleting learned mapping: ${error.message}`);
  invalidateClientMatchingLearningCache(ctx.clientId);
  return { deleted: true, id: cleanId };
}

function accumulateSeedRow_(bucketMap, row) {
  if (!row.source_key || !row.target_key) return;
  const k = `${row.affinity_kind}||${row.source_key}||${row.context_key || ""}||${row.target_kind}||${row.target_key}`;
  if (!bucketMap.has(k)) {
    bucketMap.set(k, { ...row, positive_count: 1 });
  } else {
    bucketMap.get(k).positive_count += 1;
  }
}

/**
 * Read-only historical miner: scans existing linked invoices, direct costs,
 * Outgoings contractor entries, and repeat non-transition ignored alerts for one tenant.
 * @param {any} supabase
 * @param {{ clientId: string, clientName: string }} opts
 */
export async function computeHistoricalMatchingAffinitiesForClient(supabase, { clientId, clientName }) {
  const cid = String(clientId || "").trim();
  if (!supabase || !cid) return { candidates: [], stats: {} };

  const [jobsRes, jobInvsRes, acctInvsRes, outItemsRes, ceRes, jobExpsRes, acctCostsRes, alertsRes] =
    await Promise.all([
      fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_jobs")
          .select("id, client_id, tab_type, customer_name, job_name, job_type, retainer_series_id, uneven_split, vat_applicable")
          .eq("client_id", cid)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_job_invoices")
          .select("id, client_id, job_id, accounting_invoice_id, invoice_ref, amount, is_placeholder, accounting_line_ids")
          .eq("client_id", cid)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        supabase
          .from("accounting_invoices")
          .select("id, client_id, invoice_number, contact_name, sub_total, tax_total, currency_code, currency_rate, status, record_kind, line_items")
          .eq("client_id", cid)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_outgoing_items")
          .select("id, client_id, section, name, vat_applicable")
          .eq("client_id", cid)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_contractor_entries")
          .select("id, client_id, outgoing_item_id, accounting_direct_cost_id, external_app_id, amount, description")
          .eq("client_id", cid)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_job_expenses")
          .select("id, client_id, job_id, accounting_direct_cost_id, external_app_id, amount, description, vat_applicable, is_placeholder")
          .eq("client_id", cid)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        supabase
          .from("accounting_direct_costs")
          .select("id, client_id, external_id, supplier_name, description, reference, account_name, net_amount, vat_amount, currency_code, currency_rate")
          .eq("client_id", cid)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_alerts")
          .select("id, client_id, alert_type, status, ignore_reason, alert_summary, payload, history")
          .eq("client_id", cid)
          .eq("status", "ignored")
          .order("id", { ascending: true })
          .range(from, to)
      ),
    ]);

  const qErr = jobsRes?.error || jobInvsRes?.error || acctInvsRes?.error || outItemsRes?.error || ceRes?.error || jobExpsRes?.error || acctCostsRes?.error || alertsRes?.error;
  if (qErr) throw new Error(`Backfill query failed: ${qErr.message || qErr}`);

  const jobs = Array.isArray(jobsRes?.data) ? jobsRes.data : [];
  const jobInvs = Array.isArray(jobInvsRes?.data) ? jobInvsRes.data : [];
  const acctInvs = Array.isArray(acctInvsRes?.data) ? acctInvsRes.data : [];
  const outItems = Array.isArray(outItemsRes?.data) ? outItemsRes.data : [];
  const contractorEntries = Array.isArray(ceRes?.data) ? ceRes.data : [];
  const jobExps = Array.isArray(jobExpsRes?.data) ? jobExpsRes.data : [];
  const acctCosts = Array.isArray(acctCostsRes?.data) ? acctCostsRes.data : [];
  const ignoredAlerts = Array.isArray(alertsRes?.data) ? alertsRes.data : [];

  const jobById = new Map(jobs.map((j) => [j.id, j]));
  const outById = new Map(outItems.map((o) => [o.id, o]));
  const acctInvById = new Map(acctInvs.map((i) => [i.id, i]));
  const acctInvByRef = new Map();
  for (const ai of acctInvs) {
    if (ai.record_kind && ai.record_kind !== "invoice" && ai.record_kind !== "credit_note") continue;
    const key = String(ai.invoice_number || "").trim().toUpperCase();
    if (key && !acctInvByRef.has(key)) acctInvByRef.set(key, ai);
  }
  const costById = new Map(acctCosts.map((c) => [c.id, c]));
  const costByExt = new Map();
  for (const dc of acctCosts) {
    const key = String(dc.external_id || "").trim();
    if (key && !costByExt.has(key)) costByExt.set(key, dc);
  }

  const bucket = new Map();
  const invVatTracker = new Map();
  const expVatTracker = new Map();
  const seenInvVatDocIds = new Set();
  const seenExpVatDocIds = new Set();

  // 1. Invoices: client aliases (A), split/line stems (D1), contact VAT defaults (D2)
  for (const ji of jobInvs) {
    if (ji.is_placeholder) continue;
    const ref = String(ji.invoice_ref || "").trim();
    if (!ref || /place-inv|manual-inv/i.test(ref)) continue;
    const job = jobById.get(ji.job_id);
    if (!job || job.tab_type !== "confirmed") continue;
    const ai = (ji.accounting_invoice_id && acctInvById.get(ji.accounting_invoice_id)) || acctInvByRef.get(ref.toUpperCase());
    if (!ai) continue;

    const contactName = String(ai.contact_name || "").trim();
    const customerName = String(job.customer_name || "").trim();
    const srcKey = normalizeLearningPartyKey(contactName);
    const tgtKey = normalizeLearningPartyKey(customerName);
    if (srcKey && tgtKey && scoreClientMatch_(contactName, customerName).score === 0) {
      accumulateSeedRow_(bucket, {
        client_id: cid,
        client_name: clientName,
        affinity_kind: AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT,
        source_key: srcKey,
        source_display: contactName,
        context_key: "",
        context_display: "",
        target_kind: TARGET_KINDS.PULSE_CLIENT,
        target_key: tgtKey,
        target_display: customerName,
        target_job_id: null,
        target_retainer_series_id: null,
        target_outgoing_item_id: null,
        target_client_name: customerName,
        target_series_name: "",
        origin: "backfill",
      });
    }

    if (srcKey && Math.abs(Number(ai.sub_total) || 0) > 0.01 && !seenInvVatDocIds.has(ai.id)) {
      seenInvVatDocIds.add(ai.id);
      const vatYes = Math.abs(Number(ai.tax_total) || 0) > 0.01 ? "yes" : "no";
      if (!invVatTracker.has(srcKey)) invVatTracker.set(srcKey, { display: contactName, yes: 0, no: 0 });
      invVatTracker.get(srcKey)[vatYes] += 1;
    }

    // D1: Mine explicitly line-allocated invoice lines
    const lineIds = Array.isArray(ji.accounting_line_ids) ? ji.accounting_line_ids.map(String) : [];
    if (lineIds.length > 0 && srcKey) {
      let rawLines = ai.line_items;
      if (typeof rawLines === "string") {
        try { rawLines = JSON.parse(rawLines); } catch { rawLines = []; }
      }
      if (Array.isArray(rawLines)) {
        const idSet = new Set(lineIds);
        const jobTarget = deriveJobLearningTarget(job);
        if (jobTarget) {
          for (const li of rawLines) {
            const lid = String(li?.lineId ?? li?.id ?? li?.LineItemID ?? "").trim();
            if (!lid || !idSet.has(lid)) continue;
            const desc = String(li?.description ?? li?.d ?? li?.Description ?? "").trim();
            const stem = normalizeInvoiceLineStem(desc);
            if (!stem || stem.length < 4) continue;
            accumulateSeedRow_(bucket, {
              client_id: cid,
              client_name: clientName,
              affinity_kind: AFFINITY_KINDS.INVOICE_LINE_TO_TARGET,
              source_key: srcKey,
              source_display: contactName,
              context_key: stem,
              context_display: stem,
              target_kind: jobTarget.targetKind,
              target_key: jobTarget.targetKey,
              target_display: jobTarget.targetDisplay,
              target_job_id: jobTarget.targetJobId,
              target_retainer_series_id: jobTarget.targetRetainerSeriesId,
              target_outgoing_item_id: null,
              target_client_name: jobTarget.targetClientName,
              target_series_name: jobTarget.targetSeriesName,
              origin: "backfill",
            });
          }
        }
      }
    }
  }

  // 2. Outgoings contractor entries: destination, contractor aliases (B), phrases (C), VAT (D2)
  for (const ce of contractorEntries) {
    const ext = String(ce.external_app_id || "").trim();
    if (!ext || /place-|manual-|unrecon-gap/i.test(ext)) continue;
    const outIt = outById.get(ce.outgoing_item_id);
    if (!outIt || String(outIt.section || "").trim().toLowerCase() !== "contractor") continue;
    const dc = (ce.accounting_direct_cost_id && costById.get(ce.accounting_direct_cost_id)) || costByExt.get(ext.replace(/-(?:P1|bal)$/i, ""));
    if (!dc) continue;

    const feat = extractSupplierStemAndContext(dc.supplier_name, dc.description, dc.reference);
    if (!feat.supplierKey) continue;

    accumulateSeedRow_(bucket, {
      client_id: cid,
      client_name: clientName,
      affinity_kind: AFFINITY_KINDS.SUPPLIER_TO_DESTINATION,
      source_key: feat.supplierKey,
      source_display: feat.supplierDisplay,
      context_key: "",
      context_display: "",
      target_kind: TARGET_KINDS.EXPENSE_DESTINATION,
      target_key: "outgoings_contractor",
      target_display: "Outgoings contractors",
      target_job_id: null,
      target_retainer_series_id: null,
      target_outgoing_item_id: null,
      target_client_name: "",
      target_series_name: "",
      origin: "backfill",
    });

    const rawMatchText = `${dc.supplier_name || ""} ${dc.description || ""}`.trim();
    if (!isFuzzyMatch_(rawMatchText, String(outIt.name || "").trim().toLowerCase())) {
      accumulateSeedRow_(bucket, {
        client_id: cid,
        client_name: clientName,
        affinity_kind: AFFINITY_KINDS.SUPPLIER_TO_CONTRACTOR,
        source_key: feat.supplierKey,
        source_display: feat.supplierDisplay,
        context_key: "",
        context_display: "",
        target_kind: TARGET_KINDS.OUTGOING_CONTRACTOR,
        target_key: `contractor:${outIt.id}`,
        target_display: String(outIt.name || "Contractor"),
        target_job_id: null,
        target_retainer_series_id: null,
        target_outgoing_item_id: outIt.id,
        target_client_name: "",
        target_series_name: String(outIt.name || ""),
        origin: "backfill",
      });
    }

    for (const ctxEntry of feat.allContextKeys.slice(0, 2)) {
      accumulateSeedRow_(bucket, {
        client_id: cid,
        client_name: clientName,
        affinity_kind: AFFINITY_KINDS.SUPPLIER_PHRASE_TO_TARGET,
        source_key: feat.supplierKey,
        source_display: feat.supplierDisplay,
        context_key: ctxEntry.key,
        context_display: ctxEntry.display,
        target_kind: TARGET_KINDS.OUTGOING_CONTRACTOR,
        target_key: `contractor:${outIt.id}`,
        target_display: String(outIt.name || "Contractor"),
        target_job_id: null,
        target_retainer_series_id: null,
        target_outgoing_item_id: outIt.id,
        target_client_name: "",
        target_series_name: String(outIt.name || ""),
        origin: "backfill",
      });
    }

    if (Math.abs(Number(dc.net_amount) || 0) > 0.01 && !seenExpVatDocIds.has(dc.id)) {
      seenExpVatDocIds.add(dc.id);
      const vatYes = Math.abs(Number(dc.vat_amount) || 0) > 0.01 ? "yes" : "no";
      if (!expVatTracker.has(feat.supplierKey)) expVatTracker.set(feat.supplierKey, { display: feat.supplierDisplay, yes: 0, no: 0 });
      expVatTracker.get(feat.supplierKey)[vatYes] += 1;
    }
  }

  // 3. Job direct costs: destination, supplier->job/series (C), phrase->job/series (C), VAT (D2)
  for (const je of jobExps) {
    if (je.is_placeholder) continue;
    const ext = String(je.external_app_id || "").trim();
    if (!ext || /place-|manual-|unrecon-gap/i.test(ext)) continue;
    const job = jobById.get(je.job_id);
    if (!job || job.tab_type !== "confirmed") continue;
    const dc = (je.accounting_direct_cost_id && costById.get(je.accounting_direct_cost_id)) || costByExt.get(ext.replace(/-(?:P1|bal)$/i, ""));
    if (!dc) continue;

    const feat = extractSupplierStemAndContext(dc.supplier_name, dc.description, dc.reference);
    if (!feat.supplierKey) continue;
    const jobTarget = deriveJobLearningTarget(job);
    if (!jobTarget) continue;

    accumulateSeedRow_(bucket, {
      client_id: cid,
      client_name: clientName,
      affinity_kind: AFFINITY_KINDS.SUPPLIER_TO_DESTINATION,
      source_key: feat.supplierKey,
      source_display: feat.supplierDisplay,
      context_key: "",
      context_display: "",
      target_kind: TARGET_KINDS.EXPENSE_DESTINATION,
      target_key: "confirmed_job",
      target_display: "Confirmed jobs",
      target_job_id: null,
      target_retainer_series_id: null,
      target_outgoing_item_id: null,
      target_client_name: "",
      target_series_name: "",
      origin: "backfill",
    });

    accumulateSeedRow_(bucket, {
      client_id: cid,
      client_name: clientName,
      affinity_kind: AFFINITY_KINDS.SUPPLIER_TO_JOB_TARGET,
      source_key: feat.supplierKey,
      source_display: feat.supplierDisplay,
      context_key: "",
      context_display: "",
      target_kind: jobTarget.targetKind,
      target_key: jobTarget.targetKey,
      target_display: jobTarget.targetDisplay,
      target_job_id: jobTarget.targetJobId,
      target_retainer_series_id: jobTarget.targetRetainerSeriesId,
      target_outgoing_item_id: null,
      target_client_name: jobTarget.targetClientName,
      target_series_name: jobTarget.targetSeriesName,
      origin: "backfill",
    });

    for (const ctxEntry of feat.allContextKeys.slice(0, 3)) {
      accumulateSeedRow_(bucket, {
        client_id: cid,
        client_name: clientName,
        affinity_kind: AFFINITY_KINDS.SUPPLIER_PHRASE_TO_TARGET,
        source_key: feat.supplierKey,
        source_display: feat.supplierDisplay,
        context_key: ctxEntry.key,
        context_display: ctxEntry.display,
        target_kind: jobTarget.targetKind,
        target_key: jobTarget.targetKey,
        target_display: jobTarget.targetDisplay,
        target_job_id: jobTarget.targetJobId,
        target_retainer_series_id: jobTarget.targetRetainerSeriesId,
        target_outgoing_item_id: null,
        target_client_name: jobTarget.targetClientName,
        target_series_name: jobTarget.targetSeriesName,
        origin: "backfill",
      });
    }

    if (Math.abs(Number(dc.net_amount) || 0) > 0.01 && !seenExpVatDocIds.has(dc.id)) {
      seenExpVatDocIds.add(dc.id);
      const vatYes = Math.abs(Number(dc.vat_amount) || 0) > 0.01 ? "yes" : "no";
      if (!expVatTracker.has(feat.supplierKey)) expVatTracker.set(feat.supplierKey, { display: feat.supplierDisplay, yes: 0, no: 0 });
      expVatTracker.get(feat.supplierKey)[vatYes] += 1;
    }
  }

  // 4. Emit D2 VAT defaults only where strongly consistent (>= 2 samples, >= 95% same VAT setting)
  const emitVat = (tracker, scope) => {
    for (const [partyKey, stats] of tracker.entries()) {
      const total = stats.yes + stats.no;
      if (total < 2) continue;
      if (stats.no / total >= 0.95) {
        bucket.set(`${AFFINITY_KINDS.PARTY_VAT_DEFAULT}||${scope}:${partyKey}||||${TARGET_KINDS.VAT_APPLICABLE}||no`, {
          client_id: cid,
          client_name: clientName,
          affinity_kind: AFFINITY_KINDS.PARTY_VAT_DEFAULT,
          source_key: `${scope}:${partyKey}`,
          source_display: stats.display,
          context_key: "",
          context_display: "",
          target_kind: TARGET_KINDS.VAT_APPLICABLE,
          target_key: "no",
          target_display: "No",
          target_job_id: null,
          target_retainer_series_id: null,
          target_outgoing_item_id: null,
          target_client_name: "",
          target_series_name: "",
          positive_count: stats.no,
          origin: "backfill",
        });
      }
    }
  };
  emitVat(invVatTracker, "inv_contact");
  emitVat(expVatTracker, "exp_supplier");

  // 5. D3: Recurring non-transition ignored CRM/draft-invoice alerts (skip auto-ignored rows)
  for (const al of ignoredAlerts) {
    const reason = String(al.ignore_reason || "").trim();
    if (!reason || TRANSITION_IGNORE_RE.test(reason) || reason.startsWith("[Auto-ignored by learned rule]")) continue;
    const hist = Array.isArray(al.history) ? al.history : [];
    if (hist.some((h) => h && (h.event === "auto_ignored_learned_rule" || h.event === "auto_ignored_by_learned_rule"))) continue;
    const p = al.payload && typeof al.payload === "object" ? al.payload : {};
    const desc = deriveRecurringAlertIgnoreDescriptor({
      alertType: al.alert_type,
      subType: p.subType || al.alert_summary?.subType || "",
      summary: p.summary || al.alert_summary || {},
      data: p.data || {},
      crmEndClient: p.crmEndClient || "",
      crmJobName: p.crmJobName || "",
    });
    if (!desc) continue;
    accumulateSeedRow_(bucket, {
      client_id: cid,
      client_name: clientName,
      affinity_kind: AFFINITY_KINDS.RECURRING_ALERT_IGNORE,
      source_key: desc.sourceKey,
      source_display: desc.sourceDisplay,
      context_key: desc.contextKey,
      context_display: desc.contextDisplay,
      target_kind: TARGET_KINDS.IGNORE_POLICY,
      target_key: "auto_ignore",
      target_display: cleanText_(reason, 200),
      target_job_id: null,
      target_retainer_series_id: null,
      target_outgoing_item_id: null,
      target_client_name: "",
      target_series_name: "",
      metadata: { ignoreReason: cleanText_(reason, 200) },
      origin: "backfill",
    });
  }

  const candidates = [...bucket.values()];
  const previewBundle = compileLearnedMatchingBundle(
    candidates.map((c) => ({ ...c, is_active: true, is_pinned: false, negative_count: 0 })),
    { enabled: true }
  );
  const byKind = Object.create(null);
  const byTier = { confirmed: 0, high: 0, emerging: 0, suppressed: 0 };
  for (const r of previewBundle.rows) {
    byKind[r.affinity_kind] = (byKind[r.affinity_kind] || 0) + 1;
    byTier[r.tier] = (byTier[r.tier] || 0) + 1;
  }

  return {
    candidates,
    stats: {
      totalCandidates: candidates.length,
      byKind,
      byTier,
    },
  };
}

/**
 * Seeds `pulse_matching_affinities` from historical linked records for a client.
 * Defaults to `dryRun: true`. Never overwrites existing `explicit_rule` / pinned entries.
 * @param {any} supabase
 * @param {{ clientId?: string, clientName?: string, dryRun?: boolean, replaceUnpinnedBackfill?: boolean, userEmail?: string }} [opts]
 */
export async function seedClientMatchingAffinitiesFromHistory(
  supabase,
  { clientId = "", clientName = "", dryRun = true, replaceUnpinnedBackfill = false, userEmail = "system:backfill" } = {}
) {
  const { candidates, stats } = await computeHistoricalMatchingAffinitiesForClient(supabase, {
    clientId,
    clientName,
  });

  if (dryRun || (candidates.length === 0 && !replaceUnpinnedBackfill)) {
    return { applied: !dryRun && candidates.length === 0, dryRun: Boolean(dryRun), upsertedCount: 0, skippedExisting: 0, deletedStaleBackfill: 0, stats, candidates };
  }

  const schema = await checkMatchingLearningSchemaStatus({ supabase, forceRefresh: true });
  if (!schema.affinitiesTableReady) {
    throw new Error("Migration 0099 (pulse_matching_affinities) must be applied before seeding.");
  }

  let deletedStaleBackfill = 0;
  if (replaceUnpinnedBackfill) {
    const { data: deletedRows, error: delErr } = await supabase
      .from("pulse_matching_affinities")
      .delete()
      .eq("client_id", clientId)
      .eq("origin", "backfill")
      .eq("is_pinned", false)
      .eq("negative_count", 0)
      .select("id");
    if (delErr) throw new Error(`Failed clearing stale backfill rows: ${delErr.message}`);
    deletedStaleBackfill = Array.isArray(deletedRows) ? deletedRows.length : 0;
  }

  if (candidates.length === 0) {
    invalidateClientMatchingLearningCache(clientId);
    return { applied: true, dryRun: false, upsertedCount: 0, skippedExisting: 0, deletedStaleBackfill, stats };
  }

  const { data: existingRows, error: exErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_matching_affinities")
      .select("id, affinity_kind, source_key, context_key, target_kind, target_key, origin, is_pinned, positive_count")
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (exErr) throw new Error(`Failed reading existing affinities: ${exErr.message}`);
  const existingMap = new Map();
  for (const r of existingRows || []) {
    const k = `${r.affinity_kind}||${r.source_key}||${r.context_key || ""}||${r.target_kind}||${r.target_key}`;
    existingMap.set(k, r);
  }

  const nowIso = new Date().toISOString();
  const toInsert = [];
  let skippedExisting = 0;

  for (const c of candidates) {
    const k = `${c.affinity_kind}||${c.source_key}||${c.context_key || ""}||${c.target_kind}||${c.target_key}`;
    if (existingMap.has(k)) {
      skippedExisting += 1;
      continue;
    }
    toInsert.push({
      client_id: clientId,
      client_name: cleanText_(clientName, 160),
      affinity_kind: c.affinity_kind,
      source_key: c.source_key,
      source_display: cleanText_(c.source_display, 160),
      context_key: c.context_key || "",
      context_display: cleanText_(c.context_display || "", 160),
      target_kind: c.target_kind,
      target_key: c.target_key,
      target_display: cleanText_(c.target_display, 200),
      target_job_id: cleanUuidOrNull_(c.target_job_id),
      target_retainer_series_id: cleanUuidOrNull_(c.target_retainer_series_id),
      target_outgoing_item_id: cleanUuidOrNull_(c.target_outgoing_item_id),
      target_client_name: cleanText_(c.target_client_name || "", 160),
      target_series_name: cleanText_(c.target_series_name || "", 160),
      positive_count: Math.max(1, Number(c.positive_count) || 1),
      negative_count: 0,
      is_pinned: false,
      is_active: true,
      origin: "backfill",
      metadata: c.metadata && typeof c.metadata === "object" ? c.metadata : {},
      created_by: cleanText_(userEmail, 160),
      updated_by: cleanText_(userEmail, 160),
      first_seen_at: nowIso,
      last_matched_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
    });
  }

  for (let i = 0; i < toInsert.length; i += 200) {
    const chunk = toInsert.slice(i, i + 200);
    const { error: insErr } = await supabase
      .from("pulse_matching_affinities")
      .upsert(chunk, {
        onConflict: "client_id,affinity_kind,source_key,context_key,target_kind,target_key",
        ignoreDuplicates: true,
      });
    if (insErr) throw new Error(`Failed inserting backfilled affinities: ${insErr.message}`);
  }

  invalidateClientMatchingLearningCache(clientId);
  return { applied: true, dryRun: false, upsertedCount: toInsert.length, skippedExisting, deletedStaleBackfill, stats };
}
