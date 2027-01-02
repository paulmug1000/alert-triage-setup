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

import { createHash } from "node:crypto";
import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { checkPulseAlertsSchemaStatus } from "./pulseAlertsSchemaStatus.js";
import {
  ALERTS_SHADOW_BURNIN_REQUIRED_DAYS,
  VALID_ALERTS_EXEC_MODES,
  NON_UNIQUE_CRM_EXT_ID_RE,
  collectSupersededNewJobKeys,
  filterSupersededNewJobSweepItems,
  consolidateSingletonAlertCandidates, createProactiveSweepSubjectMatcher,
  deriveAlertSubjectAndCondition,
  normalizeCanonicalAlertCategory,
  mapLegacyStatusToPulseAlertStatus,
  mapPulseAlertStatusToLegacyStatus,
  getClientAlertsExecMode,
  resolveLearnedAutoIgnoreForNewAlert,
} from "./relationalAlertsIdentityService.js";
export { mapLegacyStatusToPulseAlertStatus, mapPulseAlertStatusToLegacyStatus, getClientAlertsExecMode };
import {
  buildAlertFingerprintLegacy,
  buildCrmLegacyCompatFingerprints,
  extractCrmComparisonSnapshot,
  hasSemanticCrmDiscrepancyChange,
  normaliseForFingerprint,
} from "./alertFingerprint.js";
import { isActiveClientRow, matchesClientName, isAutoLogTimestampNewer, isRetiredAlertType } from "../utils/helpers.js";
import { buildPayrollOverrideSignature, computeStandingFutureSheetOverrideMap } from "../utils/salariesPeriodUtils.js";
import { readEntityMetaField } from "./phase12SchemaStatus.js";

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
  if (status === "ignored" || status === "accepted" || status === "snoozed") return 4;
  if (status === "active") return 3;
  if (status === "pending_automation") return 2;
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

const ALERTS_MODE_MAP_TTL_MS = 30_000;
let _alertsModeMapCache = null;
let _alertsModeMapCachedAt = 0;
let _alertsModeMapSb = null;

export function invalidateClientsAlertsExecModeCache() {
  _alertsModeMapCache = null;
  _alertsModeMapCachedAt = 0;
  _alertsModeMapSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidateAlertsModeCache = invalidateClientsAlertsExecModeCache;
}

function emptyModeMap_() {
  return {
    byClientId: new Map(),
    byClientNameLower: new Map(),
    relationalReadClients: [],
    relationalOnlyClientNamesLower: new Set(),
    allActiveRelationalRead: false,
    schemaReady: false,
    alertsTableReady: false,
    cachedOptionsReady: false,
    tasksFkReady: false,
  };
}

/**
 * Loads per-client `alerts_exec_mode` map with a 30s L1 cache.
 * Used by `alertMemory.js` for zero-overhead routing across `legacy` / `shadow` /
 * `relational_read` / `relational_only` mixed fleets.
 */
export async function loadClientsAlertsExecModeMap(injectedSb = null, { forceRefresh = false } = {}) {
  const sb = injectedSb || getSupabaseAdmin();
  if (!sb) return emptyModeMap_();

  const now = Date.now();
  if (
    !forceRefresh &&
    _alertsModeMapCache &&
    _alertsModeMapSb === sb &&
    now - _alertsModeMapCachedAt < ALERTS_MODE_MAP_TTL_MS
  ) {
    return _alertsModeMapCache;
  }

  const schema = await checkPulseAlertsSchemaStatus(sb);
  if (!schema.alertsTableReady) {
    const empty = { ...emptyModeMap_(), ...schema };
    _alertsModeMapCache = empty;
    _alertsModeMapCachedAt = now;
    _alertsModeMapSb = sb;
    return empty;
  }

  const selectCols = schema.clientsModeColReady
    ? "id, client_name, normalized_key, status, alerts_exec_mode, metadata"
    : "id, client_name, normalized_key, status, metadata";

  const { data: rows, error } = await fetchAllPagedRows(() =>
    sb.from("clients").select(selectCols).order("client_name", { ascending: true })
  );
  if (error || !Array.isArray(rows)) {
    return { ...emptyModeMap_(), ...schema };
  }

  const byClientId = new Map();
  const byClientNameLower = new Map();
  const relationalReadClients = [];
  const relationalOnlyClientNamesLower = new Set();
  let activeCount = 0;
  let activeRelReadCount = 0;

  for (const row of rows) {
    if (!row?.id) continue;
    const mode = getClientAlertsExecMode(row);
    const isActive = isActiveClientRow(row);
    const entry = {
      id: row.id,
      clientName: String(row.client_name || "").trim(),
      mode,
      isActive,
      metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {},
    };
    const lowerName = entry.clientName.toLowerCase();
    byClientId.set(entry.id, entry);
    if (lowerName) byClientNameLower.set(lowerName, entry);

    if (mode === "relational_read" || mode === "relational_only") {
      relationalReadClients.push({ id: entry.id, clientName: entry.clientName, mode });
    }
    if (mode === "relational_only" && lowerName) {
      relationalOnlyClientNamesLower.add(lowerName);
    }
    if (isActive) {
      activeCount++;
      if (mode === "relational_read" || mode === "relational_only") {
        activeRelReadCount++;
      }
    }
  }

  const result = {
    byClientId,
    byClientNameLower,
    relationalReadClients,
    relationalOnlyClientNamesLower,
    allActiveRelationalRead: activeCount > 0 && activeRelReadCount === activeCount,
    schemaReady: schema.schemaReady,
    alertsTableReady: schema.alertsTableReady,
    clientsModeColReady: schema.clientsModeColReady,
    tasksFkReady: schema.tasksFkReady,
    cachedOptionsReady: Boolean(schema.cachedOptionsReady),
  };
  _alertsModeMapCache = result;
  _alertsModeMapCachedAt = now;
  _alertsModeMapSb = sb;
  return result;
}

function extractCachedOptionsFromPulseRow_(row) {
  if (!row) return "";
  if (typeof row.cached_options_json === "string" && row.cached_options_json) {
    return row.cached_options_json;
  }
  const fallback = row.payload?._cachedOptionsJson;
  return typeof fallback === "string" ? fallback : "";
}

function applyCachedOptionsToPulseRow_(rowObj, cachedOptionsJson, cachedOptionsReady) {
  if (!rowObj || typeof rowObj !== "object") return rowObj;
  const keepOpts =
    rowObj.status === "active" ||
    rowObj.status === "pending_automation" ||
    rowObj.status === "snoozed";
  const effectiveOpts = keepOpts ? String(cachedOptionsJson || "") : "";

  const cleanPayload = rowObj.payload && typeof rowObj.payload === "object"
    ? { ...rowObj.payload }
    : {};
  delete cleanPayload._cachedOptionsJson;

  if (cachedOptionsReady) {
    rowObj.cached_options_json = effectiveOpts;
    rowObj.payload = cleanPayload;
  } else {
    delete rowObj.cached_options_json;
    if (effectiveOpts) {
      rowObj.payload = { ...cleanPayload, _cachedOptionsJson: effectiveOpts };
    } else {
      rowObj.payload = cleanPayload;
    }
  }
  return rowObj;
}

function buildPulseAlertSelectCols_(cachedOptionsReady) {
  return `id, client_id, client_name, category, alert_type, subject_key, condition_hash, handled_condition_hash, legacy_fingerprint_hash, legacy_alert_key, status, alert_summary, ignore_reason, previous_ignore_reason, previous_ack_info, review_after_date, snoozed_until, task_note, further_notes, job_id, secondary_job_id, job_invoice_id, job_expense_id, retainer_series_id, retainer_period_id, outgoing_item_id, contractor_entry_id, employee_id, accounting_invoice_id, accounting_direct_cost_id, crm_deal_id, period_ym, beyond_legacy_grid_cap, auto_resolved_reason, was_accepted, permanently_ignored_in_inbox, payload, history, first_seen_at, last_seen_at, last_rechecked_at, actioned_at, actioned_by_email, actioned_by_name, action_kind, action_taken${cachedOptionsReady ? ", cached_options_json" : ""}`;
}

function buildCompatFingerprintForPulseRow_(pulseRow) {
  const existing = String(pulseRow?.legacy_fingerprint_hash || "").trim();
  if (existing) return existing;
  return createHash("sha256")
    .update(`${pulseRow?.client_id || ""}|${pulseRow?.alert_type || ""}|${pulseRow?.subject_key || ""}`)
    .digest("hex")
    .slice(0, 16);
}

function mapPulseStatusToCompatMemoryStatus_(pulseRow) {
  const s = String(pulseRow?.status || "active").trim().toLowerCase();
  if (s === "active") return "cached";
  if (s === "snoozed") return "task";
  if (s === "snoozed_resolved") return "task_resolved";
  if (s === "pending_automation") return "pending_automation";
  if (s === "ignored") return "ignored";
  if (s === "accepted") return "accepted";
  if (s === "auto_resolved") {
    return String(pulseRow?.ignore_reason || "").trim() ? "superseded" : "auto_resolved";
  }
  return "cached";
}

function preserveExistingAlertFks_(rowObj, existing) {
  if (!rowObj || !existing) return rowObj;
  for (const col of ALERT_ENTITY_FK_COLUMNS) {
    if (!rowObj[col] && existing[col]) {
      rowObj[col] = existing[col];
    }
  }
  if (!rowObj.period_ym && existing.period_ym) {
    rowObj.period_ym = existing.period_ym;
  }
  return rowObj;
}

/**
 * Resolves a client row (`{ id, client_name, metadata }`) without selecting
 * `alerts_exec_mode` unless Migration `0061` is confirmed ready.
 */
async function resolveClientRow_(sb, { clientId = null, clientName = "" } = {}) {
  if (!sb) return null;
  const schema = await checkPulseAlertsSchemaStatus(sb);
  const cols = schema.clientsModeColReady
    ? "id, client_name, alerts_exec_mode, metadata"
    : "id, client_name, metadata";
  if (clientId && UUID_RE.test(String(clientId))) {
    const { data } = await sb
      .from("clients")
      .select(cols)
      .eq("id", clientId)
      .maybeSingle();
    if (data?.id) return data;
  }
  const cleanName = String(clientName || "").trim();
  if (!cleanName) return null;
  const { data } = await sb
    .from("clients")
    .select(cols)
    .eq("client_name", cleanName)
    .maybeSingle();
  return data?.id ? data : null;
}

function createEmptyAlertEntityLookups_() {
  return {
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
    crmByCode: new Map(),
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
}

function populateAlertEntityLookups_(target, {
  jobs = [],
  jobInvs = [],
  jobExps = [],
  retainerSeries = [],
  retainerPeriods = [],
  outgs = [],
  contrs = [],
  emps = [],
  accInvs = [],
  accDirs = [],
  crmDeals = [],
} = {}) {
  const setUnambiguous_ = (map, key, id) => {
    if (!key || !id) return;
    if (!map.has(key)) map.set(key, id);
    else if (map.get(key) !== id) map.set(key, null);
  };

  for (const j of jobs || []) {
    if (j.id) {
      target.liveIds.job_id.add(j.id);
      target.liveIds.secondary_job_id.add(j.id);
    }
    const tab = normStr_(j.tab_type) === "pipeline" ? "pipeline" : "confirmed";
    const code = normStr_(j.project_code);
    const cust = normStr_(j.customer_name);
    const name = normStr_(j.job_name);
    const startNorm = normaliseForFingerprint(String(j.start_date || ""));
    if (code) setUnambiguous_(target.jobByCode, `${tab}|${code}`, j.id);
    if (cust && name) setUnambiguous_(target.jobByName, `${tab}|${cust}|${name}`, j.id);
    if (cust && name && startNorm) {
      setUnambiguous_(target.jobByNameAndStart, `${tab}|${cust}|${name}|${startNorm}`, j.id);
    }
    if (j.sheet_row_num != null) {
      target.jobByRow.set(`${tab}|${Number(j.sheet_row_num)}`, j.id);
      target.jobMetaByRow.set(`${tab}|${Number(j.sheet_row_num)}`, {
        id: j.id,
        cust,
        name,
        code,
      });
    }
  }
  for (const ji of jobInvs || []) {
    if (ji.id) target.liveIds.job_invoice_id.add(ji.id);
    const r = normRef_(ji.invoice_ref);
    if (r) setUnambiguous_(target.jobInvByRef, r, ji.id);
  }
  for (const ji of jobInvs || []) {
    const r = normRef_(ji.invoice_ref);
    const stripped = stripRefPrefix_(r);
    if (stripped && stripped !== r && /\d/.test(stripped)) {
      setUnambiguous_(target.jobInvByRef, stripped, ji.id);
    }
  }
  for (const je of jobExps || []) {
    if (je.id) target.liveIds.job_expense_id.add(je.id);
    const ext = normRef_(je.external_app_id);
    if (ext && !target.jobExpByExtId.has(ext)) target.jobExpByExtId.set(ext, je.id);
  }
  for (const rs of retainerSeries || []) {
    if (rs.id) target.liveIds.retainer_series_id.add(rs.id);
  }
  for (const rp of retainerPeriods || []) {
    if (rp.id) target.liveIds.retainer_period_id.add(rp.id);
  }
  for (const o of outgs || []) {
    if (o.id) target.liveIds.outgoing_item_id.add(o.id);
    const n = normStr_(o.name);
    if (n && !target.outgByName.has(n)) target.outgByName.set(n, o.id);
  }
  for (const c of contrs || []) {
    if (c.id) target.liveIds.contractor_entry_id.add(c.id);
    const ext = normRef_(c.external_app_id);
    if (ext && !target.contrByExtId.has(ext)) target.contrByExtId.set(ext, c.id);
  }
  for (const e of emps || []) {
    if (e.id) target.liveIds.employee_id.add(e.id);
    const n = normStr_(e.employee_name);
    if (n && !target.empByName.has(n)) target.empByName.set(n, e.id);
  }
  // Populate accInvByNumber with record_kind === "invoice" first, then other kinds (e.g. credit notes)
  for (const ai of accInvs || []) {
    if (ai.id) target.liveIds.accounting_invoice_id.add(ai.id);
    if (normStr_(ai.record_kind) !== "invoice") continue;
    const no = normRef_(ai.invoice_number);
    const ext = normRef_(ai.external_id);
    if (no && !target.accInvByNumber.has(no)) target.accInvByNumber.set(no, ai.id);
    if (ext && !target.accInvByNumber.has(ext)) target.accInvByNumber.set(ext, ai.id);
  }
  for (const ai of accInvs || []) {
    if (normStr_(ai.record_kind) === "invoice") continue;
    const no = normRef_(ai.invoice_number);
    const ext = normRef_(ai.external_id);
    if (no && !target.accInvByNumber.has(no)) target.accInvByNumber.set(no, ai.id);
    if (ext && !target.accInvByNumber.has(ext)) target.accInvByNumber.set(ext, ai.id);
  }
  // Fallback pass: index stripped numeric suffixes (e.g. "1193" -> "RV-1193") without clobbering exact matches
  for (const ai of accInvs || []) {
    if (normStr_(ai.record_kind) !== "invoice") continue;
    const no = normRef_(ai.invoice_number);
    const stripped = stripRefPrefix_(no);
    if (stripped && stripped !== no && /\d/.test(stripped) && !target.accInvByNumber.has(stripped)) {
      target.accInvByNumber.set(stripped, ai.id);
    }
  }
  for (const ai of accInvs || []) {
    if (normStr_(ai.record_kind) === "invoice") continue;
    const no = normRef_(ai.invoice_number);
    const stripped = stripRefPrefix_(no);
    if (stripped && stripped !== no && /\d/.test(stripped) && !target.accInvByNumber.has(stripped)) {
      target.accInvByNumber.set(stripped, ai.id);
    }
  }
  for (const ad of accDirs || []) {
    if (ad.id) target.liveIds.accounting_direct_cost_id.add(ad.id);
    const ext = normRef_(ad.external_id);
    if (ext && !target.accDirByExtId.has(ext)) target.accDirByExtId.set(ext, ad.id);
  }
  const crmDealExts = [];
  for (const d of crmDeals || []) {
    if (d.id) target.liveIds.crm_deal_id.add(d.id);
    const ext = normStr_(d.external_id);
    const code = normStr_(d.project_code);
    if (code) setUnambiguous_(target.crmByCode, code, d.id);
    if (ext && !NON_UNIQUE_CRM_EXT_ID_RE.test(ext)) {
      setUnambiguous_(target.crmByExtId, ext, d.id);
      if (d.id) crmDealExts.push({ id: d.id, ext });
    }
  }
  for (const { id, ext } of crmDealExts) {
    if (target.crmByExtId.get(ext) === id) {
      target.crmExtByDealId.set(id, ext);
    }
  }
  return target;
}

function seedLiveIdsFromExistingAlert_(lookups, existing) {
  if (!lookups?.liveIds || !existing) return;
  for (const col of ALERT_ENTITY_FK_COLUMNS) {
    const val = existing[col];
    if (val && UUID_RE.test(String(val))) {
      lookups.liveIds[col]?.add(val);
    }
  }
}

/**
 * Targeted entity lookup helper for small-batch interactive alert mirrors (<= 50 rows).
 * Avoids 11 full-table paginated scans while preserving exact FK binding and
 * deleted-FK sanitization semantics (`Cat168.3`).
 */
async function loadTargetedAlertEntityLookups_(sb, clientId, alertInputs = []) {
  const lookups = createEmptyAlertEntityLookups_();
  if (!sb || !clientId || !UUID_RE.test(String(clientId))) return lookups;

  const list = Array.isArray(alertInputs) ? alertInputs.filter((x) => x && typeof x === "object") : [];
  if (list.length === 0) return lookups;

  const explicitIds = {
    job: new Set(),
    job_invoice: new Set(),
    job_expense: new Set(),
    retainer_series: new Set(),
    retainer_period: new Set(),
    outgoing_item: new Set(),
    contractor_entry: new Set(),
    employee: new Set(),
    accounting_invoice: new Set(),
    accounting_direct_cost: new Set(),
    crm_deal: new Set(),
  };
  const addUuid_ = (bucket, val) => {
    const s = String(val ?? "").trim();
    if (UUID_RE.test(s)) bucket.add(s);
  };

  const invRefsRaw = new Set();
  const invRefsNorm = new Set();
  const txIdsRaw = new Set();
  const txIdsNorm = new Set();
  const empNames = new Set();
  const outgNames = new Set();
  const crmExtIdsRaw = new Set();
  let needsAccInvFallback = false;
  let needsJobInvFallback = false;
  let needsAccDirFallback = false;
  let needsJobExpFallback = false;
  let needsContrFallback = false;
  let needsJobLookup = false;
  let needsEmpLookup = false;
  let needsOutgLookup = false;
  let needsCrmLookup = false;

  const addRefVariants_ = (rawSet, normSet, val) => {
    const s = String(val ?? "").replace(/^'/, "").trim();
    if (!s) return;
    const strippedHash = s.replace(/^#/, "").trim();
    const norm = strippedHash.toLowerCase();
    rawSet.add(s);
    if (strippedHash) rawSet.add(strippedHash);
    if (norm) {
      rawSet.add(norm);
      rawSet.add(norm.toUpperCase());
      normSet.add(norm);
    }
  };

  for (const rawInput of list) {
    const src = rawInput.dataSnapshot
      ? { ...safeJsonParse_(rawInput.dataSnapshot, {}), ...rawInput }
      : rawInput;
    const em = src.entityMeta || {};
    const meta = src.metadata || {};
    const aType = String(src.flagType || src.alertType || src.type || "");
    const isCrmDash = aType === "crmPipeDashDiscr" || aType === "crmConfDashDiscr";
    const isCrmApp = aType === "crmPipeAppDiscr" || aType === "crmConfAppDiscr";

    const jobId = em.jobId || meta.jobId || meta.jobUuid || src.jobId || src.jobUuid;
    const secJobId = em.secondaryJobId || meta.secondaryJobId || meta.pipelineJobId || meta.pipelineJobUuid || src.secondaryJobId || src.pipelineJobId || src.pipelineJobUuid;
    const jobInvId = em.jobInvoiceId || meta.jobInvoiceId || meta.invoiceUuid || src.jobInvoiceId || src.invoiceUuid;
    const jobExpId = em.jobExpenseId || meta.jobExpenseId || meta.expenseUuid || src.jobExpenseId || src.expenseUuid;
    const retSerId = em.retainerSeriesId || meta.retainerSeriesId || src.retainerSeriesId;
    const retPerId = em.retainerPeriodId || meta.retainerPeriodId || src.retainerPeriodId;
    const outgId = em.outgoingItemId || meta.outgoingItemId || meta.outgoingItemUuid || src.outgoingItemId || src.outgoingItemUuid;
    const contrId = em.contractorEntryId || meta.contractorEntryId || src.contractorEntryId;
    const empId = em.employeeId || meta.employeeId || meta.employeeUuid || src.employeeId || src.employeeUuid;
    const accInvId = em.accountingInvoiceId || meta.accountingInvoiceId || src.accountingInvoiceId || (em.entityType === "accounting_invoice" || em.domain === "inv" ? em.accountingId : null);
    const accDirId = em.accountingDirectCostId || (em.entityType === "accounting_direct_cost" || em.domain === "dir" ? em.accountingId : null);
    const crmDealId = em.crmDealId || meta.crmDealId || src.crmDealId;

    addUuid_(explicitIds.job, jobId);
    addUuid_(explicitIds.job, secJobId);
    addUuid_(explicitIds.job_invoice, jobInvId);
    addUuid_(explicitIds.job_expense, jobExpId);
    addUuid_(explicitIds.retainer_series, retSerId);
    addUuid_(explicitIds.retainer_period, retPerId);
    addUuid_(explicitIds.outgoing_item, outgId);
    addUuid_(explicitIds.contractor_entry, contrId);
    addUuid_(explicitIds.employee, empId);
    addUuid_(explicitIds.accounting_invoice, accInvId);
    addUuid_(explicitIds.accounting_direct_cost, accDirId);
    addUuid_(explicitIds.crm_deal, crmDealId);

    const invNoVal =
      src.summary?.invoiceNo ||
      src.invoiceNo ||
      src.invoiceRef ||
      src.creditNoteNumber ||
      meta.invoiceNo ||
      meta.invoiceRef ||
      meta.creditNoteNumber ||
      (src.type === "invoice" || src.sheetName === "InvComp" ? src.data?.accounting?.[5] : "");
    if (invNoVal) {
      addRefVariants_(invRefsRaw, invRefsNorm, invNoVal);
      if (!UUID_RE.test(String(accInvId ?? "").trim())) needsAccInvFallback = true;
      if (!UUID_RE.test(String(jobInvId ?? "").trim())) needsJobInvFallback = true;
    }

    const txIdVal =
      src.summary?.transactionId ||
      src.summary?.appId ||
      src.appId ||
      meta.appId ||
      (src.type === "expense" || src.sheetName === "DirComp" ? src.data?.accounting?.[6] : "");
    if (txIdVal) {
      addRefVariants_(txIdsRaw, txIdsNorm, txIdVal);
      if (!UUID_RE.test(String(accDirId ?? "").trim())) needsAccDirFallback = true;
      if (!UUID_RE.test(String(jobExpId ?? "").trim())) needsJobExpFallback = true;
      if (!UUID_RE.test(String(contrId ?? "").trim())) needsContrFallback = true;
    }

    const hasJobHint = Boolean(
      meta.projectCode || src.projectCode ||
      meta.jobName || src.jobName ||
      src.crmJobName ||
      meta.confirmedRow || meta.rowNum || src.confirmedRow || src.rowNum ||
      (isCrmApp && (src.data?.sheetData?.[1] || src.data?.sheetData?.[2])) ||
      (isCrmDash && (src.data?.sheetData?.[0] || src.data?.sheetData?.[2]))
    );
    const hasSecJobHint = Boolean(
      meta.pipelineRow || src.pipelineRow || aType === "pipeline_confirmed_overlap"
    );
    if ((!UUID_RE.test(String(jobId ?? "").trim()) && hasJobHint) || (!UUID_RE.test(String(secJobId ?? "").trim()) && hasSecJobHint)) {
      needsJobLookup = true;
    }

    const empNameVal = normStr_(meta.employeeName || src.employeeName || "");
    if (!UUID_RE.test(String(empId ?? "").trim()) && empNameVal) {
      empNames.add(empNameVal);
      needsEmpLookup = true;
    }

    const outgNameVal = normStr_(meta.categoryName || meta.contractorName || src.categoryName || src.contractorName || "");
    if (!UUID_RE.test(String(outgId ?? "").trim()) && outgNameVal) {
      outgNames.add(outgNameVal);
      needsOutgLookup = true;
    }

    const crmExtVal = String(meta.crmDealExternalId || src.crmDealExternalId || (isCrmDash ? em.entityKey : "") || "").replace(/^'/, "").trim();
    if (!UUID_RE.test(String(crmDealId ?? "").trim()) && crmExtVal && !NON_UNIQUE_CRM_EXT_ID_RE.test(crmExtVal.toLowerCase())) {
      crmExtIdsRaw.add(crmExtVal);
      crmExtIdsRaw.add(crmExtVal.toLowerCase());
      needsCrmLookup = true;
    }
  }

  const queryByIds_ = (table, cols, idSet) => {
    const ids = [...idSet];
    if (ids.length === 0) return Promise.resolve({ data: [] });
    return sb.from(table).select(cols).eq("client_id", clientId).in("id", ids);
  };

  const mergeRowsById_ = (...lists) => {
    const seen = new Set();
    const out = [];
    for (const arr of lists) {
      for (const r of arr || []) {
        if (!r?.id || seen.has(r.id)) continue;
        seen.add(r.id);
        out.push(r);
      }
    }
    return out;
  };

  const [
    jobsRes,
    jobInvsByIdRes,
    jobInvsByRefRes,
    jobExpsByIdRes,
    jobExpsByExtRes,
    retSeriesRes,
    retPeriodsRes,
    outgsRes,
    contrsByIdRes,
    contrsByExtRes,
    empsRes,
    accInvsByIdRes,
    accInvsByNumRes,
    accInvsByExtRes,
    accDirsByIdRes,
    accDirsByExtRes,
    crmByIdRes,
    crmByExtRes,
  ] = await Promise.all([
    needsJobLookup
      ? fetchAllPagedRows(() =>
          sb
            .from("pulse_jobs")
            .select("id, tab_type, sheet_row_num, customer_name, job_name, project_code, start_date")
            .eq("client_id", clientId)
            .order("id", { ascending: true })
        )
      : queryByIds_("pulse_jobs", "id, tab_type, sheet_row_num, customer_name, job_name, project_code, start_date", explicitIds.job),
    queryByIds_("pulse_job_invoices", "id, invoice_ref", explicitIds.job_invoice),
    needsJobInvFallback && invRefsRaw.size > 0
      ? fetchAllPagedRows(() =>
          sb
            .from("pulse_job_invoices")
            .select("id, invoice_ref")
            .eq("client_id", clientId)
            .in("invoice_ref", [...invRefsRaw])
            .order("id", { ascending: true })
        )
      : Promise.resolve({ data: [] }),
    queryByIds_("pulse_job_expenses", "id, external_app_id", explicitIds.job_expense),
    needsJobExpFallback && txIdsRaw.size > 0
      ? sb.from("pulse_job_expenses").select("id, external_app_id").eq("client_id", clientId).in("external_app_id", [...txIdsRaw])
      : Promise.resolve({ data: [] }),
    queryByIds_("pulse_retainer_series", "id", explicitIds.retainer_series),
    queryByIds_("pulse_retainer_periods", "id", explicitIds.retainer_period),
    needsOutgLookup
      ? fetchAllPagedRows(() =>
          sb.from("pulse_outgoing_items").select("id, name, sheet_row_num").eq("client_id", clientId).order("id", { ascending: true })
        )
      : queryByIds_("pulse_outgoing_items", "id, name, sheet_row_num", explicitIds.outgoing_item),
    queryByIds_("pulse_contractor_entries", "id, external_app_id", explicitIds.contractor_entry),
    needsContrFallback && txIdsRaw.size > 0
      ? sb.from("pulse_contractor_entries").select("id, external_app_id").eq("client_id", clientId).in("external_app_id", [...txIdsRaw])
      : Promise.resolve({ data: [] }),
    needsEmpLookup
      ? fetchAllPagedRows(() =>
          sb.from("pulse_employees").select("id, employee_name, sheet_row_num").eq("client_id", clientId).order("id", { ascending: true })
        )
      : queryByIds_("pulse_employees", "id, employee_name, sheet_row_num", explicitIds.employee),
    queryByIds_("accounting_invoices", "id, invoice_number, external_id, record_kind", explicitIds.accounting_invoice),
    needsAccInvFallback && invRefsRaw.size > 0
      ? sb.from("accounting_invoices").select("id, invoice_number, external_id, record_kind").eq("client_id", clientId).in("invoice_number", [...invRefsRaw])
      : Promise.resolve({ data: [] }),
    needsAccInvFallback && invRefsRaw.size > 0
      ? sb.from("accounting_invoices").select("id, invoice_number, external_id, record_kind").eq("client_id", clientId).in("external_id", [...invRefsRaw])
      : Promise.resolve({ data: [] }),
    queryByIds_("accounting_direct_costs", "id, external_id", explicitIds.accounting_direct_cost),
    needsAccDirFallback && txIdsRaw.size > 0
      ? sb.from("accounting_direct_costs").select("id, external_id").eq("client_id", clientId).in("external_id", [...txIdsRaw])
      : Promise.resolve({ data: [] }),
    queryByIds_("crm_deals_raw", "id, external_id, project_code", explicitIds.crm_deal),
    needsCrmLookup && crmExtIdsRaw.size > 0
      ? sb.from("crm_deals_raw").select("id, external_id, project_code").eq("client_id", clientId).in("external_id", [...crmExtIdsRaw])
      : Promise.resolve({ data: [] }),
  ]);

  let jobInvs = mergeRowsById_(jobInvsByIdRes?.data, jobInvsByRefRes?.data);
  let accInvs = mergeRowsById_(accInvsByIdRes?.data, accInvsByNumRes?.data, accInvsByExtRes?.data);

  populateAlertEntityLookups_(lookups, {
    jobs: jobsRes?.data || [],
    jobInvs,
    jobExps: mergeRowsById_(jobExpsByIdRes?.data, jobExpsByExtRes?.data),
    retainerSeries: retSeriesRes?.data || [],
    retainerPeriods: retPeriodsRes?.data || [],
    outgs: outgsRes?.data || [],
    contrs: mergeRowsById_(contrsByIdRes?.data, contrsByExtRes?.data),
    emps: empsRes?.data || [],
    accInvs,
    accDirs: mergeRowsById_(accDirsByIdRes?.data, accDirsByExtRes?.data),
    crmDeals: mergeRowsById_(crmByIdRes?.data, crmByExtRes?.data),
  });

  // Fallback ONLY for invoice refs that didn't resolve via exact `.in()` (e.g. prefix/case mismatch like "1193" vs "RV-1193")
  const fallbackPromises = [];
  const unresolvedAccRef = needsAccInvFallback && [...invRefsNorm].some((r) => !lookups.accInvByNumber.has(r));
  const unresolvedJobInvRef = needsJobInvFallback && [...invRefsNorm].some((r) => !lookups.jobInvByRef.has(r));
  if (unresolvedAccRef) {
    fallbackPromises.push(
      fetchAllPagedRows(() =>
        sb
          .from("accounting_invoices")
          .select("id, invoice_number, external_id, record_kind")
          .eq("client_id", clientId)
          .order("id", { ascending: true })
      ).then((r) => ({ kind: "accInvs", data: r?.data || [] }))
    );
  }
  if (unresolvedJobInvRef) {
    fallbackPromises.push(
      fetchAllPagedRows(() =>
        sb
          .from("pulse_job_invoices")
          .select("id, invoice_ref")
          .eq("client_id", clientId)
          .order("id", { ascending: true })
      ).then((r) => ({ kind: "jobInvs", data: r?.data || [] }))
    );
  }
  if (fallbackPromises.length > 0) {
    const fbResults = await Promise.all(fallbackPromises);
    let extraAccInvs = accInvs;
    let extraJobInvs = jobInvs;
    for (const fb of fbResults) {
      if (fb.kind === "accInvs") extraAccInvs = mergeRowsById_(extraAccInvs, fb.data);
      if (fb.kind === "jobInvs") extraJobInvs = mergeRowsById_(extraJobInvs, fb.data);
    }
    const rebuilt = createEmptyAlertEntityLookups_();
    populateAlertEntityLookups_(rebuilt, {
      jobs: jobsRes?.data || [],
      jobInvs: extraJobInvs,
      jobExps: mergeRowsById_(jobExpsByIdRes?.data, jobExpsByExtRes?.data),
      retainerSeries: retSeriesRes?.data || [],
      retainerPeriods: retPeriodsRes?.data || [],
      outgs: outgsRes?.data || [],
      contrs: mergeRowsById_(contrsByIdRes?.data, contrsByExtRes?.data),
      emps: empsRes?.data || [],
      accInvs: extraAccInvs,
      accDirs: mergeRowsById_(accDirsByIdRes?.data, accDirsByExtRes?.data),
      crmDeals: mergeRowsById_(crmByIdRes?.data, crmByExtRes?.data),
    });
    return rebuilt;
  }

  return lookups;
}

/**
 * Loads lightweight per-client FK lookup maps via paginated SQL selects.
 * Used during backfill, sweep shadow reconciliation, and dual-write mirroring.
 */
export async function loadClientAlertEntityLookups(sb, clientId, { preloadedBundle = null } = {}) {
  const empty = createEmptyAlertEntityLookups_();
  if (!sb || !clientId || !UUID_RE.test(String(clientId))) return empty;

  const bundleFlags =
    preloadedBundle &&
    preloadedBundle.clientId === clientId &&
    preloadedBundle._loadedFlags &&
    typeof preloadedBundle._loadedFlags === "object"
      ? preloadedBundle._loadedFlags
      : null;
  const reuseJobs = Boolean(bundleFlags?.includeJobs && Array.isArray(preloadedBundle.confirmedJobs) && Array.isArray(preloadedBundle.pipelineJobs));
  const reuseSeries = Boolean(bundleFlags?.includeJobs && preloadedBundle.seriesById instanceof Map);
  const reuseOutgs = Boolean((bundleFlags?.includeInputs || bundleFlags?.includeFinancials) && Array.isArray(preloadedBundle.outgoingItems));
  const reuseContrs = Boolean((bundleFlags?.includeInputs || bundleFlags?.includeFinancials) && Array.isArray(preloadedBundle.contractorEntries));
  const reuseEmps = Boolean(bundleFlags?.includeFinancials && Array.isArray(preloadedBundle.employees));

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
    reuseJobs
      ? Promise.resolve({ data: [...preloadedBundle.confirmedJobs, ...preloadedBundle.pipelineJobs] })
      : fetchAllPagedRows(() =>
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
    reuseSeries
      ? Promise.resolve({ data: Array.from(preloadedBundle.seriesById.values()) })
      : fetchAllPagedRows(() =>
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
    reuseOutgs
      ? Promise.resolve({ data: preloadedBundle.outgoingItems })
      : fetchAllPagedRows(() =>
        sb
          .from("pulse_outgoing_items")
          .select("id, name, sheet_row_num")
          .eq("client_id", clientId)
          .order("id", { ascending: true })
      ),
    reuseContrs
      ? Promise.resolve({ data: preloadedBundle.contractorEntries })
      : fetchAllPagedRows(() =>
        sb
          .from("pulse_contractor_entries")
          .select("id, external_app_id")
          .eq("client_id", clientId)
          .order("id", { ascending: true })
      ),
    reuseEmps
      ? Promise.resolve({ data: preloadedBundle.employees })
      : fetchAllPagedRows(() =>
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

  return populateAlertEntityLookups_(empty, {
    jobs: jobsRes?.data || [],
    jobInvs: jobInvsRes?.data || [],
    jobExps: jobExpsRes?.data || [],
    retainerSeries: retainerSeriesRes?.data || [],
    retainerPeriods: retainerPeriodsRes?.data || [],
    outgs: outgsRes?.data || [],
    contrs: contrsRes?.data || [],
    emps: empsRes?.data || [],
    accInvs: accInvsRes?.data || [],
    accDirs: accDirsRes?.data || [],
    crmDeals: crmRes?.data || [],
  });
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

function normalizePulseAlertNotNullDefaults_(row) {
  if (!row || typeof row !== "object") return row;
  for (const col of ["client_name", "condition_hash", "handled_condition_hash", "legacy_fingerprint_hash", "legacy_alert_key", "alert_summary", "ignore_reason", "review_after_date", "task_note", "period_ym", "auto_resolved_reason", "actioned_by_email", "actioned_by_name", "action_kind", "action_taken"]) { if (row[col] == null) row[col] = ""; }
  if (!Array.isArray(row.further_notes)) row.further_notes = [];
  for (const col of ["beyond_legacy_grid_cap", "was_accepted", "permanently_ignored_in_inbox"]) { if (row[col] == null) row[col] = false; }
  if (row.payload == null) row.payload = {}; if (row.history == null) row.history = [];
  const fb = new Date().toISOString();
  if (row.first_seen_at == null) row.first_seen_at = row.last_seen_at || fb; if (row.last_seen_at == null) row.last_seen_at = row.first_seen_at || fb; if (row.last_rechecked_at == null) row.last_rechecked_at = row.last_seen_at || fb;
  return row;
}
function sanitizeAlertRowFks_(row, lookups) {
  const liveIds = lookups?.liveIds;
  if (!row || !liveIds) return row;
  for (const col of ALERT_ENTITY_FK_COLUMNS) { if (row[col] && liveIds[col] instanceof Set && !liveIds[col].has(row[col])) row[col] = null; }
  return normalizePulseAlertNotNullDefaults_(row);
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

function collectEmployeeYmStats_(emp, salColToYm = null) {
  const fMap = emp?.monthly_ym_forecasts && typeof emp.monthly_ym_forecasts === "object"
    ? emp.monthly_ym_forecasts
    : {};
  const oMap = emp?.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object"
    ? emp.monthly_ym_overrides
    : {};
  const legacyOMap = emp?.monthly_overrides && typeof emp.monthly_overrides === "object"
    ? emp.monthly_overrides
    : null;
  const rawFcOv = readEntityMetaField(emp, "_forecastOverrideMonths");
  const fcOvMap = rawFcOv && typeof rawFcOv === "object" ? rawFcOv : null;

  const SUB_ORDER = ["salary", "ee_nic", "er_nic", "student_loan", "ee_pension", "er_pension", "paye"];
  const raw7ByYm = new Map();
  const setSub = (ym, subIdx, val) => {
    if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return;
    if (!raw7ByYm.has(ym)) raw7ByYm.set(ym, [undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
    raw7ByYm.get(ym)[subIdx] = val;
  };

  if (legacyOMap && salColToYm instanceof Map) {
    for (const [colKey, val] of Object.entries(legacyOMap)) {
      if (!isNonEmptySalaryCell_(val)) continue;
      const meta = salColToYm.get(Number(colKey));
      if (!meta || !meta.ym) continue;
      const subIdx = Number.isInteger(meta.subIdx) ? meta.subIdx : 0;
      setSub(meta.ym, subIdx, val);
    }
  }

  for (const [rawKey, val] of Object.entries(oMap)) {
    if (!isNonEmptySalaryCell_(val)) continue;
    let ym = "";
    let subIdx = 0;
    if (/^\d{4}-\d{2}$/.test(rawKey)) {
      ym = rawKey;
      subIdx = 0;
    } else {
      const mSub = /^(\d{4}-\d{2}):(salary|ee_nic|er_nic|student_loan|ee_pension|er_pension|paye)$/i.exec(rawKey);
      if (!mSub) continue;
      ym = mSub[1];
      subIdx = Math.max(0, SUB_ORDER.indexOf(mSub[2].toLowerCase()));
    }
    setSub(ym, subIdx, val);
  }

  const candidateActualYms = new Set();
  const untaggedOverrideSigsByYm = new Map();
  for (const [ym, raw7] of raw7ByYm.entries()) {
    if (!raw7.some((v) => isNonEmptySalaryCell_(v))) continue;
    if (fcOvMap && Object.prototype.hasOwnProperty.call(fcOvMap, ym) && fcOvMap[ym]) continue;
    candidateActualYms.add(ym);
    untaggedOverrideSigsByYm.set(ym, buildPayrollOverrideSignature(raw7));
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

  return { actualYms: candidateActualYms, untaggedOverrideSigsByYm, forecastByYm };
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
  { clientId = undefined, clientName = undefined, now = new Date(), payrollRunTargetMonths = null, preloadedEmployees = null, salColToYm = null } = {}
) {
  if (!sb || !clientId) return [];
  const additions = [];
  try {
    const emps = Array.isArray(preloadedEmployees)
      ? preloadedEmployees
      : (
        await fetchAllPagedRows(() =>
          sb
            .from("pulse_employees")
            .select("id, sheet_row_num, employee_name, role_title, monthly_ym_forecasts, monthly_ym_overrides, monthly_overrides, raw_scalars, field_notes")
            .eq("client_id", clientId)
            .order("id", { ascending: true })
        )
      )?.data;
    const allEmps = (emps || []).filter((e) => {
      if (!e) return false;
      const name = String(e.employee_name || "").trim();
      return Boolean(name && !name.startsWith("Employee commissions ("));
    });
    if (allEmps.length === 0) return [];

    const nowDate = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
    const minCheckMonthStart = new Date(nowDate.getFullYear(), nowDate.getMonth() - 3, 1);

    let effectiveSalColToYm = salColToYm instanceof Map ? salColToYm : null;
    if (!effectiveSalColToYm && allEmps.some((e) => e?.monthly_overrides && Object.keys(e.monthly_overrides).length > 0)) {
      try {
        const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
        const tki = await loadTenantKeyInfo(clientName || clientId, { supabase: sb });
        const cal = tki?.bridgeFyCalendar || tki?.fyCalendar;
        const months = Array.isArray(cal?.months) ? cal.months : [];
        if (months.length > 0) {
          effectiveSalColToYm = new Map();
          for (let i = 0; i < months.length; i++) {
            const ym = String(months[i]?.ym || "").trim();
            if (!/^\d{4}-\d{2}$/.test(ym)) continue;
            const baseCol = 11 + (Number.isInteger(months[i]?.index) ? months[i].index : i) * 7;
            for (let subIdx = 0; subIdx < 7; subIdx++) {
              effectiveSalColToYm.set(baseCol + subIdx, { ym, subIdx });
            }
          }
        }
      } catch {
        effectiveSalColToYm = null;
      }
    }

    const statsByEmp = allEmps.map((emp, idx) => ({
      emp,
      empKey: `emp:${emp.id || idx}`,
      isOverflow: emp.sheet_row_num == null || Number(emp.sheet_row_num) > 53,
      ...collectEmployeeYmStats_(emp, effectiveSalColToYm),
    }));

    const untaggedOverrideSigsByEmp = new Map();
    const allIsoMonthsSet = new Set();
    for (const st of statsByEmp) {
      if (st.untaggedOverrideSigsByYm.size > 0) {
        untaggedOverrideSigsByEmp.set(st.empKey, st.untaggedOverrideSigsByYm);
        for (const ym of st.untaggedOverrideSigsByYm.keys()) allIsoMonthsSet.add(ym);
      }
      for (const ym of st.forecastByYm.keys()) allIsoMonthsSet.add(ym);
    }
    const inferredStandingFutureOverrides = computeStandingFutureSheetOverrideMap({
      employeeOverrideSigsByYm: untaggedOverrideSigsByEmp,
      allIsoMonths: [...allIsoMonthsSet].sort(),
    });
    for (const st of statsByEmp) {
      for (const ym of [...st.actualYms]) {
        if (inferredStandingFutureOverrides.has(`${st.empKey}::${ym}`)) {
          st.actualYms.delete(ym);
        }
      }
    }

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
    category: normalizeCanonicalAlertCategory(derived.category) || "discrepancy",
    alert_type: derived.alertType,
    subject_key: derived.subjectKey,
    condition_hash: derived.conditionHash,
    handled_condition_hash: String(fields.handled_condition_hash ?? ""),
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
const SUB_ZERO_REVIVAL_MIN_WORSENING_ABS = 2500;
const SUB_ZERO_REVIVAL_MIN_WORSENING_PCT = 0.20;

const PROACTIVE_NUMERIC_REVIVAL_FIELDS = [
  { key: "revenue", label: "revenue" },
  { key: "totalInvoiced", label: "invoiced total" },
  { key: "directCosts", label: "direct cost budget" },
  { key: "totalExpenses", label: "recorded expenses" },
  { key: "uninvoicedAmount", label: "uninvoiced amount" },
  { key: "unreceivedAmount", label: "unreceived amount" },
  { key: "childExp", label: "child expenses" },
  { key: "expectedForRow", label: "expected total" },
  { key: "shortfall", label: "tax pot shortfall" },
  { key: "worstBalance", label: "lowest projected cash balance" },
  { key: "remainingCredit", label: "unallocated credit balance" },
  { key: "amount", label: "unreconciled gap amount" },
  { key: "balanceAmount", label: "remaining part-paid balance" },
  { key: "forecastEmployerCost", label: "forecast employer cost" },
  { key: "maxAbsVariance", label: "accounting cross-check variance" },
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
    if (key === "worstBalance") {
      if (Number.isFinite(newNum) && Number.isFinite(oldNum)) {
        // Only resurface when the projected trough gets materially MORE negative;
        // never resurface on balance improvements or routine forecast jitter.
        const worsening = oldNum - newNum;
        const minWorsening = Math.max(
          SUB_ZERO_REVIVAL_MIN_WORSENING_ABS,
          Math.abs(oldNum) * SUB_ZERO_REVIVAL_MIN_WORSENING_PCT
        );
        if (worsening >= minWorsening) {
          changes.push(`${label} worsened from ${fmtProactiveGbp_(oldNum)} to ${fmtProactiveGbp_(newNum)}`);
        }
      }
      continue;
    }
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

  const effAlertType = String(
    safeAlert.alertType ?? safeAlert.metadata?.alertType ?? safeOld.alertType ?? safeOld.metadata?.alertType ?? ""
  ).trim();
  const hasSubZeroShape =
    effAlertType === "sub_zero_cash_dip" ||
    safeAlert.dipsEvenWithPipeline !== undefined ||
    safeAlert.metadata?.dipsEvenWithPipeline !== undefined;
  if (hasSubZeroShape) {
    const newIncl = safeAlert.dipsEvenWithPipeline ?? safeAlert.metadata?.dipsEvenWithPipeline;
    const oldIncl = safeOld.dipsEvenWithPipeline ?? safeOld.metadata?.dipsEvenWithPipeline;
    if (oldIncl === false && newIncl === true) {
      changes.push("projected cash balance now dips below zero even including weighted pipeline");
    }
  }

  return {
    situationChanged: changes.length > 0,
    changes,
  };
}

function proactiveLegacyDatesMatch_(a, snap) {
  const aEnd = a?.endDate || a?.metadata?.endDate;
  const sEnd = snap?.endDate || snap?.metadata?.endDate;
  if (aEnd && sEnd && String(aEnd).trim() !== String(sEnd).trim()) return false;
  const aStart = a?.startDate || a?.metadata?.startDate;
  const sStart = snap?.startDate || snap?.metadata?.startDate;
  if (aStart && sStart && String(aStart).trim() !== String(sStart).trim()) return false;
  const aExp = a?.expectedByDate || a?.metadata?.expectedByDate;
  const sExp = snap?.expectedByDate || snap?.metadata?.expectedByDate;
  if (aExp && sExp && String(aExp).trim() !== String(sExp).trim()) return false;
  const aEntity = a?.appId || a?.invoiceNo || a?.entityKey || a?.metadata?.appId || a?.metadata?.invoiceNo || a?.metadata?.entityKey;
  const sEntity = snap?.appId || snap?.invoiceNo || snap?.entityKey || snap?.metadata?.appId || snap?.metadata?.invoiceNo || snap?.metadata?.entityKey;
  if (aEntity && sEntity && String(aEntity).trim().toLowerCase() !== String(sEntity).trim().toLowerCase()) return false;
  return true;
}

function buildDiscrepancyIgnoreChangeReason_(oldPayload, alert, derived) {
  try {
    const snap = oldPayload && typeof oldPayload === "object" ? oldPayload : {};
    if (Object.keys(snap).length === 0) return "alert re-raised with updated data";
    const snapData = snap.summary && typeof snap.summary === "object" ? snap.summary : snap;
    const alertObjSummary = alert?.summary && typeof alert.summary === "object" ? alert.summary : {};
    const acct = Array.isArray(alert?.data?.accounting) ? alert.data.accounting : [];
    const isInv = String(derived?.alertType || "").toLowerCase().includes("inv");

    const changes = [];
    const snapAmt = parseFloat(String(snapData.amount ?? snap?.data?.accounting?.[3] ?? "").replace(/[£$€,]/g, "")) || null;
    const currentAmtRaw = alertObjSummary.amount ?? alert?.amount ?? (isInv ? acct[3] : undefined);
    const currentAmt = parseFloat(String(currentAmtRaw ?? "").replace(/[£$€,]/g, "")) || null;
    if (snapAmt !== null && currentAmt !== null && Math.abs(snapAmt - currentAmt) > 0.005) {
      changes.push(`amount changed from £${snapAmt.toFixed(2)} to £${currentAmt.toFixed(2)}`);
    }

    const snapVAT = parseFloat(String(snapData.vatIncluded ?? snapData.vatAmount ?? snap?.data?.accounting?.[4] ?? "").replace(/[£$€,]/g, "")) || null;
    const currentVATRaw = alertObjSummary.vatIncluded ?? alertObjSummary.vatAmount ?? alert?.vatIncluded ?? (isInv ? acct[4] : undefined);
    const currentVAT = parseFloat(String(currentVATRaw ?? "").replace(/[£$€,]/g, "")) || null;
    if (snapVAT !== null && currentVAT !== null && Math.abs(snapVAT - currentVAT) > 0.005) {
      changes.push(`VAT changed from £${snapVAT.toFixed(2)} to £${currentVAT.toFixed(2)}`);
    }

    const snapStatus = String(snapData.status ?? (isInv ? snap?.data?.accounting?.[9] : "") ?? "").trim();
    const currentStatus = String(alertObjSummary.status ?? alert?.status ?? (isInv ? acct[9] : "") ?? "").trim();
    if (snapStatus && currentStatus && snapStatus !== currentStatus) {
      changes.push(`status changed from "${snapStatus}" to "${currentStatus}"`);
    }

    const snapSent = String(snapData.sentDate ?? (isInv ? snap?.data?.accounting?.[6] : "") ?? "").trim();
    const currentSent = String(alertObjSummary.sentDate ?? alert?.sentDate ?? (isInv ? acct[6] : "") ?? "").trim();
    if (snapSent && currentSent && snapSent !== currentSent) {
      changes.push(`sent date changed from "${snapSent}" to "${currentSent}"`);
    }

    const snapPaid = String(snapData.datePaid ?? (isInv ? snap?.data?.accounting?.[8] : "") ?? "").trim();
    const currentPaid = String(alertObjSummary.datePaid ?? alert?.datePaid ?? (isInv ? acct[8] : "") ?? "").trim();
    if (snapPaid !== currentPaid) {
      changes.push(`date paid changed from "${snapPaid || "none"}" to "${currentPaid || "none"}"`);
    }

    const snapClient = String(snapData.client ?? snapData.clientName ?? (isInv ? snap?.data?.accounting?.[0] : "") ?? "").trim();
    const currentClient = String(alertObjSummary.client ?? alertObjSummary.contactName ?? alert?.client ?? (isInv ? acct[0] : "") ?? "").trim();
    if (snapClient && currentClient && snapClient !== currentClient) {
      changes.push(`client changed from "${snapClient}" to "${currentClient}"`);
    }

    const snapJob = String(snapData.job ?? snapData.jobName ?? (isInv ? snap?.data?.accounting?.[1] : "") ?? "").trim();
    const currentJob = String(alertObjSummary.job ?? alertObjSummary.jobName ?? (isInv ? acct[1] : "") ?? "").trim();
    if (snapJob && currentJob && snapJob !== currentJob) {
      changes.push(`job changed from "${snapJob}" to "${currentJob}"`);
    }

    const alertTypeLower = String(derived?.alertType || "").toLowerCase();
    if (alertTypeLower.startsWith("crm") && snap.crmFields) {
      const crmIdentity = extractCrmComparisonSnapshot(alert);
      if (crmIdentity?.fields) {
        const FIELD_LABELS = {
          revenue: "Revenue",
          directCosts: "Direct costs",
          startDate: "Start date",
          endDate: "End date",
          likelihood: "% Likelihood",
        };
        for (const key of Object.keys(FIELD_LABELS)) {
          const before = snap.crmFields[key];
          const after = crmIdentity.fields[key];
          if (!before || !after) continue;
          if (before.crm && after.crm && before.crm !== after.crm) {
            changes.push(`${FIELD_LABELS[key]} (CRM) changed from "${before.crm}" to "${after.crm}"`);
          }
          if (before.dashboard && after.dashboard && before.dashboard !== after.dashboard) {
            changes.push(`${FIELD_LABELS[key]} (dashboard) changed from "${before.dashboard}" to "${after.dashboard}"`);
          }
        }
      }
    }

    return changes.length > 0 ? changes.join("; ") : "underlying data updated";
  } catch {
    return "underlying data updated";
  }
}

function evaluateTimestampNewer_(newTs, oldTs) {
  if (!newTs) return false;
  if (!oldTs) return true;
  return isAutoLogTimestampNewer(newTs, oldTs);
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

  const invoiceDependent = ["revenue_mismatch", "retainer_invoice", "retainer_credit_adjusted_invoice", "uninvoiced_revenue", "deleted_invoice", "retainer_schedule_anomaly", "duplicate_confirmed_job"];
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
    clientId = undefined,
    clientName = undefined,
    sweepItems = [],
    hasActiveCrm = true,
    clientMeta = null,
    legacyCachedFingerprints = null,
    legacyPendingFingerprints = null,
    failedProactiveTypes = new Set(),
    includeUncappedAdditions = true,
    preloadedBundle = null,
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

  const preloadedEmps =
    preloadedBundle &&
    preloadedBundle.clientId === clientId &&
    preloadedBundle._loadedFlags?.includeFinancials &&
    Array.isArray(preloadedBundle.employees)
      ? preloadedBundle.employees
      : null;

  const [lookups, existingRes, uncappedExtras, learnedBundle] = await Promise.all([
    loadClientAlertEntityLookups(sb, clientId, { preloadedBundle }),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_alerts")
        .select(buildPulseAlertSelectCols_(Boolean(schema.cachedOptionsReady)))
        .eq("client_id", clientId)
        .order("id", { ascending: true })
    ),
    includeUncappedAdditions
      ? evaluateUncappedRelationalProactiveAdditions(sb, {
        clientId,
        clientName,
        preloadedEmployees: preloadedEmps,
      })
      : Promise.resolve([]),
    import("./matchingLearningService.js")
      .then(({ loadClientMatchingLearningBundle }) => loadClientMatchingLearningBundle(sb, { clientId }))
      .catch(() => null),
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

  const supersededNewJobs = collectSupersededNewJobKeys(sweepItems, { clientId, clientName, entityLookups: lookups }, existingRows);
  const { revenueJobIds, retainerInvoiceJobIds } = supersededNewJobs;
  const effItemsMap = new Map();
  for (const it of filterSupersededNewJobSweepItems(sweepItems, supersededNewJobs, { clientId, clientName, entityLookups: lookups }) || []) {
    if (!it?.alertType) continue;
    const prev = effItemsMap.get(it.alertType);
    if (!prev) effItemsMap.set(it.alertType, { ...it, alerts: [...(it.alerts || [])] });
    else prev.alerts.push(...(it.alerts || []));
  }
  if (uncappedExtras.length > 0) {
    const prevSal = effItemsMap.get("salary_forecast_in_actual_month");
    const existingSalEmpMonthKeys = new Set();
    for (const a of prevSal?.alerts || []) {
      const empId = a?.employeeUuid || a?.metadata?.employeeUuid || "";
      const ym = a?.monthKey || a?.metadata?.monthKey || a?.metadata?.periodYm || "";
      if (empId && ym) existingSalEmpMonthKeys.add(`${empId}|${ym}`);
    }
    const dedupedExtras = uncappedExtras.filter((extra) => {
      const empId = extra?.employeeUuid || extra?.metadata?.employeeUuid || "";
      const ym = extra?.monthKey || extra?.metadata?.periodYm || "";
      if (empId && ym && existingSalEmpMonthKeys.has(`${empId}|${ym}`)) return false;
      return true;
    });
    if (dedupedExtras.length > 0) {
      if (prevSal) {
        prevSal.alerts.push(...dedupedExtras);
      } else {
        effItemsMap.set("salary_forecast_in_actual_month", {
          clientName,
          alertType: "salary_forecast_in_actual_month",
          category: "proactive",
          alerts: [...dedupedExtras],
          _skipAutoResolveExisting: true,
        });
      }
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

  // 2. Auto-resolve uninvoiced_new_job superseded by uninvoiced_revenue or retainer_invoice
  if (revenueJobIds.size > 0 || retainerInvoiceJobIds.size > 0) {
    for (const row of existingRows) {
      if (row.alert_type !== "uninvoiced_new_job" || (row.status !== "active" && row.status !== "pending_automation")) continue;
      const sk = row.payload?.stableJobKey || row.payload?.metadata?.stableJobKey;
      const hitRev = (row.job_id && revenueJobIds.has(row.job_id)) || (sk && revenueJobIds.has(`sk:${sk}`));
      const hitRet = (row.job_id && retainerInvoiceJobIds.has(row.job_id)) || (sk && retainerInvoiceJobIds.has(`sk:${sk}`));
      if (hitRev || hitRet) {
        row.status = "auto_resolved";
        row.auto_resolved_reason = hitRev ? "Superseded by completed job uninvoiced revenue alert" : "Superseded by retainer invoice overdue alert";
        row.last_rechecked_at = nowIso;
        toUpsert.push(row);
        resolvedCount.autoResolved++;
      }
    }
  }

  // 2b. Auto-resolve skipped-duplicate crmCopiedConfChecked rows & retired alert types (matches triageSweepService.js)
  for (const row of existingRows) {
    if (
      (row.status === "active" || row.status === "pending_automation") &&
      isRetiredAlertType(row.alert_type)
    ) {
      row.status = "auto_resolved";
      row.auto_resolved_reason = "Alert type retired";
      row.last_rechecked_at = nowIso;
      toUpsert.push(row);
      resolvedCount.autoResolved++;
      continue;
    }
    if (
      row.alert_type === "crmCopiedConfChecked" &&
      (row.status === "active" || row.status === "pending_automation") &&
      (String(row.alert_summary || "").includes("Skipped Copy: Job with Project Code") ||
        String(row.alert_summary || "").includes("already exists in Confirmed"))
    ) {
      row.status = "auto_resolved";
      row.auto_resolved_reason = "Skipped duplicate copy";
      row.last_rechecked_at = nowIso;
      toUpsert.push(row);
      resolvedCount.autoResolved++;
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

    const currentItemAlertKeys = new Set((item.alerts || []).map((a) => a?.alertKey).filter(Boolean));
    const currentItemSubjectKeys = new Set(derivedAlerts.map((e) => e.derived.subjectKey));

    // Pre-match & claim best existing row per alert BEFORE auto-resolve so legacy fingerprint
    // matches (e.g. acc_inv_no:1193 -> acc_inv:<uuid> or crm_app_hash -> crm_deal) never
    // get auto-resolved and revived in the same pass.
    for (const entry of derivedAlerts) {
      const { alert, derived } = entry;
      const fpSet = new Set();
      if (derived.legacyFingerprintHash) fpSet.add(derived.legacyFingerprintHash);
      if (alert?._fingerprint) fpSet.add(String(alert._fingerprint).trim());
      if (alert?._legacyFingerprint) fpSet.add(String(alert._legacyFingerprint).trim());
      if (Array.isArray(alert?._matchedLegacyFingerprints)) {
        for (const h of alert._matchedLegacyFingerprints) {
          if (h) fpSet.add(String(h).trim());
        }
      }
      const computedLegacyFp = buildAlertFingerprintLegacy({
        ...alert,
        clientName,
        alertType: derived.alertType,
        flagType: derived.alertType,
      });
      if (computedLegacyFp) fpSet.add(computedLegacyFp);
      for (const ch of buildCrmLegacyCompatFingerprints({ ...alert, clientName, alertType: derived.alertType, flagType: derived.alertType })) fpSet.add(ch);
      entry.fpSet = fpSet;

      const candidates = existingRows.filter((row) => {
        if (claimedExistingRows.has(row)) return false;
        if (row.alert_type !== derived.alertType) return false;
        if (row.subject_key === derived.subjectKey) return true;
        if (row.subject_key && currentItemSubjectKeys.has(row.subject_key)) return false;
        if (row.legacy_fingerprint_hash && fpSet.has(row.legacy_fingerprint_hash)) {
          if (
            item.category === "proactive" &&
            alert?._legacyFingerprint &&
            row.legacy_fingerprint_hash === String(alert._legacyFingerprint).trim() &&
            row.legacy_fingerprint_hash !== derived.legacyFingerprintHash
          ) {
            return proactiveLegacyDatesMatch_(alert, row.payload);
          }
          return true;
        }
        if (item.category === "proactive") {
          if (derived.alertType === "sub_zero_cash_dip") {
            return true;
          }
          const snapKey = String(row.payload?.alertKey || "");
          const snapLegacy = String(row.legacy_alert_key || row.payload?.legacyAlertKey || "");
          if (snapKey && currentItemAlertKeys.has(snapKey) && snapKey !== alert?.alertKey) return false;
          if (alert?.alertKey && (snapKey === alert.alertKey || snapLegacy === alert.alertKey)) return true;
          if (derived.legacyAlertKey && (snapKey === derived.legacyAlertKey || snapLegacy === derived.legacyAlertKey)) {
            return proactiveLegacyDatesMatch_(alert, row.payload);
          }
          if (
            (derived.alertType === "autolog_error" || derived.alertType === "infinite_loop") &&
            alert?.alertKey &&
            snapKey.startsWith(`${alert.alertKey}|`)
          ) {
            return true;
          }
        }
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

      const { winner, extraSuperseded } = consolidateSingletonAlertCandidates({ alertType: derived.alertType, canonicalSubjectKey: derived.subjectKey, candidates, nowIso });
      entry.existing = winner;
      claimedExistingRows.add(winner);
      for (const s of extraSuperseded) { claimedExistingRows.add(s); toUpsert.push(s); resolvedCount.autoResolved++; }
      // Supersede lower-priority duplicate active/pending rows sharing the same identity
      for (const dup of candidates) {
        if (dup === winner || claimedExistingRows.has(dup)) continue;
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

    if (isAutoResolvableType && !item._skipAutoResolveExisting) {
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

    const emptyDiscCondHash = item.category === "discrepancy"
      ? deriveAlertSubjectAndCondition(
          { alertType: item.alertType },
          {
            clientId,
            clientName,
            alertTypeOverride: item.alertType,
            categoryOverride: "discrepancy",
          }
        ).conditionHash
      : "";

    let execModeNow = String(
      clientMeta?.alerts_exec_mode ||
      clientMeta?.alertsExecMode ||
      clientMeta?._sbCtx?.alerts_exec_mode ||
      clientMeta?._sbCtx?.alertsExecMode ||
      ""
    ).trim().toLowerCase();
    if (!execModeNow && clientId) {
      execModeNow = String((await loadClientsAlertsExecModeMap(sb).catch(() => null))?.byClientId?.get(clientId)?.mode || "").trim().toLowerCase();
    }

    for (const { alert, derived, existing: preMatched, fpSet } of derivedAlerts) {
      const compositeKey = `${derived.alertType}|${derived.subjectKey}`;
      const existing = preMatched || byTypeSubject.get(compositeKey) || null;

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
        let initialStatus = evaluatePulseAlertAutomationStatus_(derived.alertType, derived.category, clientMeta, nowMs, null, nowMs);
        const derivedFpKey = derived.legacyFingerprintHash ? String(derived.legacyFingerprintHash).trim() : "";
        const isLegacyCachedInitial = Boolean(derivedFpKey && legacyCachedFingerprints instanceof Set && legacyCachedFingerprints.has(derivedFpKey));
        const isLegacyPendingInitial = Boolean(derivedFpKey && legacyPendingFingerprints instanceof Set && legacyPendingFingerprints.has(derivedFpKey));
        if (initialStatus === "pending_automation" && isLegacyCachedInitial) initialStatus = "active";
        else if (initialStatus === "active" && isLegacyPendingInitial && !isLegacyCachedInitial) initialStatus = "pending_automation";
        const ignMeta = (execModeNow === "shadow" || execModeNow === "legacy")
          ? { initialStatus, ignoreReason: "", historyEntry: { at: nowIso, event: "created", status: initialStatus } }
          : resolveLearnedAutoIgnoreForNewAlert(learnedBundle, derived, snapshotClean, initialStatus, nowIso);
        initialStatus = ignMeta.initialStatus;
        const newRow = buildRowFromDerived_(derived, {
          status: initialStatus,
          ...(ignMeta.ignoreReason ? { ignore_reason: ignMeta.ignoreReason, handled_condition_hash: derived.conditionHash, actioned_at: nowIso, action_kind: "acknowledged", action_taken: "Auto-ignored (learned rule)" } : {}),
          alert_summary: summary, beyond_legacy_grid_cap: Boolean(alert?.beyondLegacyGridCap), payload: snapshotClean,
          first_seen_at: nowIso, last_seen_at: nowIso, last_rechecked_at: nowIso, history: [ignMeta.historyEntry],
        });
        applyCachedOptionsToPulseRow_(newRow, "", Boolean(schema.cachedOptionsReady));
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
            { timestamp: nowIso, text: "[Auto-reopened] Underlying alert condition detected again.", system: true },
          ];
          migrateSubjectKeyIfSafe_(existing, derived.subjectKey);
          existing.alert_summary = summary;
          existing.condition_hash = derived.conditionHash;
          existing.legacy_fingerprint_hash = derived.legacyFingerprintHash;
          existing.last_rechecked_at = nowIso;
          existing.last_seen_at = nowIso;
          existing.payload = { ...(existing.payload || {}), ...snapshotClean };
          applyCachedOptionsToPulseRow_(existing, "", Boolean(schema.cachedOptionsReady));
          toUpsert.push(existing);
          resolvedCount.revived++;
        }
        continue;
      }

      // Case 2: Auto-resolved regular alert returning (never revive alerts with an ignore reason)
      if (existing.status === "auto_resolved" && !existing.ignore_reason) {
        let revivedStatus = evaluatePulseAlertAutomationStatus_(derived.alertType, derived.category, clientMeta, nowMs, null, nowMs);
        const revivedFpKey = derived.legacyFingerprintHash ? String(derived.legacyFingerprintHash).trim() : "";
        const isLegacyCachedRevived = Boolean(revivedFpKey && legacyCachedFingerprints instanceof Set && legacyCachedFingerprints.has(revivedFpKey));
        const isLegacyPendingRevived = Boolean(revivedFpKey && legacyPendingFingerprints instanceof Set && legacyPendingFingerprints.has(revivedFpKey));
        if (revivedStatus === "pending_automation" && isLegacyCachedRevived) revivedStatus = "active";
        else if (revivedStatus === "active" && isLegacyPendingRevived && !isLegacyCachedRevived) revivedStatus = "pending_automation";
        const revivedIgnMeta = (execModeNow === "relational_read" || execModeNow === "relational_only")
          ? resolveLearnedAutoIgnoreForNewAlert(learnedBundle, derived, snapshotClean, revivedStatus, nowIso)
          : { initialStatus: revivedStatus, ignoreReason: "", historyEntry: { at: nowIso, event: "revived", status: revivedStatus } };
        revivedStatus = revivedIgnMeta.initialStatus;
        migrateSubjectKeyIfSafe_(existing, derived.subjectKey);
        existing.status = revivedStatus;
        if (revivedIgnMeta.ignoreReason) {
          existing.ignore_reason = revivedIgnMeta.ignoreReason;
          existing.handled_condition_hash = derived.conditionHash;
          existing.actioned_at = nowIso;
          existing.action_kind = "acknowledged";
          existing.action_taken = "Auto-ignored (learned rule)";
        }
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
        applyCachedOptionsToPulseRow_(existing, "", Boolean(schema.cachedOptionsReady));
        existing.history = appendHistoryEntry_(existing.history, revivedIgnMeta.ignoreReason ? revivedIgnMeta.historyEntry : {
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
        } else if (derived.category === "proactive" && (existing.status === "accepted" || existing.status === "ignored")) {
          const evalRes = evaluateProactiveAcceptedSituationChange_(alert, oldPayload, { isLegacyMatch });
          situationChanged = evalRes.situationChanged;
          revivalChanges = evalRes.changes;
        } else if (derived.category === "discrepancy") {
          const fpMatchesExisting = Boolean(
            existing.legacy_fingerprint_hash &&
            fpSet instanceof Set &&
            fpSet.has(existing.legacy_fingerprint_hash)
          );
          const hasRealHandledCond = Boolean(
            existing.handled_condition_hash &&
            existing.handled_condition_hash !== emptyDiscCondHash
          );
          const condMatchesExisting = Boolean(
            hasRealHandledCond && existing.handled_condition_hash === derived.conditionHash
          );
          situationChanged = !(fpMatchesExisting || condMatchesExisting);
          if (situationChanged && derived.alertType.startsWith("crm") && oldPayload?.data && !hasSemanticCrmDiscrepancyChange(oldPayload, alert, derived.alertType)) {
            situationChanged = false;
          }
        }

        const reviewAfterYmd = String(existing.review_after_date || oldPayload?.reviewAfterDate || "").trim().slice(0, 10);
        const todayYmd = String(nowIso || "").slice(0, 10);
        let revivedByReviewDate = false;
        if (
          !situationChanged &&
          (existing.status === "ignored" || existing.ignore_reason) &&
          /^\d{4}-\d{2}-\d{2}$/.test(reviewAfterYmd) &&
          /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) &&
          reviewAfterYmd <= todayYmd
        ) {
          situationChanged = true;
          revivedByReviewDate = true;
          revivalChanges = [`ignore review date reached (${reviewAfterYmd})`];
        }

        if (situationChanged) {
          const prevIgnore = existing.ignore_reason
            ? {
                ignoreReason: existing.ignore_reason,
                changeReason: revivedByReviewDate
                  ? `ignore review date reached (${reviewAfterYmd})`
                  : derived.category === "discrepancy"
                    ? buildDiscrepancyIgnoreChangeReason_(oldPayload, alert, derived)
                    : "underlying data updated",
              }
            : existing.previous_ignore_reason;
          if (prevIgnore) {
            snapshotClean.previousIgnoreReason = prevIgnore;
          }
          if (revivedByReviewDate) {
            delete snapshotClean.reviewAfterDate;
          }
          if (derived.category === "discrepancy" && existing.status === "accepted" && !existing.ignore_reason) {
            existing.was_accepted = true;
          }
          const rawReason = revivalChanges.length > 0 ? revivalChanges.join("; ") : "Underlying figures changed";
          const changeReason = rawReason.charAt(0).toUpperCase() + rawReason.slice(1);
          const prevAck = derived.category === "proactive" && existing.status === "accepted"
            ? {
              acknowledgedAt: existing.actioned_at || existing.last_seen_at || "",
              acknowledgedBy: existing.actioned_by_name || existing.actioned_by_email || "",
              changeReason,
            }
            : existing.previous_ack_info;

          let resurfacedStatus = evaluatePulseAlertAutomationStatus_(
            derived.alertType,
            derived.category,
            clientMeta,
            nowMs,
            null,
            nowMs
          );
          const derivedFpKey = derived.legacyFingerprintHash ? String(derived.legacyFingerprintHash).trim() : "";
          const isLegacyCachedResurfaced = Boolean(
            derivedFpKey && legacyCachedFingerprints instanceof Set && legacyCachedFingerprints.has(derivedFpKey)
          );
          const isLegacyPendingResurfaced = Boolean(
            derivedFpKey && legacyPendingFingerprints instanceof Set && legacyPendingFingerprints.has(derivedFpKey)
          );
          if (resurfacedStatus === "pending_automation" && isLegacyCachedResurfaced) {
            resurfacedStatus = "active";
          } else if (resurfacedStatus === "active" && isLegacyPendingResurfaced && !isLegacyCachedResurfaced) {
            resurfacedStatus = "pending_automation";
          }
          migrateSubjectKeyIfSafe_(existing, derived.subjectKey);
          existing.status = resurfacedStatus;
          existing.ignore_reason = "";
          existing.review_after_date = "";
          existing.handled_condition_hash = "";
          existing.permanently_ignored_in_inbox = false;
          if (derived.category === "discrepancy") {
            existing.first_seen_at = nowIso;
          }
          existing.previous_ignore_reason = prevIgnore || null;
          existing.previous_ack_info = prevAck || null;
          existing.condition_hash = derived.conditionHash;
          existing.legacy_fingerprint_hash = derived.legacyFingerprintHash;
          existing.alert_summary = summary;
          existing.payload = snapshotClean;
          applyCachedOptionsToPulseRow_(existing, "", Boolean(schema.cachedOptionsReady));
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
          const nextHandled = (existing.status === "ignored" || existing.ignore_reason) ? derived.conditionHash : existing.handled_condition_hash;
          if (migratedKey || Boolean(existing._consolidatedDirty) || existing.legacy_fingerprint_hash !== derived.legacyFingerprintHash || existing.condition_hash !== derived.conditionHash || existing.handled_condition_hash !== nextHandled) {
            existing.legacy_fingerprint_hash = derived.legacyFingerprintHash;
            existing.condition_hash = derived.conditionHash;
            if (existing.status === "ignored" || existing.ignore_reason) existing.handled_condition_hash = derived.conditionHash;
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
      let resetPendingDetectedAt = false;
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
        const conditionOrLegacyFpChanged = Boolean(
          (derived.conditionHash && existing.condition_hash && existing.condition_hash !== derived.conditionHash) ||
          (derived.legacyFingerprintHash &&
            existing.legacy_fingerprint_hash &&
            existing.legacy_fingerprint_hash !== derived.legacyFingerprintHash)
        );
        const hasLegacyPending =
          legacyPendingFingerprints instanceof Set &&
          Boolean(
            derived.legacyFingerprintHash &&
              legacyPendingFingerprints.has(String(derived.legacyFingerprintHash).trim())
          );
        const hasLegacyCached =
          legacyCachedFingerprints instanceof Set &&
          Boolean(
            (derived.legacyFingerprintHash &&
              legacyCachedFingerprints.has(String(derived.legacyFingerprintHash).trim())) ||
            (!conditionOrLegacyFpChanged &&
              existing.legacy_fingerprint_hash &&
              legacyCachedFingerprints.has(String(existing.legacy_fingerprint_hash).trim()))
          );
        if (conditionOrLegacyFpChanged) {
          resetPendingDetectedAt = true;
        }
        const firstSeenMs = conditionOrLegacyFpChanged
          ? null
          : (existing.first_seen_at ? Date.parse(existing.first_seen_at) : null);
        const detectedAtMs = conditionOrLegacyFpChanged
          ? nowMs
          : existing.payload?.detectedAt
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
        if (hasLegacyCached || (!hasLegacyPending && evalStatus === "active")) {
          existing.status = "active";
          wokePendingAuto = true;
        }
      }

      const migratedKeyActive = migrateSubjectKeyIfSafe_(existing, derived.subjectKey);
      const changed =
        migratedKeyActive ||
        Boolean(existing._consolidatedDirty) ||
        wokeSnooze ||
        wokePendingAuto ||
        resetPendingDetectedAt ||
        existing.condition_hash !== derived.conditionHash ||
        existing.alert_summary !== summary ||
        existing.legacy_fingerprint_hash !== derived.legacyFingerprintHash ||
        existing.job_id !== derived.entityFks.job_id;

      if (changed) {
        const conditionChanged = existing.condition_hash !== derived.conditionHash;
        const preservedOpts = conditionChanged ? "" : extractCachedOptionsFromPulseRow_(existing);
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
          detectedAt: resetPendingDetectedAt ? nowIso : (existing.payload?.detectedAt || existing.first_seen_at || nowIso),
        };
        applyCachedOptionsToPulseRow_(existing, preservedOpts, Boolean(schema.cachedOptionsReady));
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
    const { id: rowId, _origSubjectKey, _consolidatedDirty, ...rawPayload } = row;
    const cleanPayload = sanitizeAlertRowFks_(rawPayload, lookups);
    applyCachedOptionsToPulseRow_(
      cleanPayload,
      extractCachedOptionsFromPulseRow_(cleanPayload),
      Boolean(schema.cachedOptionsReady)
    );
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
    const alertsByClientKey = new Map();
    for (const alert of alerts) {
      if (!alert?.clientName) continue;
      const cKey = String(alert.clientName).trim().toLowerCase();
      if (!alertsByClientKey.has(cKey)) alertsByClientKey.set(cKey, []);
      alertsByClientKey.get(cKey).push(alert);
    }
    const batch = [];

    for (const alert of alerts) {
      if (!alert?.clientName) continue;
      const cKey = String(alert.clientName).trim().toLowerCase();
      if (!clientCache.has(cKey)) {
        const cl = await resolveClientRow_(sb, { clientName: alert.clientName });
        clientCache.set(cKey, cl);
        if (cl?.id && getClientAlertsExecMode(cl) !== "legacy") {
          const clAlerts = alertsByClientKey.get(cKey) || [alert];
          lookupCache.set(
            cl.id,
            clAlerts.length <= 50
              ? await loadTargetedAlertEntityLookups_(sb, cl.id, clAlerts)
              : await loadClientAlertEntityLookups(sb, cl.id)
          );
        }
      }
      const cl = clientCache.get(cKey);
      if (!cl?.id || getClientAlertsExecMode(cl) === "legacy") continue;

      const lookups = lookupCache.get(cl.id) || null;
      const derived = deriveAlertSubjectAndCondition(alert, {
        clientId: cl.id,
        clientName: cl.client_name,
        entityLookups: lookups,
      });
      let existing = null;
      if (derived.legacyFingerprintHash) {
        const { data: exMatch } = await sb
          .from("pulse_alerts")
          .select(buildPulseAlertSelectCols_(Boolean(schema.cachedOptionsReady)))
          .eq("client_id", cl.id)
          .eq("alert_type", derived.alertType)
          .eq("legacy_fingerprint_hash", derived.legacyFingerprintHash)
          .limit(1)
          .maybeSingle();
        if (exMatch?.id) existing = exMatch;
      }
      if (existing) seedLiveIdsFromExistingAlert_(lookups, existing);
      if (existing?.subject_key && existing.subject_key !== derived.subjectKey) {
        derived.subjectKey = existing.subject_key;
      }

      const summary = typeof alert.summary === "object" && alert.summary !== null
        ? (alert.summary.summary || "")
        : String(alert.summary || alert.heading || alert.detail || existing?.alert_summary || "");

      const rawTypeIg = String(alert?.flagType || alert?.alertType || alert?.type || "");
      const isCrmIg = alert?.type === "crm" || rawTypeIg.startsWith("crm");
      const isMissingDiscrepancyIg = !isCrmIg && Array.isArray(alert?.data?.flags) && String(alert.data.flags[0] || "").trim() === "1";

      const rowPayload = buildRowFromDerived_(derived, {
        status: "ignored",
        handled_condition_hash: derived.conditionHash,
        alert_summary: summary,
        ignore_reason: String(ignoreReason || ""),
        review_after_date: reviewAfterDate || "",
        beyond_legacy_grid_cap: Boolean(alert?.beyondLegacyGridCap ?? existing?.beyond_legacy_grid_cap),
        permanently_ignored_in_inbox: Boolean(permanentlyIgnoredInInbox && isMissingDiscrepancyIg),
        payload: { ...safeJsonParse_(alert.dataSnapshot, alert), ignoreReason },
        first_seen_at: existing?.first_seen_at || nowIso,
        actioned_at: nowIso,
        actioned_by_email: String(sessionUser?.email || ""),
        actioned_by_name: String(sessionUser?.name || ""),
        action_kind: "acknowledged",
        action_taken: "Ignored",
        last_rechecked_at: nowIso,
        history: appendHistoryEntry_(existing?.history, { at: nowIso, event: "ignored", by: sessionUser?.email || "" }),
      });
      preserveExistingAlertFks_(rowPayload, existing);
      applyCachedOptionsToPulseRow_(rowPayload, "", Boolean(schema.cachedOptionsReady));
      batch.push(sanitizeAlertRowFks_(rowPayload, lookups));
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

async function findPulseAlertIdsBySyntheticCompatHashes_(sb, hashes = [], { clientId = null, extraCols = "" } = {}) {
  const cleanHex = [...new Set(
    (Array.isArray(hashes) ? hashes : [hashes])
      .map((h) => String(h || "").trim().toLowerCase())
      .filter((h) => /^[0-9a-f]{16}$/.test(h))
  )];
  if (!sb || cleanHex.length === 0) return [];
  const hexSet = new Set(cleanHex);
  const selectCols = extraCols
    ? `id, client_id, alert_type, subject_key, legacy_fingerprint_hash, ${extraCols}`
    : "id, client_id, alert_type, subject_key, legacy_fingerprint_hash";
  const { data: emptyFpRows } = await fetchAllPagedRows((from, to) => {
    let emptyQ = sb
      .from("pulse_alerts")
      .select(selectCols)
      .eq("legacy_fingerprint_hash", "")
      .order("id", { ascending: true });
    if (clientId) emptyQ = emptyQ.eq("client_id", clientId);
    return emptyQ.range(from, to);
  });
  return (Array.isArray(emptyFpRows) ? emptyFpRows : []).filter((r) =>
    hexSet.has(String(buildCompatFingerprintForPulseRow_(r) || "").toLowerCase())
  );
}

export async function mirrorUnignoreAlertToPulseAlerts({ fingerprintHash = "", clientName = "" } = {}) {
  try {
    const sb = getSupabaseAdmin();
    if (!sb || !fingerprintHash) return { skipped: true };
    const schema = await checkPulseAlertsSchemaStatus(sb);
    if (!schema.alertsTableReady) return { skipped: true, reason: "schema_not_ready" };

    const unignorePatch = {
      status: "active",
      ignore_reason: "",
      review_after_date: "",
      handled_condition_hash: "",
      permanently_ignored_in_inbox: false,
      last_rechecked_at: new Date().toISOString(),
    };
    let resolvedClientId = null;
    let q = sb
      .from("pulse_alerts")
      .update(unignorePatch)
      .eq("legacy_fingerprint_hash", fingerprintHash);
    if (clientName) {
      const cl = await resolveClientRow_(sb, { clientName });
      if (cl?.id) {
        resolvedClientId = cl.id;
        q = q.eq("client_id", cl.id);
      }
    }
    const { data: updatedRows, error } = await q.select("id");
    if (error) throw new Error(error.message);
    if ((!updatedRows || updatedRows.length === 0) && /^[0-9a-f]{16}$/i.test(String(fingerprintHash).trim())) {
      const matched = await findPulseAlertIdsBySyntheticCompatHashes_(sb, [fingerprintHash], { clientId: resolvedClientId });
      const matchedIds = matched.map((r) => r.id).filter(Boolean);
      if (matchedIds.length > 0) {
        let synQ = sb.from("pulse_alerts").update(unignorePatch).in("id", matchedIds);
        if (resolvedClientId) synQ = synQ.eq("client_id", resolvedClientId);
        const { error: synErr } = await synQ;
        if (synErr) throw new Error(synErr.message);
      }
    }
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
  alert = undefined,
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
      if (!cl?.id || getClientAlertsExecMode(cl) === "legacy") return { skipped: true };
      const lookups = await loadTargetedAlertEntityLookups_(sb, cl.id, [
        { ...alert, ...(fingerprintHash ? { fingerprintHash } : {}) },
      ]);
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
      let existing = null;
      if (derived.legacyFingerprintHash) {
        const { data: exMatch } = await sb
          .from("pulse_alerts")
          .select(buildPulseAlertSelectCols_(Boolean(schema.cachedOptionsReady)))
          .eq("client_id", cl.id)
          .eq("alert_type", derived.alertType)
          .eq("legacy_fingerprint_hash", derived.legacyFingerprintHash)
          .limit(1)
          .maybeSingle();
        if (exMatch?.id) existing = exMatch;
      }
      if (existing) seedLiveIdsFromExistingAlert_(lookups, existing);
      if (existing?.subject_key && existing.subject_key !== derived.subjectKey) {
        derived.subjectKey = existing.subject_key;
      }
      const effSummary = summary || (typeof alert.summary === "string" ? alert.summary : alert.summary?.summary || alert.heading || existing?.alert_summary || "");
      const rowPayload = buildRowFromDerived_(derived, {
        status: "accepted",
        handled_condition_hash: derived.conditionHash,
        alert_summary: effSummary,
        beyond_legacy_grid_cap: Boolean(alert?.beyondLegacyGridCap ?? existing?.beyond_legacy_grid_cap),
        payload: safeJsonParse_(alert.dataSnapshot, alert),
        first_seen_at: existing?.first_seen_at || nowIso,
        actioned_at: nowIso,
        actioned_by_email: String(sessionUser?.email || ""),
        actioned_by_name: String(sessionUser?.name || ""),
        action_kind: actionKind === "actioned" ? "actioned" : "acknowledged",
        action_taken: String(actionTaken || "Actioned"),
        last_rechecked_at: nowIso,
        history: appendHistoryEntry_(existing?.history, { at: nowIso, event: "accepted", by: sessionUser?.email || "" }),
      });
      preserveExistingAlertFks_(rowPayload, existing);
      applyCachedOptionsToPulseRow_(rowPayload, "", Boolean(schema.cachedOptionsReady));
      sanitizeAlertRowFks_(rowPayload, lookups);
      const { error: upsertErr } = await sb.from("pulse_alerts").upsert(
        rowPayload,
        { onConflict: "client_id,alert_type,subject_key" }
      );
      if (upsertErr) throw new Error(upsertErr.message);
      return { skipped: false };
    }

    const acceptedPatch = {
      status: "accepted",
      actioned_at: nowIso,
      actioned_by_email: String(sessionUser?.email || ""),
      actioned_by_name: String(sessionUser?.name || ""),
      action_kind: actionKind === "actioned" ? "actioned" : "acknowledged",
      action_taken: String(actionTaken || "Actioned"),
      last_rechecked_at: nowIso,
      ...(schema.cachedOptionsReady ? { cached_options_json: "" } : {}),
    };
    let resolvedAcceptClientId = null;
    let acceptQ = sb
      .from("pulse_alerts")
      .update(acceptedPatch)
      .eq("legacy_fingerprint_hash", fingerprintHash);
    if (effClientName) {
      const cl = await resolveClientRow_(sb, { clientName: effClientName });
      if (cl?.id) {
        resolvedAcceptClientId = cl.id;
        acceptQ = acceptQ.eq("client_id", cl.id);
      }
    }
    const { data: updatedAcceptRows, error: updErr } = await acceptQ.select("id");
    if (updErr) throw new Error(updErr.message);
    if ((!updatedAcceptRows || updatedAcceptRows.length === 0) && /^[0-9a-f]{16}$/i.test(String(fingerprintHash).trim())) {
      const matched = await findPulseAlertIdsBySyntheticCompatHashes_(sb, [fingerprintHash], { clientId: resolvedAcceptClientId });
      const matchedIds = matched.map((r) => r.id).filter(Boolean);
      if (matchedIds.length > 0) {
        let synQ = sb.from("pulse_alerts").update(acceptedPatch).in("id", matchedIds);
        if (resolvedAcceptClientId) synQ = synQ.eq("client_id", resolvedAcceptClientId);
        const { error: synErr } = await synQ;
        if (synErr) throw new Error(synErr.message);
      }
    }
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
      if (!cl?.id || getClientAlertsExecMode(cl) === "legacy") return { skipped: true };
      const lookups = await loadTargetedAlertEntityLookups_(sb, cl.id, [
        { ...alert, ...(fingerprintHash ? { fingerprintHash } : {}) },
      ]);
      const derived = deriveAlertSubjectAndCondition(
        { ...alert, ...(fingerprintHash ? { fingerprintHash } : {}) },
        { clientId: cl.id, clientName: cl.client_name, entityLookups: lookups }
      );
      let existing = null;
      if (derived.legacyFingerprintHash) {
        const { data: exMatch } = await sb
          .from("pulse_alerts")
          .select(buildPulseAlertSelectCols_(Boolean(schema.cachedOptionsReady)))
          .eq("client_id", cl.id)
          .eq("alert_type", derived.alertType)
          .eq("legacy_fingerprint_hash", derived.legacyFingerprintHash)
          .limit(1)
          .maybeSingle();
        if (exMatch?.id) existing = exMatch;
      }
      if (existing) seedLiveIdsFromExistingAlert_(lookups, existing);
      if (existing?.subject_key && existing.subject_key !== derived.subjectKey) {
        derived.subjectKey = existing.subject_key;
      }
      const snoozedTs = toIsoOrNull_(snoozedUntil);
      const rowPayload = buildRowFromDerived_(derived, {
        status: "snoozed",
        snoozed_until: snoozedTs,
        task_note: String(noteText || alert.taskNote || existing?.task_note || ""),
        further_notes: Array.isArray(alert.furtherNotes) ? alert.furtherNotes : (Array.isArray(existing?.further_notes) ? existing.further_notes : []),
        beyond_legacy_grid_cap: Boolean(alert?.beyondLegacyGridCap ?? existing?.beyond_legacy_grid_cap),
        alert_summary: typeof alert.summary === "string" ? alert.summary : (alert.summary?.summary || alert.heading || existing?.alert_summary || ""),
        payload: safeJsonParse_(alert.dataSnapshot, alert),
        first_seen_at: existing?.first_seen_at || nowIso,
        last_rechecked_at: nowIso,
        history: appendHistoryEntry_(existing?.history, { at: nowIso, event: "snoozed", by: sessionUser?.email || "" }),
      });
      preserveExistingAlertFks_(rowPayload, existing);
      applyCachedOptionsToPulseRow_(
        rowPayload,
        alert.cachedOptionsJSON || extractCachedOptionsFromPulseRow_(existing),
        Boolean(schema.cachedOptionsReady)
      );
      sanitizeAlertRowFks_(rowPayload, lookups);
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
          .eq("fingerprint_hash", derived.legacyFingerprintHash)
          .eq("client_name", cl.client_name);
        if (taskLinkErr) throw new Error(taskLinkErr.message);
      }
      return { skipped: false };
    }

    if (hashes.length === 0) return { skipped: true };

    let resolvedSnoozeClientId = null;
    if (clientName || alert?.clientName) {
      const cl = await resolveClientRow_(sb, { clientName: clientName || alert?.clientName });
      if (cl?.id) resolvedSnoozeClientId = cl.id;
    }

    if (op === "unsnooze") {
      const unsnoozePatch = { status: "active", snoozed_until: null, last_rechecked_at: nowIso };
      let uq = sb.from("pulse_alerts").update(unsnoozePatch).in("legacy_fingerprint_hash", hashes);
      if (resolvedSnoozeClientId) uq = uq.eq("client_id", resolvedSnoozeClientId);
      const { data: uRows, error: unsnoozeErr } = await uq.select("id");
      if (unsnoozeErr) throw new Error(unsnoozeErr.message);
      if (!uRows || uRows.length === 0) {
        const matched = await findPulseAlertIdsBySyntheticCompatHashes_(sb, hashes, { clientId: resolvedSnoozeClientId });
        const matchedIds = matched.map((r) => r.id).filter(Boolean);
        if (matchedIds.length > 0) {
          let synQ = sb.from("pulse_alerts").update(unsnoozePatch).in("id", matchedIds);
          if (resolvedSnoozeClientId) synQ = synQ.eq("client_id", resolvedSnoozeClientId);
          const { error: synErr } = await synQ;
          if (synErr) throw new Error(synErr.message);
        }
      }
      if (schema.tasksFkReady) {
        let taskUnsnoozeQ = sb
          .from("pma_tasks")
          .update({ snoozed_until_ts: null })
          .in("fingerprint_hash", hashes);
        if (resolvedSnoozeClientId) {
          taskUnsnoozeQ = taskUnsnoozeQ.or(`client_id.eq.${resolvedSnoozeClientId},client_name.eq."${String(clientName || alert?.clientName || "").replace(/"/g, '\\"')}"`);
        } else if (clientName || alert?.clientName) {
          taskUnsnoozeQ = taskUnsnoozeQ.eq("client_name", String(clientName || alert?.clientName).trim());
        }
        const { error: taskUnsnoozeErr } = await taskUnsnoozeQ;
        if (taskUnsnoozeErr) throw new Error(taskUnsnoozeErr.message);
      }
    } else if (op === "resolve") {
      const resolvePatch = {
        status: "snoozed_resolved",
        auto_resolved_reason: "",
        actioned_at: nowIso,
        actioned_by_email: String(sessionUser?.email || ""),
        actioned_by_name: String(sessionUser?.name || ""),
        last_rechecked_at: nowIso,
      };
      let rq = sb.from("pulse_alerts").update(resolvePatch).in("legacy_fingerprint_hash", hashes);
      if (resolvedSnoozeClientId) rq = rq.eq("client_id", resolvedSnoozeClientId);
      const { data: rRows, error: resolveErr } = await rq.select("id");
      if (resolveErr) throw new Error(resolveErr.message);
      if (!rRows || rRows.length === 0) {
        const matched = await findPulseAlertIdsBySyntheticCompatHashes_(sb, hashes, { clientId: resolvedSnoozeClientId });
        const matchedIds = matched.map((r) => r.id).filter(Boolean);
        if (matchedIds.length > 0) {
          let synQ = sb.from("pulse_alerts").update(resolvePatch).in("id", matchedIds);
          if (resolvedSnoozeClientId) synQ = synQ.eq("client_id", resolvedSnoozeClientId);
          const { error: synErr } = await synQ;
          if (synErr) throw new Error(synErr.message);
        }
      }
    } else if (op === "note" && noteText) {
      let { data: existing } = await fetchAllPagedRows(() => {
        let eq = sb
          .from("pulse_alerts")
          .select("id, further_notes")
          .in("legacy_fingerprint_hash", hashes)
          .order("id", { ascending: true });
        if (resolvedSnoozeClientId) eq = eq.eq("client_id", resolvedSnoozeClientId);
        return eq;
      });
      if (!existing || existing.length === 0) {
        existing = await findPulseAlertIdsBySyntheticCompatHashes_(sb, hashes, {
          clientId: resolvedSnoozeClientId,
          extraCols: "further_notes",
        });
      }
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
  sb: sbArg = null,
  clientName = "",
  invoiceNos = [],
  expenseIds = [],
} = {}) {
  try {
    const sb = sbArg || getSupabaseAdmin();
    if (!sb || !clientName) return { skipped: true };
    const schema = await checkPulseAlertsSchemaStatus(sb);
    if (!schema.alertsTableReady) return { skipped: true, reason: "schema_not_ready" };

    const cl = await resolveClientRow_(sb, { clientName });
    if (!cl?.id) return { skipped: true };

    const cleanInvoiceNos = (Array.isArray(invoiceNos) ? invoiceNos : [])
      .map((no) => String(no || "").trim())
      .filter(Boolean);
    const invIds = [];
    if (cleanInvoiceNos.length > 0) {
      const rawVariants = new Set();
      const normInvKeys = new Set();
      for (const no of cleanInvoiceNos) {
        const strippedHash = no.replace(/^#/, "").trim();
        const k = normRef_(no);
        rawVariants.add(no);
        if (strippedHash) rawVariants.add(strippedHash);
        if (k) {
          rawVariants.add(k);
          rawVariants.add(k.toUpperCase());
          normInvKeys.add(k);
        }
      }
      const [byNumRes, byExtRes] = await Promise.all([
        sb
          .from("accounting_invoices")
          .select("id, invoice_number, external_id, record_kind")
          .eq("client_id", cl.id)
          .in("invoice_number", [...rawVariants]),
        sb
          .from("accounting_invoices")
          .select("id, invoice_number, external_id, record_kind")
          .eq("client_id", cl.id)
          .in("external_id", [...rawVariants]),
      ]);
      const seenAccIds = new Set();
      let matchedAccInvs = [];
      for (const r of [...(byNumRes?.data || []), ...(byExtRes?.data || [])]) {
        if (!r?.id || seenAccIds.has(r.id)) continue;
        seenAccIds.add(r.id);
        matchedAccInvs.push(r);
      }
      const tmpLookups = createEmptyAlertEntityLookups_();
      populateAlertEntityLookups_(tmpLookups, { accInvs: matchedAccInvs });
      if ([...normInvKeys].some((k) => !tmpLookups.accInvByNumber.has(k))) {
        const { data: allAccInvs } = await fetchAllPagedRows(() =>
          sb
            .from("accounting_invoices")
            .select("id, invoice_number, external_id, record_kind")
            .eq("client_id", cl.id)
            .order("id", { ascending: true })
        );
        const rebuiltLookups = createEmptyAlertEntityLookups_();
        populateAlertEntityLookups_(rebuiltLookups, { accInvs: allAccInvs || [] });
        for (const k of normInvKeys) {
          const id = rebuiltLookups.accInvByNumber.get(k);
          if (id) invIds.push(id);
        }
      } else {
        for (const k of normInvKeys) {
          const id = tmpLookups.accInvByNumber.get(k);
          if (id) invIds.push(id);
        }
      }
    }
    const expSubjectKeys = [];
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
 * Central dual-write mirror called from `services/alertMemory.js` so EVERY
 * alert/task/proactive/triage mutation mirrors atomically into `public.pulse_alerts`
 * for clients in `shadow`, `relational_read`, or `relational_only` mode.
 */
export async function syncAlertMemoryRowsToPulseAlerts({
  sb: injectedSb = null,
  rows = [],
  supersededHashes = [],
} = {}) {
  const sb = injectedSb || getSupabaseAdmin();
  const safeRows = Array.isArray(rows) ? rows.filter((r) => r && r.alert_type !== "flag_cleared" && r.fingerprint_hash) : [];
  const safeSuperseded = Array.isArray(supersededHashes) ? [...new Set(supersededHashes.filter(Boolean))] : [];
  if (!sb || (safeRows.length === 0 && safeSuperseded.length === 0)) {
    return { skipped: true, mirrored: 0 };
  }

  let hasRelationalOnlyTouch = false;
  try {
    const modeMap = await loadClientsAlertsExecModeMap(sb);
    if (!modeMap.alertsTableReady) return { skipped: true, reason: "schema_not_ready" };

    const nowIso = new Date().toISOString();
    const groups = new Map();
    for (const r of safeRows) {
      const cName = String(r.client_name || "").trim();
      const cLower = cName.toLowerCase();
      if (!cLower) continue;
      const cl = modeMap.byClientNameLower.get(cLower);
      if (!cl?.id || cl.mode === "legacy") continue;
      if (cl.mode === "relational_only") hasRelationalOnlyTouch = true;
      if (!groups.has(cl.id)) groups.set(cl.id, { cl, items: [] });
      groups.get(cl.id).items.push(r);
    }

    const updatedHashes = new Set();
    let totalMirrored = 0;

    for (const { cl, items } of groups.values()) {
      const selectCols = buildPulseAlertSelectCols_(Boolean(modeMap.cachedOptionsReady));
      const useTargetedPath = items.length <= 50;

      // Pre-parse inputs so targeted FK lookup knows the exact UUIDs/refs needed
      const parsedItems = items.map((sbRow) => {
        const fp = String(sbRow.fingerprint_hash || "").trim();
        const outerSnap = safeJsonParse_(sbRow.data_snapshot, {});
        const innerAlert = outerSnap?.alertData ? safeJsonParse_(outerSnap.alertData, {}) : {};
        const mergedAlertInput = {
          ...(innerAlert && typeof innerAlert === "object" ? innerAlert : {}),
          ...(outerSnap && typeof outerSnap === "object" ? outerSnap : {}),
          clientName: cl.clientName,
          alertType: sbRow.alert_type || outerSnap.alertType || innerAlert.alertType || "",
          flagType: outerSnap.flagType || innerAlert.flagType || sbRow.alert_type || "",
          fingerprintHash: fp,
          alertSummary: sbRow.alert_summary || "",
        };
        return { sbRow, fp, outerSnap, mergedAlertInput };
      });

      const uniqueFps = [...new Set(parsedItems.map((p) => p.fp).filter(Boolean))];
      let lookups;
      let existingRows = [];

      if (useTargetedPath) {
        const [targetedLookups, fpMatchRes] = await Promise.all([
          loadTargetedAlertEntityLookups_(sb, cl.id, parsedItems.map((p) => p.mergedAlertInput)),
          uniqueFps.length > 0
            // bounded-select-ok: targeted .in("legacy_fingerprint_hash", uniqueFps) lookup (Cat236.2 forbids full-table .range())
            ? sb
                .from("pulse_alerts")
                .select(selectCols)
                .eq("client_id", cl.id)
                .in("legacy_fingerprint_hash", uniqueFps)
                .limit(Math.max(100, uniqueFps.length * 5))
            : Promise.resolve({ data: [] }),
        ]);
        lookups = targetedLookups;
        existingRows = Array.isArray(fpMatchRes?.data) ? fpMatchRes.data : [];
      } else {
        const [fullLookups, existingRes] = await Promise.all([
          loadClientAlertEntityLookups(sb, cl.id),
          fetchAllPagedRows(() =>
            sb
              .from("pulse_alerts")
              .select(selectCols)
              .eq("client_id", cl.id)
              .order("id", { ascending: true })
          ),
        ]);
        lookups = fullLookups;
        existingRows = existingRes?.data || [];
      }

      const byTypeSubject = new Map();
      const byTypeFp = new Map();
      const byFp = new Map();
      for (const ex of existingRows) {
        byTypeSubject.set(`${ex.alert_type}|${ex.subject_key}`, ex);
        const effFp = ex.legacy_fingerprint_hash || buildCompatFingerprintForPulseRow_(ex);
        if (effFp) {
          byTypeFp.set(`${ex.alert_type}|${effFp}`, ex);
          if (!byFp.has(effFp)) byFp.set(effFp, ex);
        }
      }

      // Derive subjects once up front so targeted path can also check (alert_type, subject_key) hits
      const derivedItems = parsedItems.map((p) => ({
        ...p,
        derived: deriveAlertSubjectAndCondition(p.mergedAlertInput, {
          clientId: cl.id,
          clientName: cl.clientName,
          alertTypeOverride: p.sbRow.alert_type || "",
          categoryOverride: p.sbRow.category || "",
          entityLookups: lookups,
        }),
      }));

      if (useTargetedPath) {
        const missingTypes = new Set();
        const missingSubjects = new Set();
        for (const item of derivedItems) {
          const matchedByFp = item.fp
            ? (byTypeFp.get(`${item.derived.alertType}|${item.fp}`) || byFp.get(item.fp) || null)
            : null;
          const osKey = String(item.outerSnap?.subjectKey || "").trim();
          if (!matchedByFp && item.derived.alertType && (item.derived.subjectKey || osKey)) {
            missingTypes.add(item.derived.alertType);
            if (item.derived.subjectKey) missingSubjects.add(item.derived.subjectKey);
            if (osKey) missingSubjects.add(osKey);
          }
        }
        if (missingTypes.size > 0 && missingSubjects.size > 0) {
          const { data: subjRows } = await fetchAllPagedRows(() =>
            sb
              .from("pulse_alerts")
              .select(selectCols)
              .eq("client_id", cl.id)
              .in("alert_type", [...missingTypes])
              .in("subject_key", [...missingSubjects])
              .order("id", { ascending: true })
          );
          for (const ex of subjRows || []) {
            if (!byTypeSubject.has(`${ex.alert_type}|${ex.subject_key}`)) {
              existingRows.push(ex);
              byTypeSubject.set(`${ex.alert_type}|${ex.subject_key}`, ex);
            }
            if (ex.legacy_fingerprint_hash) {
              if (!byTypeFp.has(`${ex.alert_type}|${ex.legacy_fingerprint_hash}`)) {
                byTypeFp.set(`${ex.alert_type}|${ex.legacy_fingerprint_hash}`, ex);
              }
              if (!byFp.has(ex.legacy_fingerprint_hash)) byFp.set(ex.legacy_fingerprint_hash, ex);
            }
          }
        }
      }

      const bestByKey = new Map();
      const taskLinks = [];

      for (const { sbRow, fp, outerSnap, derived } of derivedItems) {
        if (fp) updatedHashes.add(fp);

        // Match existing canonical row by bridged (alert_type, legacy_fingerprint_hash) first,
        // matching alertsParityWatchdogService.js verbatim so dual-key rows update in place.
        const matchedByFp = fp ? (byTypeFp.get(`${derived.alertType}|${fp}`) || byFp.get(fp) || null) : null;
        const matchedBySubject = byTypeSubject.get(`${derived.alertType}|${derived.subjectKey}`) || (outerSnap?.subjectKey ? byTypeSubject.get(`${derived.alertType}|${String(outerSnap.subjectKey).trim()}`) : null) || null;
        const existing = matchedByFp || matchedBySubject || null;

        if (existing) seedLiveIdsFromExistingAlert_(lookups, existing);

        if (existing?.subject_key && existing.subject_key !== derived.subjectKey) {
          let ownedByOther = existingRows.some(
            (other) =>
              other !== existing &&
              other.alert_type === derived.alertType &&
              other.subject_key === existing.subject_key
          );
          if (!ownedByOther && useTargetedPath && existing.id) {
            const { data: collisionRow } = await sb
              .from("pulse_alerts")
              .select("id")
              .eq("client_id", cl.id)
              .eq("alert_type", derived.alertType)
              .eq("subject_key", existing.subject_key)
              .neq("id", existing.id)
              .limit(1);
            ownedByOther = Array.isArray(collisionRow) && collisionRow.length > 0;
          }
          if (!ownedByOther) {
            derived.subjectKey = existing.subject_key;
          }
        }

        const pulseStatus = mapLegacyStatusToPulseAlertStatus(sbRow.status || "cached");
        const ignoreReason = String(sbRow.ignore_reason ?? "").trim();
        const reviewAfterDate = /^\d{4}-\d{2}-\d{2}$/.test(String(outerSnap.reviewAfterDate || "").trim())
          ? String(outerSnap.reviewAfterDate).trim()
          : (pulseStatus === "ignored" ? String(existing?.review_after_date || "") : "");
        const snoozedUntil = pulseStatus === "snoozed" ? toIsoOrNull_(outerSnap.snoozedUntil) : null;
        const taskNote =
          pulseStatus === "snoozed" || pulseStatus === "snoozed_resolved"
            ? String(outerSnap.taskNote ?? existing?.task_note ?? "")
            : "";
        const furtherNotes = Array.isArray(outerSnap.furtherNotes)
          ? outerSnap.furtherNotes
          : (Array.isArray(existing?.further_notes) ? existing.further_notes : []);
        const wasAccepted = Boolean(
          outerSnap.wasAccepted ||
          existing?.was_accepted ||
          (existing?.status === "accepted" && pulseStatus === "auto_resolved")
        );
        const permanentlyIgnoredInInbox =
          pulseStatus === "ignored"
            ? Boolean(outerSnap.permanentlyIgnoredInInbox || existing?.permanently_ignored_in_inbox)
            : false;
        const autoResolvedReason =
          pulseStatus === "auto_resolved" || pulseStatus === "snoozed_resolved"
            ? String(
                outerSnap.autoResolvedReason ??
                (sbRow.status === "superseded" ? "Superseded" : existing?.auto_resolved_reason || "")
              )
            : "";
        const actionedAt =
          toIsoOrNull_(outerSnap.actionedAt || outerSnap.ignoredAt || outerSnap.resolvedAt) ||
          existing?.actioned_at ||
          ((pulseStatus === "accepted" || pulseStatus === "ignored" || pulseStatus === "snoozed_resolved") ? nowIso : null);
        const actionedByEmail = String(
          outerSnap.actionedByEmail || outerSnap.ignoredByEmail || outerSnap.resolvedByEmail || existing?.actioned_by_email || ""
        );
        const actionedByName = String(
          outerSnap.actionedByName || outerSnap.ignoredByName || outerSnap.resolvedByName || existing?.actioned_by_name || ""
        );
        const actionKind = String(
          outerSnap.actionKind || (pulseStatus === "ignored" ? "acknowledged" : existing?.action_kind || "")
        );
        const actionTaken = String(
          outerSnap.actionTaken || outerSnap.resolution || (pulseStatus === "ignored" ? "Ignored" : existing?.action_taken || "")
        );
        const handledConditionHash =
          pulseStatus === "ignored" || pulseStatus === "accepted"
            ? (derived.conditionHash || existing?.condition_hash || "")
            : "";

        const rowPayload = buildRowFromDerived_(derived, {
          status: pulseStatus,
          handled_condition_hash: handledConditionHash,
          alert_summary: String(sbRow.alert_summary || existing?.alert_summary || ""),
          ignore_reason: ignoreReason,
          previous_ignore_reason: outerSnap.previousIgnoreReason ?? existing?.previous_ignore_reason ?? null,
          previous_ack_info: outerSnap.previousAckInfo ?? existing?.previous_ack_info ?? null,
          review_after_date: reviewAfterDate,
          snoozed_until: snoozedUntil,
          task_note: taskNote,
          further_notes: furtherNotes,
          beyond_legacy_grid_cap: Boolean(outerSnap.beyondLegacyGridCap ?? existing?.beyond_legacy_grid_cap),
          auto_resolved_reason: autoResolvedReason,
          was_accepted: wasAccepted,
          permanently_ignored_in_inbox: permanentlyIgnoredInInbox,
          payload: outerSnap && typeof outerSnap === "object" ? outerSnap : (existing?.payload || {}),
          history: appendHistoryEntry_(existing?.history, {
            at: nowIso,
            event: existing ? `mirror_${pulseStatus}` : `created_${pulseStatus}`,
            status: pulseStatus,
          }),
          first_seen_at: toIsoOrNull_(sbRow.first_seen) || existing?.first_seen_at || nowIso,
          last_seen_at: toIsoOrNull_(sbRow.last_seen) || existing?.last_seen_at || nowIso,
          last_rechecked_at: toIsoOrNull_(sbRow.last_rechecked) || nowIso,
          actioned_at: actionedAt,
          actioned_by_email: actionedByEmail,
          actioned_by_name: actionedByName,
          action_kind: actionKind,
          action_taken: actionTaken,
        });

        if (existing?.beyond_legacy_grid_cap && !existing?.legacy_fingerprint_hash) rowPayload.legacy_fingerprint_hash = "";
        preserveExistingAlertFks_(rowPayload, existing);
        applyCachedOptionsToPulseRow_(
          rowPayload,
          sbRow.cached_options_json !== undefined ? sbRow.cached_options_json : extractCachedOptionsFromPulseRow_(existing),
          Boolean(modeMap.cachedOptionsReady)
        );
        sanitizeAlertRowFks_(rowPayload, lookups);

        const k = `${rowPayload.client_id}|${rowPayload.alert_type}|${rowPayload.subject_key}`;
        const prev = bestByKey.get(k);
        if (!prev || reconcileStatusPriority_(rowPayload.status) >= reconcileStatusPriority_(prev.status)) {
          bestByKey.set(k, rowPayload);
        }

        if (pulseStatus === "snoozed" && modeMap.tasksFkReady && fp) {
          taskLinks.push({
            clientId: cl.id,
            alertType: rowPayload.alert_type,
            subjectKey: rowPayload.subject_key,
            fingerprintHash: fp,
            snoozedUntil,
          });
        }
      }

      const toUpsert = Array.from(bestByKey.values());
      for (let i = 0; i < toUpsert.length; i += 200) {
        const chunk = toUpsert.slice(i, i + 200);
        const { error } = await sb
          .from("pulse_alerts")
          .upsert(chunk, { onConflict: "client_id,alert_type,subject_key" });
        if (error) throw new Error(`syncAlertMemoryRowsToPulseAlerts upsert failed (${cl.clientName}): ${error.message}`);
      }
      totalMirrored += toUpsert.length;

      if (taskLinks.length > 0 && modeMap.tasksFkReady) {
        for (const tl of taskLinks) {
          const { data: savedRow } = await sb
            .from("pulse_alerts")
            .select("id")
            .eq("client_id", tl.clientId)
            .eq("alert_type", tl.alertType)
            .eq("subject_key", tl.subjectKey)
            .maybeSingle();
          if (savedRow?.id) {
            const { error: taskLinkErr } = await sb
              .from("pma_tasks")
              .update({
                client_id: tl.clientId,
                alert_id: savedRow.id,
                subject_key: tl.subjectKey,
                snoozed_until_ts: tl.snoozedUntil,
              })
              .eq("fingerprint_hash", tl.fingerprintHash)
              .eq("client_name", cl.clientName);
            if (taskLinkErr) {
              throw new Error(`syncAlertMemoryRowsToPulseAlerts pma_tasks link failed (${cl.clientName}): ${taskLinkErr.message}`);
            }
          }
        }
      }
    }

    const orphanSuperseded = safeSuperseded.filter((h) => !updatedHashes.has(h));
    const touchedClientIds = [...groups.keys()];
    if (orphanSuperseded.length > 0) {
      for (let i = 0; i < orphanSuperseded.length; i += 200) {
        const chunk = orphanSuperseded.slice(i, i + 200);
        let supQ = sb
          .from("pulse_alerts")
          .update({
            status: "auto_resolved",
            auto_resolved_reason: "Superseded fingerprint",
            last_rechecked_at: nowIso,
            ...(modeMap.cachedOptionsReady ? { cached_options_json: "" } : {}),
          })
          .in("legacy_fingerprint_hash", chunk)
          .in("status", ["active", "pending_automation"]);
        if (touchedClientIds.length > 0) {
          supQ = supQ.in("client_id", touchedClientIds);
        }
        const { error: supErr } = await supQ;
        if (supErr) throw new Error(supErr.message);
      }
    }

    return { skipped: false, mirrored: totalMirrored };
  } catch (err) {
    if (hasRelationalOnlyTouch) throw err;
    console.warn("[syncAlertMemoryRowsToPulseAlerts] warning:", err?.message || err);
    await import("./alertsParityWatchdogService.js")
      .then(({ notifyShadowAlertsRuntimeError }) =>
        notifyShadowAlertsRuntimeError({
          clientName: safeRows[0]?.client_name || "",
          source: "syncAlertMemoryRowsToPulseAlerts",
          errorMessage: err?.message || String(err),
        })
      )
      .catch(() => {});
    return { skipped: true, error: err?.message || String(err) };
  }
}

export async function mirrorDeleteAlertToPulseAlerts({
  sb: injectedSb = null,
  fingerprintHash = "",
  clientName = "",
} = {}) {
  try {
    const sb = injectedSb || getSupabaseAdmin();
    const cleanHash = String(fingerprintHash || "").trim();
    if (!sb || !cleanHash) return { skipped: true };
    const schema = await checkPulseAlertsSchemaStatus(sb);
    if (!schema.alertsTableReady) return { skipped: true, reason: "schema_not_ready" };

    if (UUID_RE.test(cleanHash)) {
      let q = sb.from("pulse_alerts").delete().eq("id", cleanHash);
      if (clientName) {
        const cl = await resolveClientRow_(sb, { clientName });
        if (cl?.id) q = q.eq("client_id", cl.id);
      }
      const { error } = await q;
      if (error) throw new Error(error.message);
      return { skipped: false };
    }

    let q = sb.from("pulse_alerts").delete().eq("legacy_fingerprint_hash", cleanHash);
    let resolvedClientId = null;
    if (clientName) {
      const cl = await resolveClientRow_(sb, { clientName });
      if (cl?.id) {
        resolvedClientId = cl.id;
        q = q.eq("client_id", cl.id);
      }
    }
    const { data: deletedRows, error } = await q.select("id");
    if (error) throw new Error(error.message);
    // Fallback for synthetic 16-char compat hashes when legacy_fingerprint_hash is empty (B06a-05)
    if ((!deletedRows || deletedRows.length === 0) && /^[0-9a-f]{16}$/i.test(cleanHash)) {
      const matched = await findPulseAlertIdsBySyntheticCompatHashes_(sb, [cleanHash], { clientId: resolvedClientId });
      const matchedIds = matched.map((r) => r.id).filter(Boolean);
      if (matchedIds.length > 0) {
        let synDelQ = sb.from("pulse_alerts").delete().in("id", matchedIds);
        if (resolvedClientId) synDelQ = synDelQ.eq("client_id", resolvedClientId);
        const { error: synDelErr } = await synDelQ;
        if (synDelErr) throw new Error(synDelErr.message);
      }
    }
    return { skipped: false };
  } catch (err) {
    console.warn("[mirrorDeleteAlertToPulseAlerts] warning:", err?.message || err);
    await import("./alertsParityWatchdogService.js")
      .then(({ notifyShadowAlertsRuntimeError }) =>
        notifyShadowAlertsRuntimeError({
          clientName,
          source: "mirrorDeleteAlertToPulseAlerts",
          errorMessage: err?.message || String(err),
        })
      )
      .catch(() => {});
    return { skipped: true, error: err?.message || String(err) };
  }
}

export async function mirrorArchiveClientsToPulseAlerts({
  sb: injectedSb = null,
  clientNames = [],
} = {}) {
  try {
    const sb = injectedSb || getSupabaseAdmin();
    const cleanNames = [...new Set((Array.isArray(clientNames) ? clientNames : [clientNames]).map((n) => String(n || "").trim()).filter(Boolean))];
    if (!sb || cleanNames.length === 0) return { skipped: true, archivedHashes: [] };
    const modeMap = await loadClientsAlertsExecModeMap(sb);
    if (!modeMap.alertsTableReady) return { skipped: true, reason: "schema_not_ready", archivedHashes: [] };

    const nowIso = new Date().toISOString();
    const archivedHashes = [];
    for (const name of cleanNames) {
      const cl = modeMap.byClientNameLower.get(name.toLowerCase());
      if (!cl?.id || cl.mode === "legacy") continue;
      const { data: rows } = await fetchAllPagedRows(() =>
        sb
          .from("pulse_alerts")
          .select("id, client_id, alert_type, subject_key, legacy_fingerprint_hash")
          .eq("client_id", cl.id)
          .in("status", ["active", "pending_automation"])
          .order("id", { ascending: true })
      );
      if (!rows?.length) continue;
      const ids = rows.map((r) => r.id).filter(Boolean);
      for (const r of rows) {
        archivedHashes.push(buildCompatFingerprintForPulseRow_(r));
      }
      for (let i = 0; i < ids.length; i += 200) {
        const { error } = await sb
          .from("pulse_alerts")
          .update({
            status: "auto_resolved",
            auto_resolved_reason: "Client archived or suspended",
            last_rechecked_at: nowIso,
            ...(modeMap.cachedOptionsReady ? { cached_options_json: "" } : {}),
          })
          .in("id", ids.slice(i, i + 200));
        if (error) throw new Error(error.message);
      }
    }
    return { skipped: false, archivedHashes };
  } catch (err) {
    console.warn("[mirrorArchiveClientsToPulseAlerts] warning:", err?.message || err);
    return { skipped: true, archivedHashes: [], error: err?.message || String(err) };
  }
}

/**
 * Maps a `public.pulse_alerts` row into the exact compatibility shape expected
 * by legacy `alert_memory` callers (`handleGetPrecomputed`, `handleGetAlerts`,
 * `handleGetIgnoredAlerts`, `handleGetTasks`, `handleAnalyzeAlert`, etc.).
 */
export function mapPulseAlertRowToCompatMemoryRow(pulseRow, { includeJson = true } = {}) {
  const fp = buildCompatFingerprintForPulseRow_(pulseRow);
  const legStatus = mapPulseStatusToCompatMemoryStatus_(pulseRow);
  const cachedOptionsJSON = includeJson ? extractCachedOptionsFromPulseRow_(pulseRow) : "";
  let dataSnapshot = "";

  if (includeJson) {
    const rawPayload = pulseRow?.payload && typeof pulseRow.payload === "object" ? { ...pulseRow.payload } : {};
    delete rawPayload._cachedOptionsJson;
    const snap = {
      ...rawPayload,
      alertId: pulseRow.id,
      subjectKey: pulseRow.subject_key,
      conditionHash: pulseRow.condition_hash || "",
      beyondLegacyGridCap: Boolean(pulseRow.beyond_legacy_grid_cap),
      ...(pulseRow.review_after_date ? { reviewAfterDate: pulseRow.review_after_date } : {}),
      ...(pulseRow.previous_ignore_reason ? { previousIgnoreReason: pulseRow.previous_ignore_reason } : {}),
      ...(pulseRow.previous_ack_info ? { previousAckInfo: pulseRow.previous_ack_info } : {}),
      ...(pulseRow.snoozed_until ? { snoozedUntil: pulseRow.snoozed_until } : {}),
      ...(pulseRow.task_note ? { taskNote: pulseRow.task_note } : {}),
      ...(Array.isArray(pulseRow.further_notes) && pulseRow.further_notes.length > 0
        ? { furtherNotes: pulseRow.further_notes }
        : {}),
      ...(pulseRow.auto_resolved_reason ? { autoResolvedReason: pulseRow.auto_resolved_reason } : {}),
      ...(pulseRow.was_accepted ? { wasAccepted: true } : {}),
      ...(pulseRow.permanently_ignored_in_inbox ? { permanentlyIgnoredInInbox: true } : {}),
      ...(pulseRow.actioned_at && pulseRow.status === "accepted" ? { actionedAt: pulseRow.actioned_at } : {}),
      ...(pulseRow.actioned_at && pulseRow.status === "ignored" ? { ignoredAt: pulseRow.actioned_at } : {}),
      ...(pulseRow.actioned_at && pulseRow.status === "snoozed_resolved" ? { resolvedAt: pulseRow.actioned_at } : {}),
      ...(pulseRow.actioned_by_email
        ? (pulseRow.status === "ignored"
            ? { ignoredByEmail: pulseRow.actioned_by_email }
            : { actionedByEmail: pulseRow.actioned_by_email })
        : {}),
      ...(pulseRow.actioned_by_name
        ? (pulseRow.status === "ignored"
            ? { ignoredByName: pulseRow.actioned_by_name }
            : { actionedByName: pulseRow.actioned_by_name })
        : {}),
      ...(pulseRow.action_kind ? { actionKind: pulseRow.action_kind } : {}),
      ...(pulseRow.action_taken ? { actionTaken: pulseRow.action_taken } : {}),
    };
    dataSnapshot = JSON.stringify(snap);
  }

  return {
    id: pulseRow.id,
    alertId: pulseRow.id,
    subjectKey: pulseRow.subject_key,
    conditionHash: pulseRow.condition_hash || "",
    beyondLegacyGridCap: Boolean(pulseRow.beyond_legacy_grid_cap),
    rowIndex: null,
    fingerprintHash: fp,
    alertType: pulseRow.alert_type || "",
    clientName: pulseRow.client_name || "",
    alertSummary: pulseRow.alert_summary || "",
    cachedOptionsJSON,
    status: legStatus,
    ignoreReason: pulseRow.ignore_reason || "",
    firstSeen: pulseRow.first_seen_at || "",
    lastSeen: pulseRow.last_seen_at || "",
    lastRechecked: pulseRow.last_rechecked_at || "",
    dataSnapshot,
    category: pulseRow.category || "discrepancy",
  };
}

export async function queryPulseAlertsAsCompatMemoryRows(
  sb,
  {
    clientIds = [],
    hashes = [],
    alertTypes = [],
    statuses = [],
    category = "",
    includeJson = true,
  } = {}
) {
  if (!sb) return [];
  const schema = await checkPulseAlertsSchemaStatus(sb);
  if (!schema.alertsTableReady) return [];

  const cleanClientIds = [...new Set((Array.isArray(clientIds) ? clientIds : []).filter(Boolean))];
  if (cleanClientIds.length === 0) return [];

  const cleanTypes = [...new Set((Array.isArray(alertTypes) ? alertTypes : []).filter(Boolean))];
  const cleanLegacyStatuses = [...new Set((Array.isArray(statuses) ? statuses : []).filter(Boolean))];
  const cleanHashes = [...new Set((Array.isArray(hashes) ? hashes : []).filter(Boolean))];
  const dbStatuses = cleanLegacyStatuses.length > 0
    ? [...new Set(cleanLegacyStatuses.map((s) => mapLegacyStatusToPulseAlertStatus(s)))]
    : [];

  const selectCols = includeJson
    ? buildPulseAlertSelectCols_(Boolean(schema.cachedOptionsReady))
    : "id, client_id, client_name, category, alert_type, subject_key, condition_hash, legacy_fingerprint_hash, status, alert_summary, ignore_reason, beyond_legacy_grid_cap, first_seen_at, last_seen_at, last_rechecked_at";

  const queries = [];
  const hasSecondary = Boolean(cleanTypes.length > 0 || dbStatuses.length > 0 || category || cleanHashes.length === 0);

  if (cleanHashes.length > 0) {
    const uuidHashes = cleanHashes.filter((h) => UUID_RE.test(h));
    const fpHashes = cleanHashes.filter((h) => !UUID_RE.test(h));
    for (let i = 0; i < fpHashes.length; i += 200) {
      const chunk = fpHashes.slice(i, i + 200);
      queries.push(
        fetchAllPagedRows(() =>
          sb
            .from("pulse_alerts")
            .select(selectCols)
            .in("client_id", cleanClientIds)
            .in("legacy_fingerprint_hash", chunk)
            .order("id", { ascending: true })
        )
      );
    }
    for (let i = 0; i < uuidHashes.length; i += 200) {
      const chunk = uuidHashes.slice(i, i + 200);
      queries.push(
        fetchAllPagedRows(() =>
          sb
            .from("pulse_alerts")
            .select(selectCols)
            .in("client_id", cleanClientIds)
            .in("id", chunk)
            .order("id", { ascending: true })
        )
      );
    }
    // Check if any hash could match a synthetic fingerprint on a row with empty legacy_fingerprint_hash
    if (fpHashes.length > 0) {
      queries.push(
        fetchAllPagedRows(() =>
          sb
            .from("pulse_alerts")
            .select(selectCols)
            .in("client_id", cleanClientIds)
            .eq("legacy_fingerprint_hash", "")
            .order("id", { ascending: true })
        )
      );
    }
  }

  if (hasSecondary) {
    queries.push(
      fetchAllPagedRows(() => {
        let q = sb.from("pulse_alerts").select(selectCols).in("client_id", cleanClientIds);
        if (cleanTypes.length === 1) q = q.eq("alert_type", cleanTypes[0]);
        else if (cleanTypes.length > 1) q = q.in("alert_type", cleanTypes);
        if (dbStatuses.length === 1) q = q.eq("status", dbStatuses[0]);
        else if (dbStatuses.length > 1) q = q.in("status", dbStatuses);
        if (category) q = q.eq("category", category);
        return q.order("id", { ascending: true });
      })
    );
  }

  const hashSet = new Set(cleanHashes);
  const statusSet = new Set(cleanLegacyStatuses);
  const typeSet = new Set(cleanTypes);
  const resultSets = await Promise.all(queries);
  const seenIds = new Set();
  const out = [];

  for (const res of resultSets) {
    for (const r of res?.data || []) {
      if (!r?.id || seenIds.has(r.id)) continue;
      seenIds.add(r.id);
      const compat = mapPulseAlertRowToCompatMemoryRow(r, { includeJson });
      const matchesHash = hashSet.size > 0 && (hashSet.has(compat.fingerprintHash) || hashSet.has(compat.id));
      const matchesSecondary =
        hasSecondary &&
        (typeSet.size === 0 || typeSet.has(compat.alertType)) &&
        (statusSet.size === 0 || statusSet.has(compat.status)) &&
        (!category || compat.category === category);
      if (cleanHashes.length > 0 && !matchesHash && !(cleanTypes.length > 0 || dbStatuses.length > 0 || category ? matchesSecondary : false)) {
        continue;
      }
      if (statusSet.size > 0 && !matchesHash && !statusSet.has(compat.status)) {
        continue;
      }
      out.push(compat);
    }
  }
  return out;
}

export async function readHandledPulseAlertHashes(sb, { clientIds = [] } = {}) {
  const out = {};
  if (!sb) return out;
  const cleanClientIds = [...new Set((Array.isArray(clientIds) ? clientIds : []).filter(Boolean))];
  if (cleanClientIds.length === 0) return out;
  const schema = await checkPulseAlertsSchemaStatus(sb);
  if (!schema.alertsTableReady) return out;

  const { data: rows } = await fetchAllPagedRows(() =>
    sb
      .from("pulse_alerts")
      .select("id, client_id, alert_type, subject_key, legacy_fingerprint_hash, status, ignore_reason")
      .in("client_id", cleanClientIds)
      .not("status", "in", '("active","pending_automation")')
      .order("id", { ascending: true })
  );
  for (const r of rows || []) {
    const fp = buildCompatFingerprintForPulseRow_(r);
    if (fp) {
      out[fp] = mapPulseStatusToCompatMemoryStatus_(r);
    }
  }
  return out;
}

/**
 * Daily retention compaction for `public.pulse_alerts`.
 * Never prunes `snoozed`, `pending_automation`, `ignored`, `accepted`,
 * historical `ignore_reason` rows, or active rows still tracked in `alert_memory`
 * for `shadow` clients.
 */
export async function compactPulseAlerts({
  supabase: injectedSb = null,
  dryRun = false,
  force = false,
} = {}) {
  const sb = injectedSb || getSupabaseAdmin();
  if (!sb) {
    return { skipped: true, originalRows: 0, keptRows: 0, prunedRows: 0, optionsClearedCount: 0 };
  }
  const schema = await checkPulseAlertsSchemaStatus(sb);
  if (!schema.alertsTableReady) {
    return { skipped: true, originalRows: 0, keptRows: 0, prunedRows: 0, optionsClearedCount: 0 };
  }

  const [modeMap, allRes] = await Promise.all([
    loadClientsAlertsExecModeMap(sb),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_alerts")
        .select(
          `id, client_id, client_name, status, legacy_fingerprint_hash, ignore_reason, was_accepted, payload, first_seen_at, last_seen_at, last_rechecked_at${schema.cachedOptionsReady ? ", cached_options_json" : ""}`
        )
        .order("id", { ascending: true })
    ),
  ]);

  const rows = allRes?.data || [];
  if (rows.length === 0) {
    return { skipped: false, originalRows: 0, keptRows: 0, prunedRows: 0, optionsClearedCount: 0 };
  }

  const shadowClientNames = [];
  for (const entry of modeMap.byClientId.values()) {
    if (entry.mode === "shadow" || entry.mode === "relational_read") shadowClientNames.push(entry.clientName);
  }
  const activeLegacyShadowHashes = new Set();
  if (shadowClientNames.length > 0) {
    for (let i = 0; i < shadowClientNames.length; i += 100) {
      const chunk = shadowClientNames.slice(i, i + 100);
      const { data: memRows } = await fetchAllPagedRows(() =>
        sb
          .from("alert_memory")
          .select("fingerprint_hash")
          .in("client_name", chunk)
          .in("status", ["cached", "pending_automation"])
          .order("id", { ascending: true })
      );
      for (const mr of memRows || []) {
        if (mr?.fingerprint_hash) activeLegacyShadowHashes.add(mr.fingerprint_hash);
      }
    }
  }

  const nowMs = Date.now();
  const DAY_MS = 86_400_000;
  const toDeleteIds = [];
  const toClearOpts = [];

  for (const r of rows) {
    const status = String(r.status || "active");
    const tsMs = Date.parse(String(r.last_rechecked_at || r.last_seen_at || r.first_seen_at || ""));
    const ageDays = Number.isFinite(tsMs) ? (nowMs - tsMs) / DAY_MS : NaN;
    const clEntry = modeMap.byClientId.get(r.client_id);
    const isShadowClient = clEntry?.mode === "shadow" || clEntry?.mode === "relational_read";

    let keep = false;
    if (
      status === "snoozed" ||
      status === "pending_automation" ||
      status === "ignored" ||
      status === "accepted"
    ) {
      keep = true;
    } else if (status === "active") {
      keep =
        !Number.isFinite(ageDays) ||
        ageDays <= 90 ||
        Boolean(isShadowClient && r.legacy_fingerprint_hash && activeLegacyShadowHashes.has(r.legacy_fingerprint_hash));
    } else if (status === "snoozed_resolved") {
      keep = Boolean(String(r.ignore_reason || "").trim()) || !Number.isFinite(ageDays) || ageDays <= 60;
    } else if (status === "auto_resolved") {
      if (String(r.ignore_reason || "").trim()) {
        keep = true;
      } else if (r.was_accepted) {
        keep = !Number.isFinite(ageDays) || ageDays <= 90;
      } else {
        keep = !Number.isFinite(ageDays) || ageDays <= 30;
      }
    } else {
      keep = !Number.isFinite(ageDays) || ageDays <= 30;
    }

    if (!keep) {
      toDeleteIds.push(r.id);
      continue;
    }

    const canKeepOpts = status === "active" || status === "pending_automation" || status === "snoozed";
    if (!canKeepOpts && extractCachedOptionsFromPulseRow_(r)) {
      toClearOpts.push(r);
    }
  }

  const prunedRows = toDeleteIds.length;
  const optionsClearedCount = toClearOpts.length;
  const keptRows = rows.length - prunedRows;

  if (!dryRun && (prunedRows > 0 || optionsClearedCount > 0 || force)) {
    for (let i = 0; i < toDeleteIds.length; i += 200) {
      const { error } = await sb.from("pulse_alerts").delete().in("id", toDeleteIds.slice(i, i + 200));
      if (error) throw new Error(`compactPulseAlerts delete failed: ${error.message}`);
    }
    const plainClearIds = [];
    const payloadClearUpdates = [];
    for (const r of toClearOpts) {
      const hasPayloadKey =
        r.payload &&
        typeof r.payload === "object" &&
        Object.prototype.hasOwnProperty.call(r.payload, "_cachedOptionsJson");
      if (hasPayloadKey) {
        const patch = {};
        if (schema.cachedOptionsReady) patch.cached_options_json = "";
        const cleanPayload = { ...r.payload };
        delete cleanPayload._cachedOptionsJson;
        patch.payload = cleanPayload;
        payloadClearUpdates.push({ id: r.id, patch });
      } else if (schema.cachedOptionsReady) {
        plainClearIds.push(r.id);
      }
    }
    for (let i = 0; i < plainClearIds.length; i += 200) {
      const { error } = await sb
        .from("pulse_alerts")
        .update({ cached_options_json: "" })
        .in("id", plainClearIds.slice(i, i + 200));
      if (error) throw new Error(`compactPulseAlerts clear-options batch failed: ${error.message}`);
    }
    for (let i = 0; i < payloadClearUpdates.length; i += 25) {
      await Promise.all(
        payloadClearUpdates.slice(i, i + 25).map(async (u) => {
          const { error } = await sb.from("pulse_alerts").update(u.patch).eq("id", u.id);
          if (error) throw new Error(`compactPulseAlerts clear-options failed: ${error.message}`);
        })
      );
    }
  }

  return {
    skipped: false,
    originalRows: rows.length,
    keptRows,
    prunedRows,
    optionsClearedCount,
  };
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

  invalidateClientsAlertsExecModeCache();
  await import("./masterEngineCore.js")
    .then(({ invalidateSheetContextCache }) => invalidateSheetContextCache())
    .catch(() => {});

  return {
    success: true,
    clientName: cl.client_name,
    alertsExecMode: targetMode,
  };
}

/**
 * Immediately upserts a proactive alert into `public.pulse_alerts` so events
 * raised during automator runs (e.g. `closed_month_date_change`) appear right
 * away without waiting for the next scheduled proactive sweep.
 */
async function syncImmediateHandledHashes_(statusByHash) {
  const keys = statusByHash && typeof statusByHash === "object" ? Object.keys(statusByHash).filter(Boolean) : [];
  if (keys.length === 0) return;
  try {
    const [{ updateHandledAlertHashesBatch }, { getCanonicalAcSheetId }] = await Promise.all([import("./alertMemory.js"), import("./userPermissions.js")]);
    const acId = getCanonicalAcSheetId();
    if (acId) await updateHandledAlertHashesBatch(acId, statusByHash);
  } catch { /* non-fatal cache sync */ }
}
export async function upsertImmediateProactivePulseAlert({
  sb: injectedSb = null,
  clientId = null,
  clientName = "",
  alert = null,
} = {}) {
  try {
    const sb = injectedSb || getSupabaseAdmin();
    if (!sb || !alert?.alertType) return { skipped: true };
    const schema = await checkPulseAlertsSchemaStatus(sb);
    if (!schema.alertsTableReady) return { skipped: true, reason: "schema_not_ready" };

    const cl = await resolveClientRow_(sb, { clientId, clientName });
    if (!cl?.id) return { skipped: true, reason: "client_not_found" };

    const lookups = await loadTargetedAlertEntityLookups_(sb, cl.id, [alert]);
    const derived = deriveAlertSubjectAndCondition(alert, {
      clientId: cl.id,
      clientName: cl.client_name,
      entityLookups: lookups,
    });

    const { data: existing, error: exErr } = await sb
      .from("pulse_alerts")
      .select(buildPulseAlertSelectCols_(Boolean(schema.cachedOptionsReady)))
      .eq("client_id", cl.id)
      .eq("alert_type", derived.alertType)
      .eq("subject_key", derived.subjectKey)
      .maybeSingle();
    if (exErr) throw new Error(exErr.message);
    if (existing) seedLiveIdsFromExistingAlert_(lookups, existing);

    const nowIso = new Date().toISOString();
    const sameCondition = Boolean(
      existing?.status === "snoozed"
        ? (existing?.handled_condition_hash || existing?.condition_hash) === derived.conditionHash
        : existing?.handled_condition_hash && existing.handled_condition_hash === derived.conditionHash
    );
    let preserveExistingState = false;
    let nextStatus = "active";
    if (existing?.status === "snoozed" && sameCondition) {
      const snoozeMs = existing.snoozed_until ? Date.parse(existing.snoozed_until) : NaN;
      if (!existing.snoozed_until || (Number.isFinite(snoozeMs) && snoozeMs > Date.now())) {
        nextStatus = "snoozed";
        preserveExistingState = true;
      }
    } else if ((existing?.status === "ignored" || existing?.status === "accepted") && sameCondition) {
      const figEval = evaluateProactiveAcceptedSituationChange_(alert, existing?.payload || {});
      const revYmd = String(existing?.review_after_date || existing?.payload?.reviewAfterDate || "").trim().slice(0, 10);
      const revExpired =
        existing.status === "ignored" &&
        /^\d{4}-\d{2}-\d{2}$/.test(revYmd) &&
        revYmd <= nowIso.slice(0, 10);
      if (!figEval.situationChanged && !revExpired) {
        nextStatus = existing.status;
        preserveExistingState = true;
      }
    }

    const rawPayload = buildRowFromDerived_(derived, {
      status: nextStatus,
      alert_summary: String(alert.heading || alert.title || existing?.alert_summary || ""),
      payload: safeJsonParse_(alert, {}),
      first_seen_at: existing?.first_seen_at || nowIso,
      last_seen_at: nowIso,
      last_rechecked_at: nowIso,
      handled_condition_hash: preserveExistingState ? String(existing?.handled_condition_hash || "") : "",
      ignore_reason: preserveExistingState ? (existing?.ignore_reason || "") : "",
      review_after_date: preserveExistingState ? (existing?.review_after_date || "") : "",
      actioned_at: preserveExistingState ? (existing?.actioned_at || null) : null,
      actioned_by_email: preserveExistingState ? (existing?.actioned_by_email || "") : "",
      actioned_by_name: preserveExistingState ? (existing?.actioned_by_name || "") : "",
      action_kind: preserveExistingState ? (existing?.action_kind || "") : "",
      action_taken: preserveExistingState ? (existing?.action_taken || "") : "",
      snoozed_until: preserveExistingState ? (existing?.snoozed_until || null) : null,
      history: appendHistoryEntry_(existing?.history, {
        at: nowIso,
        event: preserveExistingState
          ? "refreshed_by_automation"
          : existing
            ? "reopened_by_automation"
            : "created_by_automation",
        by: "automation",
      }),
    });
    const cleanPayload = sanitizeAlertRowFks_(rawPayload, lookups);

    const { error: upsErr } = await sb
      .from("pulse_alerts")
      .upsert([cleanPayload], { onConflict: "client_id,alert_type,subject_key" });
    if (upsErr) throw new Error(upsErr.message);

    // Mirror to legacy alert_memory when tenant still reads from legacy/shadow
    if (getClientAlertsExecMode(cl) !== "relational_only" && derived.legacyFingerprintHash) {
      const legacyStatusMap = {
        active: "cached",
        snoozed: "task",
        ignored: "ignored",
        accepted: "accepted",
        pending_automation: "pending_automation",
      };
      const mappedLegacyStatus = legacyStatusMap[nextStatus] || "cached";
      const { data: existingAm, error: amSelErr } = await sb
        .from("alert_memory")
        .select("first_seen, ignore_reason, cached_options_json")
        .eq("fingerprint_hash", derived.legacyFingerprintHash)
        .maybeSingle();
      if (amSelErr) {
        console.warn("[relationalAlertsService] alert_memory mirror select warning:", amSelErr.message);
      } else {
        const { error: amUpsErr } = await sb
          .from("alert_memory")
          .upsert(
            [
              {
                fingerprint_hash: derived.legacyFingerprintHash,
                alert_type: derived.alertType,
                client_name: cl.client_name,
                alert_summary: cleanPayload.alert_summary,
                cached_options_json: existingAm?.cached_options_json || "",
                status: mappedLegacyStatus,
                ignore_reason: preserveExistingState ? (cleanPayload.ignore_reason || existingAm?.ignore_reason || "") : "",
                first_seen: existingAm?.first_seen || nowIso,
                last_seen: nowIso,
                last_rechecked: nowIso,
                data_snapshot: JSON.stringify(cleanPayload.payload || alert),
                category: derived.category,
              },
            ],
            { onConflict: "fingerprint_hash" }
          );
        if (amUpsErr) {
          console.warn("[relationalAlertsService] alert_memory mirror upsert warning:", amUpsErr.message);
        }
      }
    }
    await syncImmediateHandledHashes_({ [derived.legacyFingerprintHash]: { active: "cached", snoozed: "task", ignored: "ignored", accepted: "accepted", pending_automation: "pending_automation" }[nextStatus] || "cached" });

    return { skipped: false, upserted: true, status: nextStatus, subjectKey: derived.subjectKey };
  } catch (err) {
    console.warn("[relationalAlertsService] upsertImmediateProactivePulseAlert warning:", err?.message || err);
    return { skipped: true, error: err?.message || String(err) };
  }
}

/**
 * Resolves any active or snoozed `pulse_alerts` row for `(clientId, alertType, jobId)`
 * after a user actions the alert or explicitly saves a new recognition choice.
 */
export async function autoResolveProactivePulseAlertsForJob({
  sb: injectedSb = null,
  clientId = null,
  alertType = "closed_month_date_change",
  jobId = "",
  actionTaken = "Resolved",
  sessionUser = null,
} = {}) {
  try {
    const sb = injectedSb || getSupabaseAdmin();
    if (!sb || !clientId || !jobId) return { skipped: true };
    const schema = await checkPulseAlertsSchemaStatus(sb);
    if (!schema.alertsTableReady) return { skipped: true, reason: "schema_not_ready" };

    const { data: rows, error: selErr } = await sb
      .from("pulse_alerts")
      .select("id, subject_key, condition_hash, legacy_fingerprint_hash, status, history")
      .eq("client_id", clientId)
      .eq("alert_type", alertType)
      .in("status", ["active", "snoozed"])
      .eq("job_id", jobId)
      .limit(50);
    if (selErr) throw new Error(selErr.message);

    let targets = Array.isArray(rows) ? rows : [];
    if (targets.length === 0) {
      const { data: byKey, error: keyErr } = await sb
        .from("pulse_alerts")
        .select("id, subject_key, condition_hash, legacy_fingerprint_hash, status, history")
        .eq("client_id", clientId)
        .eq("alert_type", alertType)
        .in("status", ["active", "snoozed"])
        .eq("subject_key", `job:${jobId}`)
        .limit(50);
      if (keyErr) throw new Error(keyErr.message);
      targets = Array.isArray(byKey) ? byKey : [];
    }
    if (targets.length === 0) return { skipped: false, resolved: 0 };

    const nowIso = new Date().toISOString();
    const actorEmail = String(sessionUser?.email || "");
    const actorName = String(sessionUser?.name || "");
    let resolved = 0;
    const hashPatch = {};

    for (const row of targets) {
      const { error: updErr } = await sb
        .from("pulse_alerts")
        .update({
          status: "accepted",
          handled_condition_hash: String(row.condition_hash || ""),
          actioned_at: nowIso,
          actioned_by_email: actorEmail,
          actioned_by_name: actorName,
          action_kind: "actioned",
          action_taken: String(actionTaken || "Resolved"),
          last_rechecked_at: nowIso,
          history: appendHistoryEntry_(row.history, {
            at: nowIso,
            event: "accepted",
            by: actorEmail || "system",
            actionTaken: String(actionTaken || "Resolved"),
          }),
        })
        .eq("id", row.id)
        .eq("client_id", clientId);
      if (updErr) throw new Error(updErr.message);
      if (row.legacy_fingerprint_hash) hashPatch[row.legacy_fingerprint_hash] = "accepted";
      resolved++;
    }
    await syncImmediateHandledHashes_(hashPatch);

    return { skipped: false, resolved };
  } catch (err) {
    console.warn("[relationalAlertsService] autoResolveProactivePulseAlertsForJob warning:", err?.message || err);
    return { skipped: true, error: err?.message || String(err) };
  }
}

/**
 * Preloads per-client entity lookup maps for rename-proof proactive alert
 * matching inside `triageFlagSweepRunnerService.js`.
 */
export async function loadProactiveSweepSubjectMatcher({
  sb = null,
  clientChunk = [],
  resolveClientContext = null,
} = {}) {
  const lookupsByClientLower = new Map();
  if (sb && Array.isArray(clientChunk)) {
    for (const cl of clientChunk) {
      if (!cl?.clientName || cl.setupMode) continue;
      const cKey = String(cl.clientName).trim().toLowerCase();
      if (!cKey || lookupsByClientLower.has(cKey)) continue;
      let clientId = cl._sbCtx?.clientId || null;
      if (!clientId && typeof resolveClientContext === "function") {
        const ctx = await resolveClientContext(cl).catch(() => null);
        clientId = ctx?.clientId || null;
      }
      if (!clientId) continue;
      const lookups = await loadClientAlertEntityLookups(sb, clientId).catch(() => null);
      lookupsByClientLower.set(cKey, { clientId, lookups });
    }
  }
  return createProactiveSweepSubjectMatcher(lookupsByClientLower);
}
