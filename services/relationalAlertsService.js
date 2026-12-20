/**
 * ============================================================================
 * RELATIONAL PULSE ALERTS SERVICE (`services/relationalAlertsService.js`)
 * ============================================================================
 * Manages the entity-native `public.pulse_alerts` lifecycle:
 *   1. Per-client entity lookup preloading (`loadClientAlertEntityLookups`)
 *      with 1000-row pagination for deterministic FK binding and rename/cut-paste
 *      re-binding on live paired Client Google Sheets.
 *   2. Uncapped relational proactive supplement
 *      (`evaluateUncappedRelationalProactiveAdditions`) capturing alerts on
 *      overflow employees (>50) and >3-FY horizons (`beyond_legacy_grid_cap`).
 *   3. Verbatim sweep state machine reconciler (`reconcileClientPulseAlerts`)
 *      matching legacy `triageSweepService.js` transitions while storing one
 *      canonical row per `(client_id, alert_type, subject_key)`.
 *   4. Best-effort dual-write mutation mirrors for ignore, unignore, accept,
 *      snooze/task lifecycle, and unassigned-item reopen.
 *   5. Per-tenant `alerts_exec_mode` getter/setter with 21-day burn-in gate.
 *
 * Pre-`0061` safe: every DB call checks `checkPulseAlertsSchemaStatus(sb)` and
 * degrades cleanly with `{ skipped: true, reason: "schema_not_ready" }`.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 17, 18).
 * Zero circular static imports from triageEngine/workspaces/retainers/proactiveChecks.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { checkPulseAlertsSchemaStatus } from "./pulseAlertsSchemaStatus.js";
import {
  ALERTS_SHADOW_BURNIN_REQUIRED_DAYS,
  VALID_ALERTS_EXEC_MODES,
  deriveAlertSubjectAndCondition,
} from "./relationalAlertsIdentityService.js";
import { normaliseForFingerprint } from "./alertMemory.js";
import { matchesClientName } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/relationalAlertsService.js must never run in browser code."
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normStr_(val) {
  return String(val ?? "").replace(/^'/, "").trim().toLowerCase();
}

function normRef_(val) {
  return normStr_(val).replace(/^#/, "");
}

function stripRefPrefix_(val) {
  return normRef_(val).replace(/^[a-z]+[-/\s_]*/i, "");
}

function reconcileStatusPriority_(status) {
  if (status === "ignored" || status === "accepted" || status === "snoozed") return 3;
  if (status === "active" || status === "pending_automation") return 2;
  return 1;
}

function safeJsonParse_(raw, fallback = {}) {
  if (!raw) return fallback;
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function toIsoOrNull_(val) {
  if (!val) return null;
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString();
  }
  const s = String(val).trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function mapLegacyStatusToPulseAlertStatus(legacyStatus) {
  const s = String(legacyStatus || "").trim().toLowerCase();
  if (s === "cached" || s === "active") return "active";
  if (s === "task" || s === "snoozed") return "snoozed";
  if (s === "task_resolved" || s === "snoozed_resolved") return "snoozed_resolved";
  if (s === "pending_automation") return "pending_automation";
  if (s === "ignored") return "ignored";
  if (s === "accepted") return "accepted";
  if (s === "auto_resolved" || s === "superseded") return "auto_resolved";
  return "active";
}

export function mapPulseAlertStatusToLegacyStatus(pulseStatus) {
  const s = String(pulseStatus || "").trim().toLowerCase();
  if (s === "active") return "cached";
  if (s === "snoozed") return "task";
  if (s === "snoozed_resolved") return "task_resolved";
  if (s === "pending_automation") return "pending_automation";
  if (s === "ignored") return "ignored";
  if (s === "accepted") return "accepted";
  if (s === "auto_resolved") return "auto_resolved";
  return "cached";
}

export function getClientAlertsExecMode(clientRowOrCtx) {
  const raw = String(
    clientRowOrCtx?.alerts_exec_mode ||
    clientRowOrCtx?.alertsExecMode ||
    clientRowOrCtx?.metadata?.alerts_exec_mode ||
    "legacy"
  ).trim().toLowerCase();
  return VALID_ALERTS_EXEC_MODES.includes(raw) ? raw : "legacy";
}

/**
 * Resolves a client row (`{ id, client_name, metadata }`) without selecting
 * `alerts_exec_mode` unless Migration `0061` is confirmed ready.
 */
async function resolveClientRow_(sb, { clientId = null, clientName = "" } = {}) {
  if (!sb) return null;
  if (clientId && UUID_RE.test(String(clientId))) {
    const { data } = await sb
      .from("clients")
      .select("id, client_name, metadata")
      .eq("id", clientId)
      .maybeSingle();
    if (data?.id) return data;
  }
  const cleanName = String(clientName || "").trim();
  if (!cleanName) return null;
  const { data } = await sb
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", cleanName)
    .maybeSingle();
  return data?.id ? data : null;
}

/**
 * Loads lightweight per-client FK lookup maps via paginated SQL selects.
 * Used during backfill, sweep shadow reconciliation, and dual-write mirroring.
 */
export async function loadClientAlertEntityLookups(sb, clientId) {
  const empty = {
    accInvByNumber: new Map(),
    jobInvByRef: new Map(),
    accDirByExtId: new Map(),
    jobExpByExtId: new Map(),
    contrByExtId: new Map(),
    jobByCode: new Map(),
    jobByName: new Map(),
    jobByNameAndStart: new Map(),
    jobByRow: new Map(),
    jobMetaByRow: new Map(),
    empByName: new Map(),
    outgByName: new Map(),
    crmByExtId: new Map(),
    crmExtByDealId: new Map(),
    liveIds: {
      job_id: new Set(),
      secondary_job_id: new Set(),
      job_invoice_id: new Set(),
      job_expense_id: new Set(),
      retainer_series_id: new Set(),
      retainer_period_id: new Set(),
      outgoing_item_id: new Set(),
      contractor_entry_id: new Set(),
      employee_id: new Set(),
      accounting_invoice_id: new Set(),
      accounting_direct_cost_id: new Set(),
      crm_deal_id: new Set(),
    },
  };
  if (!sb || !clientId || !UUID_RE.test(String(clientId))) return empty;

  const [
    jobsRes,
    jobInvsRes,
    jobExpsRes,
    retainerSeriesRes,
    retainerPeriodsRes,
    outgsRes,
    contrsRes,
    empsRes,
    accInvsRes,
    accDirsRes,
    crmRes,
  ] = await Promise.all([
    fetchAllPagedRows(() =>
      sb
        .from("pulse_jobs")
        .select("id, tab_type, sheet_row_num, customer_name, job_name, project_code, start_date")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_job_invoices")
        .select("id, invoice_ref")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_job_expenses")
        .select("id, external_app_id")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_retainer_series")
        .select("id")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_retainer_periods")
        .select("id")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_outgoing_items")
        .select("id, name, sheet_row_num")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_contractor_entries")
        .select("id, external_app_id")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_employees")
        .select("id, employee_name, sheet_row_num")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("accounting_invoices")
        .select("id, invoice_number, external_id, record_kind")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("accounting_direct_costs")
        .select("id, external_id")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("crm_deals_raw")
        .select("id, external_id, project_code")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
    ),
  ]);

  const setUnambiguous_ = (map, key, id) => {
    if (!key || !id) return;
    if (!map.has(key)) map.set(key, id);
    else if (map.get(key) !== id) map.set(key, null);
  };

  for (const j of jobsRes?.data || []) {
    if (j.id) {
      empty.liveIds.job_id.add(j.id);
      empty.liveIds.secondary_job_id.add(j.id);
    }
    const tab = normStr_(j.tab_type) === "pipeline" ? "pipeline" : "confirmed";
    const code = normStr_(j.project_code);
    const cust = normStr_(j.customer_name);
    const name = normStr_(j.job_name);
    const startNorm = normaliseForFingerprint(String(j.start_date || ""));
    if (code) setUnambiguous_(empty.jobByCode, `${tab}|${code}`, j.id);
    if (cust && name) setUnambiguous_(empty.jobByName, `${tab}|${cust}|${name}`, j.id);
    if (cust && name && startNorm) {
      setUnambiguous_(empty.jobByNameAndStart, `${tab}|${cust}|${name}|${startNorm}`, j.id);
    }
    if (j.sheet_row_num != null) {
      empty.jobByRow.set(`${tab}|${Number(j.sheet_row_num)}`, j.id);
      empty.jobMetaByRow.set(`${tab}|${Number(j.sheet_row_num)}`, {
        id: j.id,
        cust,
        name,
        code,
      });
    }
  }
  for (const ji of jobInvsRes?.data || []) {
    if (ji.id) empty.liveIds.job_invoice_id.add(ji.id);
    const r = normRef_(ji.invoice_ref);
    if (r && !empty.jobInvByRef.has(r)) empty.jobInvByRef.set(r, ji.id);
  }
  for (const ji of jobInvsRes?.data || []) {
    const r = normRef_(ji.invoice_ref);
    const stripped = stripRefPrefix_(r);
    if (stripped && stripped !== r && /\d/.test(stripped) && !empty.jobInvByRef.has(stripped)) {
      empty.jobInvByRef.set(stripped, ji.id);
    }
  }
  for (const je of jobExpsRes?.data || []) {
    if (je.id) empty.liveIds.job_expense_id.add(je.id);
    const ext = normRef_(je.external_app_id);
    if (ext && !empty.jobExpByExtId.has(ext)) empty.jobExpByExtId.set(ext, je.id);
  }
  for (const rs of retainerSeriesRes?.data || []) {
    if (rs.id) empty.liveIds.retainer_series_id.add(rs.id);
  }
  for (const rp of retainerPeriodsRes?.data || []) {
    if (rp.id) empty.liveIds.retainer_period_id.add(rp.id);
  }
  for (const o of outgsRes?.data || []) {
    if (o.id) empty.liveIds.outgoing_item_id.add(o.id);
    const n = normStr_(o.name);
    if (n && !empty.outgByName.has(n)) empty.outgByName.set(n, o.id);
  }
  for (const c of contrsRes?.data || []) {
    if (c.id) empty.liveIds.contractor_entry_id.add(c.id);
    const ext = normRef_(c.external_app_id);
    if (ext && !empty.contrByExtId.has(ext)) empty.contrByExtId.set(ext, c.id);
  }
  for (const e of empsRes?.data || []) {
    if (e.id) empty.liveIds.employee_id.add(e.id);
    const n = normStr_(e.employee_name);
    if (n && !empty.empByName.has(n)) empty.empByName.set(n, e.id);
  }
  // Populate accInvByNumber with record_kind === "invoice" first, then other kinds (e.g. credit notes)
  const accInvs = accInvsRes?.data || [];
  for (const ai of accInvs) {
    if (ai.id) empty.liveIds.accounting_invoice_id.add(ai.id);
    if (normStr_(ai.record_kind) !== "invoice") continue;
    const no = normRef_(ai.invoice_number);
    const ext = normRef_(ai.external_id);
    if (no && !empty.accInvByNumber.has(no)) empty.accInvByNumber.set(no, ai.id);
    if (ext && !empty.accInvByNumber.has(ext)) empty.accInvByNumber.set(ext, ai.id);
  }
  for (const ai of accInvs) {
    if (normStr_(ai.record_kind) === "invoice") continue;
    const no = normRef_(ai.invoice_number);
    const ext = normRef_(ai.external_id);
    if (no && !empty.accInvByNumber.has(no)) empty.accInvByNumber.set(no, ai.id);
    if (ext && !empty.accInvByNumber.has(ext)) empty.accInvByNumber.set(ext, ai.id);
  }
  // Fallback pass: index stripped numeric suffixes (e.g. "1193" -> "RV-1193") without clobbering exact matches
  for (const ai of accInvs) {
    if (normStr_(ai.record_kind) !== "invoice") continue;
    const no = normRef_(ai.invoice_number);
    const stripped = stripRefPrefix_(no);
    if (stripped && stripped !== no && /\d/.test(stripped) && !empty.accInvByNumber.has(stripped)) {
      empty.accInvByNumber.set(stripped, ai.id);
    }
  }
  for (const ai of accInvs) {
    if (normStr_(ai.record_kind) === "invoice") continue;
    const no = normRef_(ai.invoice_number);
    const stripped = stripRefPrefix_(no);
    if (stripped && stripped !== no && /\d/.test(stripped) && !empty.accInvByNumber.has(stripped)) {
      empty.accInvByNumber.set(stripped, ai.id);
    }
  }
  for (const ad of accDirsRes?.data || []) {
    if (ad.id) empty.liveIds.accounting_direct_cost_id.add(ad.id);
    const ext = normRef_(ad.external_id);
    if (ext && !empty.accDirByExtId.has(ext)) empty.accDirByExtId.set(ext, ad.id);
  }
  for (const d of crmRes?.data || []) {
    if (d.id) empty.liveIds.crm_deal_id.add(d.id);
    const ext = normStr_(d.external_id);
    if (ext && !empty.crmByExtId.has(ext)) empty.crmByExtId.set(ext, d.id);
    if (d.id && ext) empty.crmExtByDealId.set(d.id, ext);
  }

  return empty;
}

const ALERT_ENTITY_FK_COLUMNS = [
  "job_id",
  "secondary_job_id",
  "job_invoice_id",
  "job_expense_id",
  "retainer_series_id",
  "retainer_period_id",
  "outgoing_item_id",
  "contractor_entry_id",
  "employee_id",
  "accounting_invoice_id",
  "accounting_direct_cost_id",
  "crm_deal_id",
];

function sanitizeAlertRowFks_(row, lookups) {
  const liveIds = lookups?.liveIds;
  if (!row || !liveIds) return row;
  for (const col of ALERT_ENTITY_FK_COLUMNS) {
    const val = row[col];
    const set = liveIds[col];
    if (val && set instanceof Set && !set.has(val)) {
      row[col] = null;
    }
  }
  return row;
}

function parseSalaryNum_(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (val === null || val === undefined) return 0;
  const cleaned = String(val).replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return 0;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function isNonEmptySalaryCell_(val) {
  return val !== undefined && val !== null && String(val).trim() !== "";
}

const PROACTIVE_MONTH_SHORT_NAMES = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

function formatYmShortLabel_(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return String(ym || "");
  const yr = Number(m[1]);
  const moIdx = Number(m[2]) - 1;
  if (moIdx < 0 || moIdx > 11) return String(ym || "");
  return `${PROACTIVE_MONTH_SHORT_NAMES[moIdx]} ${String(yr).slice(-2)}`;
}

function collectEmployeeYmStats_(emp) {
  const fMap = emp?.monthly_ym_forecasts && typeof emp.monthly_ym_forecasts === "object"
    ? emp.monthly_ym_forecasts
    : {};
  const oMap = emp?.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object"
    ? emp.monthly_ym_overrides
    : {};
  const fcOvMap =
    emp?.raw_scalars &&
      typeof emp.raw_scalars === "object" &&
      emp.raw_scalars._forecastOverrideMonths &&
      typeof emp.raw_scalars._forecastOverrideMonths === "object"
      ? emp.raw_scalars._forecastOverrideMonths
      : null;

  const actualYms = new Set();
  for (const [rawKey, val] of Object.entries(oMap)) {
    if (!isNonEmptySalaryCell_(val)) continue;
    let ym = "";
    if (/^\d{4}-\d{2}$/.test(rawKey)) {
      ym = rawKey;
    } else {
      const mSub = /^(\d{4}-\d{2}):(?:salary|ee_nic|er_nic|student_loan|ee_pension|er_pension|paye)$/i.exec(rawKey);
      if (mSub) ym = mSub[1];
    }
    if (!ym) continue;
    if (fcOvMap && fcOvMap[ym]) continue;
    actualYms.add(ym);
  }

  const forecastByYm = new Map();
  const addForecast = (ym, field, val) => {
    const num = parseSalaryNum_(val);
    if (!Number.isFinite(num)) return;
    if (!forecastByYm.has(ym)) {
      forecastByYm.set(ym, { salary: 0, eeNic: 0, erNic: 0, erPen: 0, paye: 0 });
    }
    const bucket = forecastByYm.get(ym);
    bucket[field] += num;
  };
  for (const [rawKey, val] of Object.entries(fMap)) {
    if (!isNonEmptySalaryCell_(val)) continue;
    if (/^\d{4}-\d{2}$/.test(rawKey)) {
      addForecast(rawKey, "salary", val);
      continue;
    }
    const colonIdx = rawKey.indexOf(":");
    if (colonIdx !== 7) continue;
    const ym = rawKey.slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(ym)) continue;
    const subKey = rawKey.slice(8).toLowerCase();
    if (subKey === "salary") addForecast(ym, "salary", val);
    else if (subKey === "ee_nic") addForecast(ym, "eeNic", val);
    else if (subKey === "er_nic") addForecast(ym, "erNic", val);
    else if (subKey === "er_pension") addForecast(ym, "erPen", val);
    else if (subKey === "paye") addForecast(ym, "paye", val);
  }

  return { actualYms, forecastByYm };
}

/**
 * Evaluates overflow employees (>50 / `sheet_row_num IS NULL`) that legacy
 * fixed 50-slot sparse arrays cannot inspect, flagging them with
 * `beyond_legacy_grid_cap: true` so shadow parity separates them cleanly.
 *
 * Matches `findForecastOnlyEmployeesInMonth_` / `checkSalaryForecastInActualMonth_`
 * verbatim: flags overflow employees who have NO real payroll actual override
 * in a mature month where at least one employee across the company DOES have
 * real actuals, and whose forecast employer cost (or ee_nic / paye) is non-zero.
 */
export async function evaluateUncappedRelationalProactiveAdditions(
  sb,
  { clientId, clientName, now = new Date(), payrollRunTargetMonths = null } = {}
) {
  if (!sb || !clientId) return [];
  const additions = [];
  try {
    const { data: emps } = await fetchAllPagedRows(() =>
      sb
        .from("pulse_employees")
        .select("id, sheet_row_num, employee_name, role_title, monthly_ym_forecasts, monthly_ym_overrides, raw_scalars")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
    );
    const allEmps = (emps || []).filter((e) => {
      if (!e) return false;
      const name = String(e.employee_name || "").trim();
      return Boolean(name && !name.startsWith("Employee commissions ("));
    });
    if (allEmps.length === 0) return [];

    const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
    const minCheckMonthStart = new Date(nowDate.getFullYear(), nowDate.getMonth() - 3, 1);

    const statsByEmp = allEmps.map((emp) => ({
      emp,
      isOverflow: emp.sheet_row_num == null || Number(emp.sheet_row_num) > 53,
      ...collectEmployeeYmStats_(emp),
    }));

    // Count real payroll actuals across ALL employees (pinned + overflow)
    const actualEmployeeCountByYm = new Map();
    for (const st of statsByEmp) {
      for (const ym of st.actualYms) {
        actualEmployeeCountByYm.set(ym, (actualEmployeeCountByYm.get(ym) || 0) + 1);
      }
    }

    const candidates = [];
    const monthsNeedingEomCheck = new Set();
    for (const st of statsByEmp) {
      if (!st.isOverflow) continue;
      for (const [ym, fc] of st.forecastByYm.entries()) {
        if (st.actualYms.has(ym)) continue;
        if ((actualEmployeeCountByYm.get(ym) || 0) < 1) continue;
        const yr = Number(ym.slice(0, 4));
        const moIdx = Number(ym.slice(5, 7)) - 1;
        if (!Number.isInteger(yr) || moIdx < 0 || moIdx > 11) continue;
        const monthStart = new Date(yr, moIdx, 1);
        if (monthStart < minCheckMonthStart) continue;

        const forecastEmployerCost = Math.round((fc.salary + fc.erNic + fc.erPen) * 100) / 100;
        if (
          Math.abs(forecastEmployerCost) <= 0.01 &&
          Math.abs(fc.eeNic) <= 0.01 &&
          Math.abs(fc.paye) <= 0.01
        ) {
          continue;
        }

        const subsequentMonth15th = new Date(yr, moIdx + 1, 15);
        const isOnOrAfter15thOfNextMonth = todayStart >= subsequentMonth15th;
        if (!isOnOrAfter15thOfNextMonth) {
          monthsNeedingEomCheck.add(ym);
        }
        candidates.push({
          emp: st.emp,
          ym,
          fc,
          forecastEmployerCost,
          actualEmployeeCount: actualEmployeeCountByYm.get(ym) || 0,
          isOnOrAfter15thOfNextMonth,
        });
      }
    }

    if (candidates.length === 0) return [];

    let resolvedPayrollMonths = payrollRunTargetMonths instanceof Set ? payrollRunTargetMonths : new Set();
    if (monthsNeedingEomCheck.size > 0 && !(payrollRunTargetMonths instanceof Set)) {
      try {
        const { getEomPayrollRunTargetMonthsForClient_ } = await import("./eomToolsCore.js");
        resolvedPayrollMonths = await getEomPayrollRunTargetMonthsForClient_(
          null,
          clientName,
          Array.from(monthsNeedingEomCheck)
        );
      } catch {
        resolvedPayrollMonths = new Set();
      }
    }

    for (const c of candidates) {
      if (!c.isOnOrAfter15thOfNextMonth && !resolvedPayrollMonths.has(c.ym)) continue;
      const empName = String(c.emp.employee_name || "Employee").trim();
      const rolePart = String(c.emp.role_title || "").trim() ? ` (${String(c.emp.role_title).trim()})` : "";
      const monthLabel = formatYmShortLabel_(c.ym);
      const costFmt = c.forecastEmployerCost.toLocaleString("en-GB", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      additions.push({
        clientName,
        alertType: "salary_forecast_in_actual_month",
        alertKey: `salary_forecast_in_actual_month|${clientName}|${c.emp.id}|${c.ym}`,
        heading: `${empName} still on salary forecast in ${monthLabel}`,
        summary: `${empName} still on salary forecast in ${monthLabel}`,
        detail: `${empName}${rolePart} has no salary actuals recorded for ${monthLabel} and is still contributing £${costFmt} from forecast.`,
        employeeName: empName,
        employeeUuid: c.emp.id,
        role: String(c.emp.role_title || "").trim(),
        monthLabel,
        monthKey: c.ym,
        forecastSalary: Math.round(c.fc.salary * 100) / 100,
        forecastErNic: Math.round(c.fc.erNic * 100) / 100,
        forecastErPen: Math.round(c.fc.erPen * 100) / 100,
        forecastEmployerCost: c.forecastEmployerCost,
        beyondLegacyGridCap: true,
        metadata: {
          employeeUuid: c.emp.id,
          employeeName: empName,
          periodYm: c.ym,
          monthLabel,
        },
      });
    }
  } catch (err) {
    console.warn("[evaluateUncappedRelationalProactiveAdditions] warning:", err?.message || err);
  }
  return additions;
}

function appendHistoryEntry_(existingHistory, entry) {
  const arr = Array.isArray(existingHistory) ? [...existingHistory] : [];
  arr.push(entry);
  return arr.length > 25 ? arr.slice(arr.length - 25) : arr;
}

function buildRowFromDerived_(derived, fields = {}) {
  const nowIso = new Date().toISOString();
  return {
    client_id: derived.clientId,
    client_name: derived.clientName,
    category: derived.category,
    alert_type: derived.alertType,
    subject_key: derived.subjectKey,
    condition_hash: derived.conditionHash,
    handled_condition_hash: fields.handled_condition_hash ?? "",
    legacy_fingerprint_hash: derived.legacyFingerprintHash || "",
    legacy_alert_key: derived.legacyAlertKey || "",
    status: fields.status || "active",
    alert_summary: String(fields.alert_summary || "").slice(0, 1000),
    ignore_reason: String(fields.ignore_reason || ""),
    previous_ignore_reason: fields.previous_ignore_reason ?? null,
    previous_ack_info: fields.previous_ack_info ?? null,
    review_after_date: /^\d{4}-\d{2}-\d{2}$/.test(String(fields.review_after_date || "").trim())
      ? String(fields.review_after_date).trim()
      : "",
    snoozed_until: fields.snoozed_until ?? null,
    task_note: String(fields.task_note || ""),
    further_notes: Array.isArray(fields.further_notes) ? fields.further_notes : [],
    job_id: derived.entityFks.job_id,
    secondary_job_id: derived.entityFks.secondary_job_id,
    job_invoice_id: derived.entityFks.job_invoice_id,
    job_expense_id: derived.entityFks.job_expense_id,
    retainer_series_id: derived.entityFks.retainer_series_id,
    retainer_period_id: derived.entityFks.retainer_period_id,
    outgoing_item_id: derived.entityFks.outgoing_item_id,
    contractor_entry_id: derived.entityFks.contractor_entry_id,
    employee_id: derived.entityFks.employee_id,
    accounting_invoice_id: derived.entityFks.accounting_invoice_id,
    accounting_direct_cost_id: derived.entityFks.accounting_direct_cost_id,
    crm_deal_id: derived.entityFks.crm_deal_id,
    period_ym: derived.entityFks.period_ym || "",
    beyond_legacy_grid_cap: Boolean(fields.beyond_legacy_grid_cap),
    auto_resolved_reason: String(fields.auto_resolved_reason || ""),
    was_accepted: Boolean(fields.was_accepted),
    permanently_ignored_in_inbox: Boolean(fields.permanently_ignored_in_inbox),
    payload: fields.payload && typeof fields.payload === "object" ? fields.payload : {},
    history: Array.isArray(fields.history) ? fields.history : [],
    first_seen_at: fields.first_seen_at || nowIso,
    last_seen_at: fields.last_seen_at || nowIso,
    last_rechecked_at: fields.last_rechecked_at || nowIso,
    actioned_at: fields.actioned_at ?? null,
    actioned_by_email: String(fields.actioned_by_email || ""),
    actioned_by_name: String(fields.actioned_by_name || ""),
    action_kind: String(fields.action_kind || ""),
    action_taken: String(fields.action_taken || ""),
  };
}

const PROACTIVE_REVIVAL_NUMERIC_TOLERANCE = 1.00;

const PROACTIVE_NUMERIC_REVIVAL_FIELDS = [
  { key: "revenue", label: "revenue" },
  { key: "totalInvoiced", label: "invoiced total" },
  { key: "directCosts", label: "direct cost budget" },
  { key: "totalExpenses", label: "recorded expenses" },
  { key: "uninvoicedAmount", label: "uninvoiced amount" },
  { key: "unreceivedAmount", label: "unreceived amount" },
  { key: "childExp", label: "child expenses" },
  { key: "expectedForRow", label: "expected total" },
];

function parseProactiveNumericVal_(val) {
  if (val === undefined || val === null) return NaN;
  const cleaned = String(val).replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return NaN;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : NaN;
}

function fmtProactiveGbp_(num) {
  const abs = Math.abs(num).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return num < 0 ? `-£${abs}` : `£${abs}`;
}

function evaluateProactiveAcceptedSituationChange_(
  alert,
  oldSnap,
  { isLegacyMatch = false, tolerance = PROACTIVE_REVIVAL_NUMERIC_TOLERANCE } = {}
) {
  const safeAlert = alert && typeof alert === "object" ? alert : {};
  const safeOld = oldSnap && typeof oldSnap === "object" ? oldSnap : {};
  const changes = [];

  const hasFiguresInSnapshot = PROACTIVE_NUMERIC_REVIVAL_FIELDS.some(({ key }) => {
    const v = safeOld[key] ?? safeOld.metadata?.[key];
    return v !== undefined && v !== null && String(v).trim() !== "";
  });

  if (isLegacyMatch && !hasFiguresInSnapshot) {
    return {
      situationChanged: true,
      changes: ["Previous acknowledgement did not record saved figures"],
    };
  }

  for (const { key, label } of PROACTIVE_NUMERIC_REVIVAL_FIELDS) {
    const newRaw = safeAlert[key] ?? safeAlert.metadata?.[key];
    const oldRaw = safeOld[key] ?? safeOld.metadata?.[key];
    if (newRaw === undefined || newRaw === null || oldRaw === undefined || oldRaw === null) continue;
    const newTrim = String(newRaw).trim();
    const oldTrim = String(oldRaw).trim();
    if (!newTrim || !oldTrim) continue;

    const newNum = parseProactiveNumericVal_(newRaw);
    const oldNum = parseProactiveNumericVal_(oldRaw);
    if (Number.isFinite(newNum) && Number.isFinite(oldNum)) {
      if (Math.abs(newNum - oldNum) > tolerance) {
        changes.push(`${label} changed from ${fmtProactiveGbp_(oldNum)} to ${fmtProactiveGbp_(newNum)}`);
      }
    } else if (newTrim !== oldTrim) {
      changes.push(`${label} changed from ${oldTrim} to ${newTrim}`);
    }
  }

  const newDate = String(safeAlert.expectedByDate ?? safeAlert.metadata?.expectedByDate ?? "").trim();
  const oldDate = String(safeOld.expectedByDate ?? safeOld.metadata?.expectedByDate ?? "").trim();
  if (newDate && oldDate && newDate !== oldDate) {
    changes.push(`expected invoice date changed from ${oldDate} to ${newDate}`);
  }

  return {
    situationChanged: changes.length > 0,
    changes,
  };
}

function evaluateTimestampNewer_(newTs, oldTs) {
  if (!newTs) return false;
  if (!oldTs) return true;
  const nMs = Date.parse(String(newTs));
  const oMs = Date.parse(String(oldTs));
  if (Number.isFinite(nMs) && Number.isFinite(oMs)) return nMs > oMs;
  return String(newTs).trim() !== String(oldTs).trim();
}

function isValidAutomationFreq_(freq) {
  if (!freq || typeof freq !== "string") return false;
  const s = freq.trim();
  if (s.startsWith("#") || s.toLowerCase().includes("loading") || s.toLowerCase().includes("error") || s.toLowerCase().includes("ref")) return false;
  return /^\d+\s*(?:hr|hrs|min|mins|day|days)$/i.test(s);
}

/**
 * Verbatim port of `evaluateAutomationStatus_` from `services/triageShared.js`,
 * returning `"active"` (legacy `"cached"`) or `"pending_automation"`.
 */
function evaluatePulseAlertAutomationStatus_(alertType, category, clientMeta, detectedAtMs, firstSeenMs, nowMs = Date.now()) {
  if (category !== "discrepancy" && category !== "proactive") return "active";
  if (!clientMeta) return "active";

  const baseTimeMs = detectedAtMs || firstSeenMs;
  if ((nowMs - baseTimeMs) > 16 * 60 * 60 * 1000) return "active";

  const invoiceDependent = ["revenue_mismatch", "retainer_invoice", "uninvoiced_revenue", "deleted_invoice"];
  const expenseDependent = ["direct_costs_mismatch", "deleted_expense", "unreceived_expenses", "stale_unrecon_gap"];

  let autoLastRun = 0;
  if (alertType.startsWith("invoice") || invoiceDependent.includes(alertType)) {
    if (clientMeta.invFreq !== undefined && !isValidAutomationFreq_(clientMeta.invFreq)) return "active";
    autoLastRun = clientMeta.invAutoLastRunMs;
  } else if (alertType.startsWith("crm") && alertType !== "crm_sync_blocked" && alertType !== "crm_data_auto_corrected") {
    if (clientMeta.crmFreq !== undefined && !isValidAutomationFreq_(clientMeta.crmFreq)) return "active";
    autoLastRun = clientMeta.crmAutoLastRunMs;
  } else if (alertType.startsWith("expense") || alertType === "contractorsDashboardDiscr" || alertType === "passThroughDashboardDiscr" || expenseDependent.includes(alertType)) {
    if (clientMeta.expFreq !== undefined && !isValidAutomationFreq_(clientMeta.expFreq)) return "active";
    autoLastRun = clientMeta.expAutoLastRunMs;
  } else {
    return "active";
  }

  if (autoLastRun === 0) return "active";
  if (autoLastRun >= (baseTimeMs - 60000)) return "active";

  return "pending_automation";
}

/**
 * Reconciles a client's sweep results into `public.pulse_alerts` using dual-key
 * identity `(client_id, alert_type, subject_key)` and `condition_hash` tracking.
 */
export async function reconcileClientPulseAlerts(
  sb,
  {
    clientId,
    clientName,
    sweepItems = [],
    hasActiveCrm = true,
    clientMeta = null,
    failedProactiveTypes = new Set(),
    includeUncappedAdditions = true,
    nowIso = new Date().toISOString(),
  } = {}
) {
  const schema = await checkPulseAlertsSchemaStatus(sb);
  if (!schema.alertsTableReady) {
    return { skipped: true, reason: "schema_not_ready" };
  }
  if (!sb || !clientId) {
    return { skipped: true, reason: "missing_client" };
  }

  const [lookups, existingRes, uncappedExtras] = await Promise.all([
    loadClientAlertEntityLookups(sb, clientId),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_alerts")
        .select(
          "id, client_id, client_name, category, alert_type, subject_key, condition_hash, handled_condition_hash, legacy_fingerprint_hash, legacy_alert_key, status, alert_summary, ignore_reason, previous_ignore_reason, previous_ack_info, review_after_date, snoozed_until, task_note, further_notes, job_id, secondary_job_id, job_invoice_id, job_expense_id, retainer_series_id, retainer_period_id, outgoing_item_id, contractor_entry_id, employee_id, accounting_invoice_id, accounting_direct_cost_id, crm_deal_id, period_ym, beyond_legacy_grid_cap, auto_resolved_reason, was_accepted, permanently_ignored_in_inbox, payload, history, first_seen_at, last_seen_at, last_rechecked_at, actioned_at, actioned_by_email, actioned_by_name, action_kind, action_taken"
        )
        .eq("client_id", clientId)
        .order("id", { ascending: true })
    ),
    includeUncappedAdditions
      ? evaluateUncappedRelationalProactiveAdditions(sb, { clientId, clientName })
      : Promise.resolve([]),
  ]);

  const existingRows = existingRes?.data || [];
  const byTypeSubject = new Map();
  const byLegacyFp = new Map();
  for (const row of existingRows) {
    byTypeSubject.set(`${row.alert_type}|${row.subject_key}`, row);
    if (row.legacy_fingerprint_hash) {
      byLegacyFp.set(row.legacy_fingerprint_hash, row);
    }
  }

  const nowMs = Date.parse(nowIso) || Date.now();
  const toUpsert = [];
  const resolvedCount = { autoResolved: 0, woken: 0, revived: 0, created: 0, updated: 0 };

  const revenueJobIds = new Set();
  for (const item of sweepItems || []) {
    if (item.alertType === "uninvoiced_revenue") {
      for (const a of item.alerts || []) {
        const d = deriveAlertSubjectAndCondition(a, {
          clientId,
          clientName,
          alertTypeOverride: item.alertType,
          categoryOverride: item.category,
          entityLookups: lookups,
        });
        if (d.entityFks.job_id) revenueJobIds.add(d.entityFks.job_id);
        const sk = a.stableJobKey || a.metadata?.stableJobKey;
        if (sk) revenueJobIds.add(`sk:${sk}`);
      }
    }
  }

  // Merge uncapped additions into sweepItems and coalesce by alertType so each runs in one atomic pass
  const effItemsMap = new Map();
  for (const it of sweepItems || []) {
    if (!it?.alertType) continue;
    const prev = effItemsMap.get(it.alertType);
    if (!prev) {
      effItemsMap.set(it.alertType, { ...it, alerts: [...(it.alerts || [])] });
    } else {
      prev.alerts.push(...(it.alerts || []));
    }
  }
  if (uncappedExtras.length > 0) {
    const prevSal = effItemsMap.get("salary_forecast_in_actual_month");
    if (prevSal) {
      prevSal.alerts.push(...uncappedExtras);
    } else {
      effItemsMap.set("salary_forecast_in_actual_month", {
        clientName,
        alertType: "salary_forecast_in_actual_month",
        category: "proactive",
        alerts: [...uncappedExtras],
      });
    }
  }
  const effItems = Array.from(effItemsMap.values());

  // Record original subject_key on loaded rows so in-place migrations update by PK
  for (const row of existingRows) {
    row._origSubjectKey = row.subject_key;
  }

  // 1. Auto-resolve inactive CRM discrepancies
  if (!hasActiveCrm) {
    for (const row of existingRows) {
      if (
        (row.alert_type.startsWith("crm") || row.alert_type === "crm") &&
        (row.status === "active" || row.status === "pending_automation")
      ) {
        row.status = "auto_resolved";
        row.auto_resolved_reason = `Client ${clientName} has no active CRM integration`;
        row.last_rechecked_at = nowIso;
        toUpsert.push(row);
        resolvedCount.autoResolved++;
      }
    }
  }

  // 2. Auto-resolve uninvoiced_new_job superseded by uninvoiced_revenue
  if (revenueJobIds.size > 0) {
    for (const row of existingRows) {
      if (
        row.alert_type === "uninvoiced_new_job" &&
        (row.status === "active" || row.status === "pending_automation")
      ) {
        const sk = row.payload?.stableJobKey || row.payload?.metadata?.stableJobKey;
        if ((row.job_id && revenueJobIds.has(row.job_id)) || (sk && revenueJobIds.has(`sk:${sk}`))) {
          row.status = "auto_resolved";
          row.auto_resolved_reason = "Superseded by completed job uninvoiced revenue alert";
          row.last_rechecked_at = nowIso;
          toUpsert.push(row);
          resolvedCount.autoResolved++;
        }
      }
    }
  }

  // 3. Process each swept alertType
  for (const item of effItems) {
    if (failedProactiveTypes instanceof Set && failedProactiveTypes.has(item.alertType)) {
      continue;
    }

    const freshKeys = new Set();
    const claimedExistingRows = new Set();
    const derivedAlerts = (item.alerts || []).map((alert) => {
      const derived = deriveAlertSubjectAndCondition(alert, {
        clientId,
        clientName,
        alertTypeOverride: item.alertType,
        categoryOverride: item.category,
        entityLookups: lookups,
      });
      freshKeys.add(`${derived.alertType}|${derived.subjectKey}`);
      return { alert, derived, existing: null };
    });

    // Pre-match & claim best existing row per alert BEFORE auto-resolve so legacy fingerprint
    // matches (e.g. acc_inv_no:1193 -> acc_inv:<uuid> or crm_app_hash -> crm_deal) never
    // get auto-resolved and revived in the same pass.
    for (const entry of derivedAlerts) {
      const { alert, derived } = entry;
      const fpSet = new Set();
      if (derived.legacyFingerprintHash) fpSet.add(derived.legacyFingerprintHash);
      if (alert?._legacyFingerprint) fpSet.add(String(alert._legacyFingerprint).trim());
      if (Array.isArray(alert?._matchedLegacyFingerprints)) {
        for (const h of alert._matchedLegacyFingerprints) {
          if (h) fpSet.add(String(h).trim());
        }
      }

      const candidates = existingRows.filter((row) => {
        if (claimedExistingRows.has(row)) return false;
        if (row.alert_type !== derived.alertType) return false;
        if (row.subject_key === derived.subjectKey) return true;
        if (row.legacy_fingerprint_hash && fpSet.has(row.legacy_fingerprint_hash)) return true;
        return false;
      });

      if (candidates.length === 0) continue;

      candidates.sort((a, b) => {
        const pd = reconcileStatusPriority_(b.status) - reconcileStatusPriority_(a.status);
        if (pd !== 0) return pd;
        const exactDiff = (b.subject_key === derived.subjectKey ? 1 : 0) - (a.subject_key === derived.subjectKey ? 1 : 0);
        if (exactDiff !== 0) return exactDiff;
        return (Date.parse(String(b.last_seen_at || "")) || 0) - (Date.parse(String(a.last_seen_at || "")) || 0);
      });

      const winner = candidates[0];
      entry.existing = winner;
      claimedExistingRows.add(winner);

      // Supersede lower-priority duplicate active/pending rows sharing the same identity
      for (const dup of candidates.slice(1)) {
        claimedExistingRows.add(dup);
        if (dup.status === "active" || dup.status === "pending_automation") {
          dup.status = "auto_resolved";
          dup.auto_resolved_reason = "Superseded by handled alert row";
          dup.last_rechecked_at = nowIso;
          dup.history = appendHistoryEntry_(dup.history, {
            at: nowIso,
            event: "superseded_duplicate",
            status: "auto_resolved",
          });
          toUpsert.push(dup);
          resolvedCount.autoResolved++;
        }
      }
    }

    const migrateSubjectKeyIfSafe_ = (row, nextSubjectKey) => {
      if (!row || !nextSubjectKey || row.subject_key === nextSubjectKey) return false;
      const ownedByOther = existingRows.some(
        (other) =>
          other !== row &&
          other.alert_type === row.alert_type &&
          other.subject_key === nextSubjectKey
      );
      if (ownedByOther) return false;
      byTypeSubject.delete(`${row.alert_type}|${row.subject_key}`);
      row.subject_key = nextSubjectKey;
      byTypeSubject.set(`${row.alert_type}|${row.subject_key}`, row);
      return true;
    };

    const isAutoResolvableType =
      item.category === "discrepancy" ||
      item.category === "proactive" ||
      item.alertType === "expenseUnreconGaps" ||
      item.alertType === "invoiceStaleUnsentChanges";

    if (isAutoResolvableType) {
      for (const row of existingRows) {
        if (row.alert_type !== item.alertType) continue;
        if (claimedExistingRows.has(row)) continue;
        const compositeKey = `${row.alert_type}|${row.subject_key}`;
        if (freshKeys.has(compositeKey)) continue;
        const eligible =
          row.status === "active" ||
          row.status === "pending_automation" ||
          row.status === "snoozed" ||
          (item.category === "discrepancy" && row.status === "accepted" && !row.ignore_reason);
        if (!eligible) continue;

        if (row.status === "snoozed") {
          row.status = "snoozed_resolved";
          row.auto_resolved_reason = "Underlying alert condition no longer detected";
        } else if (row.status === "accepted") {
          row.status = "auto_resolved";
          row.was_accepted = true;
          row.actioned_at = row.actioned_at || row.last_seen_at || nowIso;
        } else {
          row.status = "auto_resolved";
          row.auto_resolved_reason = "Underlying alert condition no longer detected";
        }
        row.last_rechecked_at = nowIso;
        row.history = appendHistoryEntry_(row.history, {
          at: nowIso,
          event: "auto_resolved",
          status: row.status,
        });
        toUpsert.push(row);
        resolvedCount.autoResolved++;
      }
    }

    for (const { alert, derived, existing: preMatched } of derivedAlerts) {
      const compositeKey = `${derived.alertType}|${derived.subjectKey}`;
      const existing = preMatched || null;

      const rawSummary = typeof alert.summary === "object" && alert.summary !== null
        ? alert.summary.summary
        : (alert.summary || alert.heading || alert.detail || `${derived.alertType} - ${clientName}`);
      const summary = String(rawSummary || `${derived.alertType} - ${clientName}`).slice(0, 1000);
      const { _fingerprint, _legacyFingerprint, _matchedLegacyFingerprints, ...snapshotClean } = alert || {};
      snapshotClean.detectedAt = nowIso;
      if (derived.category === "discrepancy") {
        snapshotClean.flagType = derived.alertType;
        snapshotClean.alertType = derived.alertType;
      }

      if (!existing) {
        const initialStatus = evaluatePulseAlertAutomationStatus_(
          derived.alertType,
          derived.category,
          clientMeta,
          nowMs,
          null,
          nowMs
        );
        const newRow = buildRowFromDerived_(derived, {
          status: initialStatus,
          alert_summary: summary,
          beyond_legacy_grid_cap: Boolean(alert?.beyondLegacyGridCap),
          payload: snapshotClean,
          first_seen_at: nowIso,
          last_seen_at: nowIso,
          last_rechecked_at: nowIso,
          history: [{ at: nowIso, event: "created", status: initialStatus }],
        });
        byTypeSubject.set(compositeKey, newRow);
        if (newRow.legacy_fingerprint_hash) byLegacyFp.set(newRow.legacy_fingerprint_hash, newRow);
        existingRows.push(newRow);
        toUpsert.push(newRow);
        resolvedCount.created++;
        continue;
      }

      // Case 1: Auto-resolved snoozed alert returning
      if (existing.status === "snoozed_resolved") {
        if (existing.auto_resolved_reason) {
          existing.status = "snoozed";
          existing.auto_resolved_reason = "";
          existing.further_notes = [
            ...(Array.isArray(existing.further_notes) ? existing.further_notes : []),
            {
              timestamp: nowIso,
              text: "[Auto-reopened] Underlying alert condition detected again.",
              system: true,
            },
          ];
          migrateSubjectKeyIfSafe_(existing, derived.subjectKey);
          existing.alert_summary = summary;
          existing.condition_hash = derived.conditionHash;
          existing.legacy_fingerprint_hash = derived.legacyFingerprintHash;
          existing.last_rechecked_at = nowIso;
          existing.last_seen_at = nowIso;
          existing.payload = { ...(existing.payload || {}), ...snapshotClean };
          toUpsert.push(existing);
          resolvedCount.revived++;
        }
        continue;
      }

      // Case 2: Auto-resolved regular alert returning (never revive alerts with an ignore reason)
      if (existing.status === "auto_resolved" && !existing.ignore_reason) {
        const revivedStatus = evaluatePulseAlertAutomationStatus_(
          derived.alertType,
          derived.category,
          clientMeta,
          nowMs,
          null,
          nowMs
        );
        migrateSubjectKeyIfSafe_(existing, derived.subjectKey);
        existing.status = revivedStatus;
        existing.auto_resolved_reason = "";
        existing.alert_summary = summary;
        existing.condition_hash = derived.conditionHash;
        existing.legacy_fingerprint_hash = derived.legacyFingerprintHash;
        existing.last_rechecked_at = nowIso;
        existing.last_seen_at = nowIso;
        existing.payload = {
          ...snapshotClean,
          ...(Array.isArray(existing.further_notes) && existing.further_notes.length > 0
            ? { furtherNotes: existing.further_notes }
            : {}),
        };
        existing.history = appendHistoryEntry_(existing.history, {
          at: nowIso,
          event: "revived",
          status: revivedStatus,
        });
        toUpsert.push(existing);
        resolvedCount.revived++;
        continue;
      }

      // Case 3: Ignored or accepted alert — match triageSweepService.js verbatim
      if (existing.status === "ignored" || existing.status === "accepted" || existing.ignore_reason) {
        let situationChanged = false;
        let revivalChanges = [];
        const oldPayload = existing.payload && typeof existing.payload === "object" ? existing.payload : {};
        const isLegacyMatch = Boolean(
          existing.legacy_fingerprint_hash &&
          alert?._fingerprint &&
          existing.legacy_fingerprint_hash !== alert._fingerprint &&
          existing.legacy_fingerprint_hash === alert?._legacyFingerprint
        );

        if (derived.alertType === "autolog_error" || derived.alertType === "infinite_loop") {
          if (isLegacyMatch && !oldPayload.timestamp && !oldPayload.occurrenceCount) {
            situationChanged = true;
          } else {
            const newerTs = evaluateTimestampNewer_(alert.timestamp, oldPayload.timestamp);
            const higherOcc =
              alert.occurrenceCount &&
              oldPayload.occurrenceCount &&
              Number(alert.occurrenceCount) > Number(oldPayload.occurrenceCount);
            situationChanged = Boolean(newerTs || higherOcc);
          }
        } else if (derived.category === "info") {
          if (isLegacyMatch && !oldPayload.timestamp) {
            situationChanged = true;
          } else {
            situationChanged = evaluateTimestampNewer_(alert.timestamp, oldPayload.timestamp);
          }
        } else if (derived.category === "proactive" && existing.status === "accepted") {
          const evalRes = evaluateProactiveAcceptedSituationChange_(alert, oldPayload, { isLegacyMatch });
          situationChanged = evalRes.situationChanged;
          revivalChanges = evalRes.changes;
        }

        if (situationChanged) {
          const prevIgnore = existing.ignore_reason
            ? { ignoreReason: existing.ignore_reason, changeReason: "underlying data updated" }
            : existing.previous_ignore_reason;
          const rawReason = revivalChanges.length > 0 ? revivalChanges.join("; ") : "Underlying figures changed";
          const changeReason = rawReason.charAt(0).toUpperCase() + rawReason.slice(1);
          const prevAck = derived.category === "proactive" && existing.status === "accepted"
            ? {
              acknowledgedAt: existing.actioned_at || existing.last_seen_at || "",
              acknowledgedBy: existing.actioned_by_name || existing.actioned_by_email || "",
              changeReason,
            }
            : existing.previous_ack_info;

          const resurfacedStatus = evaluatePulseAlertAutomationStatus_(
            derived.alertType,
            derived.category,
            clientMeta,
            nowMs,
            null,
            nowMs
          );
          migrateSubjectKeyIfSafe_(existing, derived.subjectKey);
          existing.status = resurfacedStatus;
          existing.previous_ignore_reason = prevIgnore || null;
          existing.previous_ack_info = prevAck || null;
          existing.condition_hash = derived.conditionHash;
          existing.legacy_fingerprint_hash = derived.legacyFingerprintHash;
          existing.alert_summary = summary;
          existing.payload = snapshotClean;
          existing.last_rechecked_at = nowIso;
          existing.last_seen_at = nowIso;
          existing.history = appendHistoryEntry_(existing.history, {
            at: nowIso,
            event: "resurfaced_condition_changed",
            status: resurfacedStatus,
          });
          toUpsert.push(existing);
          resolvedCount.revived++;
        } else {
          const migratedKey = migrateSubjectKeyIfSafe_(existing, derived.subjectKey);
          if (
            migratedKey ||
            existing.legacy_fingerprint_hash !== derived.legacyFingerprintHash ||
            existing.condition_hash !== derived.conditionHash
          ) {
            existing.legacy_fingerprint_hash = derived.legacyFingerprintHash;
            existing.condition_hash = derived.conditionHash;
            existing.last_rechecked_at = nowIso;
            toUpsert.push(existing);
            resolvedCount.updated++;
          }
        }
        continue;
      }

      // Case 4: Active / snoozed / pending_automation — check snooze & pending_automation expiry
      let wokeSnooze = false;
      let wokePendingAuto = false;
      if (existing.status === "snoozed") {
        const snoozeMs = existing.snoozed_until ? Date.parse(existing.snoozed_until) : NaN;
        if (!existing.snoozed_until || (Number.isFinite(snoozeMs) && snoozeMs <= nowMs)) {
          existing.status = "active";
          existing.snoozed_until = null;
          existing.further_notes = [
            ...(Array.isArray(existing.further_notes) ? existing.further_notes : []),
            {
              timestamp: nowIso,
              text: "Snooze expired — returned to active alerts.",
              system: true,
            },
          ];
          wokeSnooze = true;
        }
      } else if (existing.status === "pending_automation") {
        const firstSeenMs = existing.first_seen_at ? Date.parse(existing.first_seen_at) : null;
        const detectedAtMs = existing.payload?.detectedAt
          ? Date.parse(existing.payload.detectedAt)
          : (firstSeenMs || nowMs);
        const evalStatus = evaluatePulseAlertAutomationStatus_(
          derived.alertType,
          derived.category,
          clientMeta,
          Number.isFinite(detectedAtMs) ? detectedAtMs : nowMs,
          Number.isFinite(firstSeenMs) ? firstSeenMs : null,
          nowMs
        );
        if (evalStatus === "active") {
          existing.status = "active";
          wokePendingAuto = true;
        }
      }

      const migratedKeyActive = migrateSubjectKeyIfSafe_(existing, derived.subjectKey);
      const changed =
        migratedKeyActive ||
        wokeSnooze ||
        wokePendingAuto ||
        existing.condition_hash !== derived.conditionHash ||
        existing.alert_summary !== summary ||
        existing.legacy_fingerprint_hash !== derived.legacyFingerprintHash ||
        existing.job_id !== derived.entityFks.job_id;

      if (changed) {
        existing.condition_hash = derived.conditionHash;
        existing.legacy_fingerprint_hash = derived.legacyFingerprintHash;
        existing.alert_summary = summary;
        existing.job_id = derived.entityFks.job_id ?? existing.job_id;
        existing.accounting_invoice_id =
          derived.entityFks.accounting_invoice_id ?? existing.accounting_invoice_id;
        existing.accounting_direct_cost_id =
          derived.entityFks.accounting_direct_cost_id ?? existing.accounting_direct_cost_id;
        existing.crm_deal_id = derived.entityFks.crm_deal_id ?? existing.crm_deal_id;
        existing.payload = {
          ...(existing.payload || {}),
          ...snapshotClean,
          detectedAt: existing.payload?.detectedAt || existing.first_seen_at || nowIso,
        };
        existing.last_rechecked_at = nowIso;
        existing.last_seen_at = nowIso;
        if (wokeSnooze || wokePendingAuto) {
          existing.history = appendHistoryEntry_(existing.history, {
            at: nowIso,
            event: wokeSnooze ? "snooze_expired" : "pending_automation_woken",
            status: "active",
          });
          resolvedCount.woken++;
        } else {
          resolvedCount.updated++;
        }
        toUpsert.push(existing);
      }
    }
  }

  // Deduplicate by (client_id, alert_type, subject_key) without letting lower-priority
  // entries overwrite handled (ignored/accepted/snoozed) rows, and update migrated rows by PK.
  const bestByKey = new Map();
  for (const row of toUpsert) {
    const k = `${row.client_id}|${row.alert_type}|${row.subject_key}`;
    const prev = bestByKey.get(k);
    if (!prev) {
      bestByKey.set(k, row);
      continue;
    }
    const pDiff = reconcileStatusPriority_(row.status) - reconcileStatusPriority_(prev.status);
    if (pDiff >= 0) {
      bestByKey.set(k, row);
    }
  }

  const inPlaceUpdates = [];
  const deduped = [];
  for (const row of bestByKey.values()) {
    const { id: rowId, _origSubjectKey, ...rawPayload } = row;
    const cleanPayload = sanitizeAlertRowFks_(rawPayload, lookups);
    if (rowId && _origSubjectKey && _origSubjectKey !== row.subject_key) {
      inPlaceUpdates.push({ id: rowId, payload: cleanPayload });
    } else {
      deduped.push(cleanPayload);
    }
  }

  for (const upd of inPlaceUpdates) {
    const { error } = await sb
      .from("pulse_alerts")
      .update(upd.payload)
      .eq("id", upd.id);
    if (error) {
      throw new Error(`pulse_alerts in-place subject_key migration failed (${clientName}): ${error.message}`);
    }
  }

  for (let i = 0; i < deduped.length; i += 200) {
    const chunk = deduped.slice(i, i + 200);
    const { error } = await sb
      .from("pulse_alerts")
      .upsert(chunk, { onConflict: "client_id,alert_type,subject_key" });
    if (error) {
      throw new Error(`pulse_alerts upsert failed (${clientName}): ${error.message}`);
    }
  }

  return {
    skipped: false,
    upserted: deduped.length + inPlaceUpdates.length,
    uncappedAdditions: uncappedExtras.length,
    ...resolvedCount,
  };
}

/**
 * Best-effort dual-write mirror when one or more alerts are ignored.
 */
export async function mirrorIgnoreAlertsToPulseAlerts({
  alerts = [],
  ignoreReason = "",
  reviewAfterDate = "",
  permanentlyIgnoredInInbox = false,
  sessionUser = null,
} = {}) {
  try {
    const sb = getSupabaseAdmin();
    if (!sb || !Array.isArray(alerts) || alerts.length === 0) return { skipped: true };
    const schema = await checkPulseAlertsSchemaStatus(sb);
    if (!schema.alertsTableReady) return { skipped: true, reason: "schema_not_ready" };

    const nowIso = new Date().toISOString();
    const clientCache = new Map();
    const lookupCache = new Map();
    const batch = [];

    for (const alert of alerts) {
      if (!alert?.clientName) continue;
      const cKey = String(alert.clientName).trim().toLowerCase();
      if (!clientCache.has(cKey)) {
        const cl = await resolveClientRow_(sb, { clientName: alert.clientName });
        clientCache.set(cKey, cl);
        if (cl?.id) lookupCache.set(cl.id, await loadClientAlertEntityLookups(sb, cl.id));
      }
      const cl = clientCache.get(cKey);
      if (!cl?.id) continue;

      const derived = deriveAlertSubjectAndCondition(alert, {
        clientId: cl.id,
        clientName: cl.client_name,
        entityLookups: lookupCache.get(cl.id) || null,
      });
      const summary = typeof alert.summary === "object" && alert.summary !== null
        ? (alert.summary.summary || "")
        : String(alert.summary || alert.heading || alert.detail || "");

      batch.push(
        buildRowFromDerived_(derived, {
          status: "ignored",
          handled_condition_hash: derived.conditionHash,
          alert_summary: summary,
          ignore_reason: String(ignoreReason || ""),
          review_after_date: reviewAfterDate || "",
          permanently_ignored_in_inbox: Boolean(permanentlyIgnoredInInbox),
          payload: { ...safeJsonParse_(alert.dataSnapshot, alert), ignoreReason },
          actioned_at: nowIso,
          actioned_by_email: String(sessionUser?.email || ""),
          actioned_by_name: String(sessionUser?.name || ""),
          action_kind: "acknowledged",
          action_taken: "Ignored",
          last_rechecked_at: nowIso,
          history: [{ at: nowIso, event: "ignored", by: sessionUser?.email || "" }],
        })
      );
    }

    for (let i = 0; i < batch.length; i += 200) {
      const { error } = await sb
        .from("pulse_alerts")
        .upsert(batch.slice(i, i + 200), { onConflict: "client_id,alert_type,subject_key" });
      if (error) throw new Error(error.message);
    }
    return { skipped: false, mirrored: batch.length };
  } catch (err) {
    console.warn("[mirrorIgnoreAlertsToPulseAlerts] warning:", err?.message || err);
    await import("./alertsParityWatchdogService.js")
      .then(({ notifyShadowAlertsRuntimeError }) =>
        notifyShadowAlertsRuntimeError({
          clientName: alerts?.[0]?.clientName || "",
          source: "mirrorIgnoreAlertsToPulseAlerts",
          errorMessage: err?.message || String(err),
        })
      )
      .catch(() => {});
    return { skipped: true, error: err?.message || String(err) };
  }
}

export async function mirrorUnignoreAlertToPulseAlerts({ fingerprintHash = "", clientName = "" } = {}) {
  try {
    const sb = getSupabaseAdmin();
    if (!sb || !fingerprintHash) return { skipped: true };
    const schema = await checkPulseAlertsSchemaStatus(sb);
    if (!schema.alertsTableReady) return { skipped: true, reason: "schema_not_ready" };

    let q = sb
      .from("pulse_alerts")
      .update({
        status: "active",
        ignore_reason: "",
        review_after_date: "",
        handled_condition_hash: "",
        permanently_ignored_in_inbox: false,
        last_rechecked_at: new Date().toISOString(),
      })
      .eq("legacy_fingerprint_hash", fingerprintHash);
    if (clientName) {
      const cl = await resolveClientRow_(sb, { clientName });
      if (cl?.id) q = q.eq("client_id", cl.id);
    }
    const { error } = await q;
    if (error) throw new Error(error.message);
    return { skipped: false };
  } catch (err) {
    console.warn("[mirrorUnignoreAlertToPulseAlerts] warning:", err?.message || err);
    await import("./alertsParityWatchdogService.js")
      .then(({ notifyShadowAlertsRuntimeError }) =>
        notifyShadowAlertsRuntimeError({
          clientName,
          source: "mirrorUnignoreAlertToPulseAlerts",
          errorMessage: err?.message || String(err),
        })
      )
      .catch(() => {});
    return { skipped: true, error: err?.message || String(err) };
  }
}

export async function mirrorAcceptedAlertToPulseAlerts({
  alert,
  fingerprintHash = "",
  alertType = "",
  category = "",
  clientName = "",
  summary = "",
  actionTaken = "Actioned",
  actionKind = "actioned",
  sessionUser = null,
} = {}) {
  try {
    const sb = getSupabaseAdmin();
    const effClientName = clientName || alert?.clientName || "";
    if (!sb || (!alert && !fingerprintHash)) return { skipped: true };
    const schema = await checkPulseAlertsSchemaStatus(sb);
    if (!schema.alertsTableReady) return { skipped: true, reason: "schema_not_ready" };

    const nowIso = new Date().toISOString();
    if (alert && effClientName) {
      const cl = await resolveClientRow_(sb, { clientName: effClientName });
      if (!cl?.id) return { skipped: true };
      const lookups = await loadClientAlertEntityLookups(sb, cl.id);
      const derived = deriveAlertSubjectAndCondition(
        { ...alert, ...(fingerprintHash ? { fingerprintHash } : {}) },
        {
          clientId: cl.id,
          clientName: cl.client_name,
          alertTypeOverride: alertType,
          categoryOverride: category,
          entityLookups: lookups,
        }
      );
      const effSummary = summary || (typeof alert.summary === "string" ? alert.summary : alert.summary?.summary || alert.heading || "");
      const { error: upsertErr } = await sb.from("pulse_alerts").upsert(
        buildRowFromDerived_(derived, {
          status: "accepted",
          handled_condition_hash: derived.conditionHash,
          alert_summary: effSummary,
          payload: safeJsonParse_(alert.dataSnapshot, alert),
          actioned_at: nowIso,
          actioned_by_email: String(sessionUser?.email || ""),
          actioned_by_name: String(sessionUser?.name || ""),
          action_kind: actionKind === "actioned" ? "actioned" : "acknowledged",
          action_taken: String(actionTaken || "Actioned"),
          last_rechecked_at: nowIso,
        }),
        { onConflict: "client_id,alert_type,subject_key" }
      );
      if (upsertErr) throw new Error(upsertErr.message);
      return { skipped: false };
    }

    const { error: updErr } = await sb
      .from("pulse_alerts")
      .update({
        status: "accepted",
        actioned_at: nowIso,
        actioned_by_email: String(sessionUser?.email || ""),
        actioned_by_name: String(sessionUser?.name || ""),
        action_kind: actionKind === "actioned" ? "actioned" : "acknowledged",
        action_taken: String(actionTaken || "Actioned"),
        last_rechecked_at: nowIso,
      })
      .eq("legacy_fingerprint_hash", fingerprintHash);
    if (updErr) throw new Error(updErr.message);
    return { skipped: false };
  } catch (err) {
    console.warn("[mirrorAcceptedAlertToPulseAlerts] warning:", err?.message || err);
    await import("./alertsParityWatchdogService.js")
      .then(({ notifyShadowAlertsRuntimeError }) =>
        notifyShadowAlertsRuntimeError({
          clientName: clientName || alert?.clientName || "",
          source: "mirrorAcceptedAlertToPulseAlerts",
          errorMessage: err?.message || String(err),
        })
      )
      .catch(() => {});
    return { skipped: true, error: err?.message || String(err) };
  }
}

export async function mirrorSnoozeTaskMutationToPulseAlerts({
  op = "snooze", // "snooze" | "unsnooze" | "resolve" | "note"
  fingerprintHash = "",
  fingerprintHashes = [],
  clientName = "",
  alert = null,
  snoozedUntil = null,
  noteText = "",
  sessionUser = null,
} = {}) {
  try {
    const sb = getSupabaseAdmin();
    if (!sb) return { skipped: true };
    const schema = await checkPulseAlertsSchemaStatus(sb);
    if (!schema.alertsTableReady) return { skipped: true, reason: "schema_not_ready" };

    const nowIso = new Date().toISOString();
    const hashes = [
      ...(fingerprintHash ? [fingerprintHash] : []),
      ...(Array.isArray(fingerprintHashes) ? fingerprintHashes : []),
    ].filter(Boolean);

    if (op === "snooze" && alert && (clientName || alert.clientName)) {
      const cl = await resolveClientRow_(sb, { clientName: clientName || alert.clientName });
      if (!cl?.id) return { skipped: true };
      const lookups = await loadClientAlertEntityLookups(sb, cl.id);
      const derived = deriveAlertSubjectAndCondition(
        { ...alert, ...(fingerprintHash ? { fingerprintHash } : {}) },
        { clientId: cl.id, clientName: cl.client_name, entityLookups: lookups }
      );
      const snoozedTs = toIsoOrNull_(snoozedUntil);
      const rowPayload = buildRowFromDerived_(derived, {
        status: "snoozed",
        snoozed_until: snoozedTs,
        task_note: String(noteText || alert.taskNote || ""),
        alert_summary: typeof alert.summary === "string" ? alert.summary : (alert.summary?.summary || alert.heading || ""),
        payload: safeJsonParse_(alert.dataSnapshot, alert),
        last_rechecked_at: nowIso,
      });
      const { data: savedAlert, error: upsertErr } = await sb
        .from("pulse_alerts")
        .upsert(rowPayload, { onConflict: "client_id,alert_type,subject_key" })
        .select("id")
        .maybeSingle();
      if (upsertErr) throw new Error(upsertErr.message);

      if (schema.tasksFkReady && savedAlert?.id && derived.legacyFingerprintHash) {
        const { error: taskLinkErr } = await sb
          .from("pma_tasks")
          .update({
            client_id: cl.id,
            alert_id: savedAlert.id,
            subject_key: derived.subjectKey,
            snoozed_until_ts: snoozedTs,
          })
          .eq("fingerprint_hash", derived.legacyFingerprintHash);
        if (taskLinkErr) throw new Error(taskLinkErr.message);
      }
      return { skipped: false };
    }

    if (hashes.length === 0) return { skipped: true };

    if (op === "unsnooze") {
      const { error: unsnoozeErr } = await sb
        .from("pulse_alerts")
        .update({ status: "active", snoozed_until: null, last_rechecked_at: nowIso })
        .in("legacy_fingerprint_hash", hashes);
      if (unsnoozeErr) throw new Error(unsnoozeErr.message);
      if (schema.tasksFkReady) {
        const { error: taskUnsnoozeErr } = await sb
          .from("pma_tasks")
          .update({ snoozed_until_ts: null })
          .in("fingerprint_hash", hashes);
        if (taskUnsnoozeErr) throw new Error(taskUnsnoozeErr.message);
      }
    } else if (op === "resolve") {
      const { error: resolveErr } = await sb
        .from("pulse_alerts")
        .update({
          status: "snoozed_resolved",
          auto_resolved_reason: "",
          actioned_at: nowIso,
          actioned_by_email: String(sessionUser?.email || ""),
          actioned_by_name: String(sessionUser?.name || ""),
          last_rechecked_at: nowIso,
        })
        .in("legacy_fingerprint_hash", hashes);
      if (resolveErr) throw new Error(resolveErr.message);
    } else if (op === "note" && noteText) {
      const { data: existing } = await fetchAllPagedRows(() =>
        sb
          .from("pulse_alerts")
          .select("id, further_notes")
          .in("legacy_fingerprint_hash", hashes)
          .order("id", { ascending: true })
      );
      for (const r of existing || []) {
        const nextNotes = [
          ...(Array.isArray(r.further_notes) ? r.further_notes : []),
          {
            timestamp: nowIso,
            text: String(noteText).trim(),
            authorName: String(sessionUser?.name || sessionUser?.email || "User"),
          },
        ];
        const { error: noteErr } = await sb
          .from("pulse_alerts")
          .update({ further_notes: nextNotes, last_rechecked_at: nowIso })
          .eq("id", r.id);
        if (noteErr) throw new Error(noteErr.message);
      }
    }

    return { skipped: false };
  } catch (err) {
    console.warn("[mirrorSnoozeTaskMutationToPulseAlerts] warning:", err?.message || err);
    await import("./alertsParityWatchdogService.js")
      .then(({ notifyShadowAlertsRuntimeError }) =>
        notifyShadowAlertsRuntimeError({
          clientName: clientName || alert?.clientName || "",
          source: `mirrorSnoozeTaskMutationToPulseAlerts:${op}`,
          errorMessage: err?.message || String(err),
        })
      )
      .catch(() => {});
    return { skipped: true, error: err?.message || String(err) };
  }
}

/**
 * Reopens accepted missing-item alerts in `pulse_alerts` using indexed entity
 * lookups (zero regex text scanning).
 */
export async function mirrorReopenUnassignedToPulseAlerts({
  clientName = "",
  invoiceNos = [],
  expenseIds = [],
} = {}) {
  try {
    const sb = getSupabaseAdmin();
    if (!sb || !clientName) return { skipped: true };
    const schema = await checkPulseAlertsSchemaStatus(sb);
    if (!schema.alertsTableReady) return { skipped: true, reason: "schema_not_ready" };

    const cl = await resolveClientRow_(sb, { clientName });
    if (!cl?.id) return { skipped: true };

    const lookups = await loadClientAlertEntityLookups(sb, cl.id);
    const invIds = [];
    const expSubjectKeys = [];
    for (const no of invoiceNos || []) {
      const k = normRef_(no);
      const id = lookups.accInvByNumber.get(k);
      if (id) invIds.push(id);
    }
    for (const eid of expenseIds || []) {
      const k = normRef_(eid);
      if (k) expSubjectKeys.push(`dir_tx:${k}`);
    }

    const nowIso = new Date().toISOString();
    let reopened = 0;
    if (invIds.length > 0) {
      const { data: rows } = await fetchAllPagedRows(() =>
        sb
          .from("pulse_alerts")
          .select("id")
          .eq("client_id", cl.id)
          .eq("status", "accepted")
          .eq("ignore_reason", "")
          .in("accounting_invoice_id", invIds)
          .order("id", { ascending: true })
      );
      if (rows?.length) {
        const { error: invErr } = await sb
          .from("pulse_alerts")
          .update({ status: "auto_resolved", auto_resolved_reason: "Unassigned from job", last_rechecked_at: nowIso })
          .in("id", rows.map((r) => r.id));
        if (invErr) throw new Error(invErr.message);
        reopened += rows.length;
      }
    }
    if (expSubjectKeys.length > 0) {
      const { data: rows } = await fetchAllPagedRows(() =>
        sb
          .from("pulse_alerts")
          .select("id")
          .eq("client_id", cl.id)
          .eq("status", "accepted")
          .eq("ignore_reason", "")
          .in("subject_key", expSubjectKeys)
          .order("id", { ascending: true })
      );
      if (rows?.length) {
        const { error: expErr } = await sb
          .from("pulse_alerts")
          .update({ status: "auto_resolved", auto_resolved_reason: "Unassigned from job/outgoings", last_rechecked_at: nowIso })
          .in("id", rows.map((r) => r.id));
        if (expErr) throw new Error(expErr.message);
        reopened += rows.length;
      }
    }
    return { skipped: false, reopened };
  } catch (err) {
    console.warn("[mirrorReopenUnassignedToPulseAlerts] warning:", err?.message || err);
    await import("./alertsParityWatchdogService.js")
      .then(({ notifyShadowAlertsRuntimeError }) =>
        notifyShadowAlertsRuntimeError({
          clientName,
          source: "mirrorReopenUnassignedToPulseAlerts",
          errorMessage: err?.message || String(err),
        })
      )
      .catch(() => {});
    return { skipped: true, error: err?.message || String(err) };
  }
}

/**
 * Updates `alerts_exec_mode` for a tenant, enforcing the 21-day clean shadow
 * burn-in gate before promoting live tenants to `relational_read` or `relational_only`.
 */
export async function setClientAlertsExecMode(
  clientName,
  mode,
  { forceOverride = false, supabase: injectedSb = null } = {}
) {
  const targetMode = String(mode || "").trim().toLowerCase();
  if (!VALID_ALERTS_EXEC_MODES.includes(targetMode)) {
    throw new Error(
      `Invalid alerts_exec_mode "${mode}". Expected one of ${VALID_ALERTS_EXEC_MODES.join(", ")}.`
    );
  }
  const sb = injectedSb || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");

  const schema = await checkPulseAlertsSchemaStatus(sb, { forceRefresh: true });
  if (targetMode !== "legacy" && !schema.alertsTableReady) {
    throw new Error("Migration 0061 must be applied in Supabase before enabling relational alerts modes.");
  }

  const cl = await resolveClientRow_(sb, { clientName });
  if (!cl?.id) throw new Error(`Client "${clientName}" not found.`);

  const isCanary = matchesClientName("APPTEST", cl.client_name);
  if ((targetMode === "relational_read" || targetMode === "relational_only") && !forceOverride && !isCanary) {
    const { verifyRelationalAlertsParity, getAlertsBurnInTelemetryStatus } = await import(
      "./alertsParityWatchdogService.js"
    );
    const burnIn = await getAlertsBurnInTelemetryStatus({ supabase: sb });
    const cleanDays = Number(burnIn?.consecutiveCleanDays || 0);
    if (cleanDays < ALERTS_SHADOW_BURNIN_REQUIRED_DAYS) {
      throw new Error(
        `Alerts 21-day shadow burn-in gate not yet met (${cleanDays}/${ALERTS_SHADOW_BURNIN_REQUIRED_DAYS} clean day(s)). Continue running in 'shadow' mode before promoting ${cl.client_name} to '${targetMode}'.`
      );
    }
    const parity = await verifyRelationalAlertsParity({
      clientName: cl.client_name,
      onlyActive: false,
      supabase: sb,
    });
    const rec = parity?.parityReport?.results?.[0];
    if (!rec || rec.error || !rec.matched) {
      throw new Error(
        `Alerts parity check failed for ${cl.client_name}: ${rec?.error || `${rec?.mismatchCount || 1} mismatch(es)`}`
      );
    }
  }

  const prevMeta = cl.metadata && typeof cl.metadata === "object" ? cl.metadata : {};
  const updatePayload = {
    metadata: {
      ...prevMeta,
      alerts_exec_mode: targetMode,
    },
  };
  if (schema.clientsModeColReady) {
    updatePayload.alerts_exec_mode = targetMode;
  }

  const { error: updErr } = await sb
    .from("clients")
    .update(updatePayload)
    .eq("id", cl.id);
  if (updErr) throw new Error(`Failed updating alerts_exec_mode: ${updErr.message}`);

  await import("./masterEngineCore.js")
    .then(({ invalidateSheetContextCache }) => invalidateSheetContextCache())
    .catch(() => {});

  return {
    success: true,
    clientName: cl.client_name,
    alertsExecMode: targetMode,
  };
}
