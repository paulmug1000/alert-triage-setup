// @ts-check
/**
 * ============================================================================
 * PHASE 5 (MIGRATION 0077) SCHEMA PROBE & PRE-MIGRATION FALLBACK ADAPTER
 * (`services/employeeTermsAndDividendsSchemaStatus.js`)
 * ============================================================================
 * Probes whether `pulse_employee_terms`, the 2 new NI columns on
 * `pulse_employees`, and `pulse_director_dividend_schedules` /
 * `pulse_director_dividend_items` exist in Supabase.
 *
 * Pre-migration safe: degrades cleanly to `pulse_employees.metadata._employeeTerms`
 * and `pulse_outgoing_items.raw_scalars._directorDividendSchedules` until
 * `0077` DDL executes.
 *
 * Strictly server-only (`AGENTS.md` Rules 15, 20). Zero `sheetsClient` imports.
 * ============================================================================
 */

import { fetchAllPagedRows, getSupabaseAdmin } from "./supabaseClient.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/employeeTermsAndDividendsSchemaStatus.js must never run in browser code."
  );
}

const CACHE_TTL_MS = 60_000;
let _cache = {
  checkedAt: 0,
  status: /** @type {{ schemaReady: boolean, termsTableReady: boolean, employeeColsReady: boolean, dividendsTablesReady: boolean } | null} */ (null),
};

export function invalidateEmployeeTermsAndDividendsSchemaStatusCache() {
  _cache = { checkedAt: 0, status: null };
}

/**
 * Returns `true` if a PostgREST/Postgres error indicates Migration `0077` DDL
 * has not been executed yet.
 * @param {any} err
 * @returns {boolean}
 */
export function isMissingEmployeeTermsAndDividendsSchemaError(err) {
  if (!err) return false;
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err?.details || "").toLowerCase();
  if (code === "42P01" || code === "PGRST205" || code === "42703" || code === "PGRST204") {
    return true;
  }
  if (
    (msg.includes("pulse_employee_terms") ||
      msg.includes("pulse_director_dividend_schedules") ||
      msg.includes("pulse_director_dividend_items") ||
      msg.includes("ni_calculation_method") ||
      msg.includes("director_appointed_date")) &&
    (msg.includes("does not exist") || msg.includes("schema cache"))
  ) {
    return true;
  }
  return false;
}

/**
 * Probes Supabase for Migration `0077` tables & columns with a 60s cache.
 * @param {{ supabase: any, bypassCache?: boolean }} params
 * @returns {Promise<{ schemaReady: boolean, termsTableReady: boolean, employeeColsReady: boolean, dividendsTablesReady: boolean }>}
 */
export async function checkEmployeeTermsAndDividendsSchemaStatus({ supabase, bypassCache = false }) {
  const now = Date.now();
  if (!bypassCache && _cache.status && now - _cache.checkedAt < CACHE_TTL_MS) {
    return _cache.status;
  }
  if (!supabase) {
    return {
      schemaReady: false,
      termsTableReady: false,
      employeeColsReady: false,
      dividendsTablesReady: false,
    };
  }

  let termsTableReady = false;
  let employeeColsReady = false;
  let dividendsTablesReady = false;

  try {
    const [termsRes, empRes, schedRes, itemRes] = await Promise.all([
      supabase.from("pulse_employee_terms").select("id, effective_from_date").limit(1),
      supabase
        .from("pulse_employees")
        .select("id, ni_calculation_method, director_appointed_date")
        .limit(1),
      supabase.from("pulse_director_dividend_schedules").select("id, director_name").limit(1),
      supabase.from("pulse_director_dividend_items").select("id, period_ym").limit(1),
    ]);
    termsTableReady = !termsRes.error;
    employeeColsReady = !empRes.error;
    dividendsTablesReady = !schedRes.error && !itemRes.error;
  } catch {
    termsTableReady = false;
    employeeColsReady = false;
    dividendsTablesReady = false;
  }

  const status = {
    schemaReady: termsTableReady && employeeColsReady && dividendsTablesReady,
    termsTableReady,
    employeeColsReady,
    dividendsTablesReady,
  };
  if (supabase === getSupabaseAdmin()) {
    _cache = { checkedAt: now, status };
  }
  return status;
}

/**
 * Loads all `pulse_employee_terms` rows for a client (paginated via `fetchAllPagedRows`),
 * falling back to `pulse_employees.raw_scalars._employeeTerms` when `0077` is not live yet.
 * @param {any} supabase
 * @param {string} clientId
 * @param {{ employees?: any[] }} [opts]
 */
export async function loadClientEmployeeTermsBundle(supabase, clientId, { employees = [] } = {}) {
  if (!supabase || !clientId) {
    return { termsTableReady: false, employeeColsReady: false, terms: [], termsByEmployeeId: new Map() };
  }
  const st = await checkEmployeeTermsAndDividendsSchemaStatus({ supabase });
  let terms = [];

  if (st.termsTableReady) {
    const res = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_employee_terms")
        .select(
          "id, client_id, client_name, employee_id, effective_from_date, effective_to_date, role_title, fte_salary, fte, delivery_pct, pension_pct, student_loan_plan, ni_calculation_method, director_appointed_date, change_type, note, created_by, created_at, updated_at"
        )
        .eq("client_id", clientId)
        .order("effective_from_date", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (!res.error && Array.isArray(res.data)) {
      terms = res.data;
    } else if (res.error && !isMissingEmployeeTermsAndDividendsSchemaError(res.error)) {
      throw new Error(`Failed loading pulse_employee_terms: ${res.error.message}`);
    }
  } else {
    for (const emp of employees || []) {
      const fb = emp?.raw_scalars?._employeeTerms ?? emp?.metadata?._employeeTerms;
      if (Array.isArray(fb)) {
        for (const t of fb) {
          if (t && typeof t === "object") {
            terms.push({ ...t, employee_id: emp.id });
          }
        }
      }
    }
  }

  const termsByEmployeeId = new Map();
  for (const t of terms) {
    const k = String(t?.employee_id || "").trim();
    if (!k) continue;
    if (!termsByEmployeeId.has(k)) termsByEmployeeId.set(k, []);
    termsByEmployeeId.get(k).push(t);
  }

  return {
    termsTableReady: st.termsTableReady,
    employeeColsReady: st.employeeColsReady,
    terms,
    termsByEmployeeId,
  };
}

/**
 * Loads all `pulse_director_dividend_schedules` and `pulse_director_dividend_items`
 * for a client (paginated via `fetchAllPagedRows`), degrading gracefully to
 * `pulse_outgoing_items.raw_scalars._directorDividendSchedules` pre-`0077`.
 * @param {any} supabase
 * @param {string} clientId
 * @param {{ outgoingItems?: any[] }} [opts]
 */
export async function loadClientDirectorDividendsBundle(supabase, clientId, { outgoingItems = [] } = {}) {
  if (!supabase || !clientId) {
    return {
      dividendsTablesReady: false,
      schedules: [],
      items: [],
      itemsByScheduleId: new Map(),
    };
  }
  const st = await checkEmployeeTermsAndDividendsSchemaStatus({ supabase });
  let schedules = [];
  let items = [];

  if (st.dividendsTablesReady) {
    const [schedRes, itemRes] = await Promise.all([
      fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_director_dividend_schedules")
          .select(
            "id, client_id, client_name, director_name, employee_id, delivery_pct, frequency, default_amount, start_ym, end_ym, is_active, sort_order, notes, metadata, created_by, created_at, updated_at"
          )
          .eq("client_id", clientId)
          .order("sort_order", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_director_dividend_items")
          .select(
            "id, client_id, client_name, schedule_id, period_ym, amount, delivery_pct, status, notes, created_at, updated_at"
          )
          .eq("client_id", clientId)
          .order("period_ym", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
      ),
    ]);
    if (schedRes.error && !isMissingEmployeeTermsAndDividendsSchemaError(schedRes.error)) {
      throw new Error(`Failed loading pulse_director_dividend_schedules: ${schedRes.error.message}`);
    }
    if (itemRes.error && !isMissingEmployeeTermsAndDividendsSchemaError(itemRes.error)) {
      throw new Error(`Failed loading pulse_director_dividend_items: ${itemRes.error.message}`);
    }
    schedules = Array.isArray(schedRes.data) ? schedRes.data : [];
    items = Array.isArray(itemRes.data) ? itemRes.data : [];
  } else {
    const row118 = (outgoingItems || []).find(
      (o) => Number(o?.sheet_row_num) === 118 || String(o?.section || "").toLowerCase() === "dividend"
    );
    const fb = row118?.raw_scalars?._directorDividendSchedules;
    if (fb && typeof fb === "object") {
      schedules = Array.isArray(fb.schedules) ? fb.schedules : [];
      items = Array.isArray(fb.items) ? fb.items : [];
    }
  }

  const itemsByScheduleId = new Map();
  for (const it of items) {
    const k = String(it?.schedule_id || "").trim();
    if (!k) continue;
    if (!itemsByScheduleId.has(k)) itemsByScheduleId.set(k, []);
    itemsByScheduleId.get(k).push(it);
  }

  return {
    dividendsTablesReady: st.dividendsTablesReady,
    schedules,
    items,
    itemsByScheduleId,
  };
}
