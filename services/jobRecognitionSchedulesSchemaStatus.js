// @ts-check
/**
 * ============================================================================
 * JOB RECOGNITION SCHEDULES SCHEMA STATUS & PRE-0075 FALLBACK HELPERS
 * (`services/jobRecognitionSchedulesSchemaStatus.js`)
 * ============================================================================
 * Lazily probes Migration 0075 (`pulse_job_recognition_schedules`,
 * `pulse_jobs.recognition_mode`, `pulse_jobs.direct_cost_phasing_mode`) with a
 * 60-second cache TTL so Next.js deploys safely before or after SQL execution.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15). Zero `sheetsClient` imports.
 * ============================================================================
 */

import { fetchAllPagedRows, getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/jobRecognitionSchedulesSchemaStatus.js must never run in browser code."
  );
}

const CACHE_TTL_MS = 60_000;

let _schemaCache = {
  expiresAt: 0,
  value: /** @type {any} */ (null),
};

export function invalidateJobRecognitionSchedulesSchemaStatusCache() {
  _schemaCache = { expiresAt: 0, value: null };
}

export function isMissingJobRecognitionSchedulesSchemaError(err) {
  const code = String(err?.code || "").trim().toUpperCase();
  const msg = String(err?.message || err || "").toLowerCase();
  if (code === "42P01" || code === "42703" || code === "PGRST204" || code === "PGRST205") {
    return true;
  }
  return (
    msg.includes("pulse_job_recognition_schedules") ||
    msg.includes("recognition_mode") ||
    msg.includes("direct_cost_phasing_mode")
  );
}

/**
 * @param {{ supabase?: any, bypassCache?: boolean }} [opts]
 */
export async function checkJobRecognitionSchedulesSchemaStatus(opts = {}) {
  const { supabase = null, bypassCache = false } = opts || {};
  const sb = supabase || getSupabaseAdmin();
  if (!sb || !isSupabaseConfigured()) {
    return {
      configured: false,
      schemaReady: false,
      schedulesTableReady: false,
      jobsModeColsReady: false,
    };
  }
  if (!bypassCache && _schemaCache.value && Date.now() < _schemaCache.expiresAt) {
    return _schemaCache.value;
  }

  const probe = async (table, col) => {
    try {
      const { error } = await sb.from(table).select(col).limit(1);
      if (!error) return true;
      return !isMissingJobRecognitionSchedulesSchemaError(error);
    } catch {
      return false;
    }
  };

  const [schedulesTableReady, jobsModeColsReady] = await Promise.all([
    probe("pulse_job_recognition_schedules", "id"),
    probe("pulse_jobs", "recognition_mode"),
  ]);

  const value = {
    configured: true,
    schemaReady: schedulesTableReady && jobsModeColsReady,
    schedulesTableReady,
    jobsModeColsReady,
  };
  if (!bypassCache) {
    _schemaCache = { expiresAt: Date.now() + CACHE_TTL_MS, value };
  }
  return value;
}

export function extractFallbackJobRecognitionSchedule(job) {
  const raw = job?.field_notes?._recognitionSchedule;
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.rows)) return null;
  return {
    recognitionMode: String(raw.recognitionMode || "straight_line"),
    directCostPhasingMode: String(raw.directCostPhasingMode || "follow_revenue"),
    rows: raw.rows,
  };
}

export function buildFallbackJobRecognitionSchedulePatch(payload, existingFieldNotes = {}) {
  const base =
    existingFieldNotes && typeof existingFieldNotes === "object" && !Array.isArray(existingFieldNotes)
      ? { ...existingFieldNotes }
      : {};
  if (payload && Array.isArray(payload.rows) && payload.rows.length > 0) {
    base._recognitionSchedule = {
      recognitionMode: String(payload.recognitionMode || "custom_schedule"),
      directCostPhasingMode: String(payload.directCostPhasingMode || "follow_revenue"),
      rows: payload.rows,
    };
  } else {
    delete base._recognitionSchedule;
  }
  return { field_notes: base };
}

/**
 * Loads all `pulse_job_recognition_schedules` rows for a tenant (paginated)
 * and indexes them by `job_id`. Gracefully falls back to
 * `job.field_notes._recognitionSchedule.rows` when pre-`0075`.
 *
 * @param {any} supabase
 * @param {string} clientId
 * @param {{ schemaStatus?: any, jobs?: any[] }} [opts]
 */
export async function loadClientJobRecognitionSchedulesBundle(supabase, clientId, opts = {}) {
  const empty = {
    schedules: [],
    byJobId: new Map(),
  };
  if (!supabase || !clientId) return empty;

  const status = opts?.schemaStatus || (await checkJobRecognitionSchedulesSchemaStatus({ supabase }));
  if (!status?.schedulesTableReady) {
    for (const j of Array.isArray(opts?.jobs) ? opts.jobs : []) {
      const fb = extractFallbackJobRecognitionSchedule(j);
      if (!fb || !j?.id || fb.rows.length === 0) continue;
      empty.byJobId.set(j.id, fb.rows);
      for (const r of fb.rows) {
        empty.schedules.push({ ...r, job_id: j.id });
      }
    }
    return empty;
  }

  const { data, error } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_job_recognition_schedules")
      .select(
        "id, client_id, job_id, period_ym, revenue_mode, revenue_amount, milestone_pct, milestone_label, direct_cost_mode, direct_cost_amount, locked_at, locked_by, notes"
      )
      .eq("client_id", clientId)
      .order("job_id", { ascending: true })
      .order("period_ym", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (error) {
    if (isMissingJobRecognitionSchedulesSchemaError(error)) return empty;
    throw new Error(`Failed loading pulse_job_recognition_schedules: ${error.message}`);
  }

  const rows = Array.isArray(data) ? data : [];
  const byJobId = new Map();
  for (const r of rows) {
    if (!r || !r.job_id) continue;
    if (!byJobId.has(r.job_id)) byJobId.set(r.job_id, []);
    byJobId.get(r.job_id).push(r);
  }

  return {
    schedules: rows,
    byJobId,
  };
}
