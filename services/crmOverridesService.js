/**
 * ============================================================================
 * PULSE CRM OVERRIDES SERVICE
 * ============================================================================
 * Server-only service managing self-healing manual CRM overrides stored in
 * `public.pulse_crm_overrides`, keyed by `(client_id, project_code_norm)`.
 *
 * Keeps `project_code` intact on `pulse_jobs` so CRM match identity is never
 * broken while allowing Authorized Admins and Client Managers in PMA to:
 *   - Force scalar field edits (Revenue, % likelihood, dates, etc.)
 *   - Force Pipeline <-> Confirmed stage transitions
 *   - Enforce a 14-day grace period before raising `crm_override_stale` alerts
 *   - Auto-retire overrides when CRM catches up or changes to a new value
 *     (raising `crm_override_superseded` when CRM changes to a different value)
 *   - Protect forced Confirmed jobs from deletion if CRM marks Lost/removed
 *     (raising `crm_override_conflict`)
 * ============================================================================
 */

import crypto from "crypto";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { valuesAreDifferent_ } from "./nativeCrmAutomatorService.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import {
  CRM_OVERRIDE_FIELD_LABELS,
  CRM_OVERRIDE_GRACE_DAYS,
  normalizeOverrideProjectCode,
} from "../utils/crmSyncPermissions.js";
import { toSheetDateFormat, isNoEndDateSentinel, NO_END_DATE_SHEET_VALUE } from "../utils/helpers.js";
import { lookupEarliestCrmDiscrepancyFirstSeen } from "./crmOverrideStaleEnrichmentHelper.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/crmOverridesService.js must never run in browser code.");
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_NOTE_LEN = 300;
const MAX_SUPERSEDED_EVENTS = 20;
const MS_PER_DAY = 86400000;
const EPOCH_1899_MS = new Date(1899, 11, 30).getTime();

export const CRM_OVERRIDE_SELECT_COLS =
  "id, client_id, client_name, project_code, project_code_norm, job_id, end_client_name, job_name, crm_tool, field_overrides, stage_override, conflict_state, superseded_events, created_at, updated_at";

function isMissingOverridesTableErr_(err) {
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err || "");
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    /pulse_crm_overrides.*does not exist|could not find.*pulse_crm_overrides/i.test(msg)
  );
}

function sanitizeNoteText_(raw) {
  if (raw === null || raw === undefined) return "";
  return sanitizeFormulaInput(String(raw).replace(/[\r\n]+/g, " ").trim()).slice(0, MAX_NOTE_LEN);
}

function safeObj_(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    out[k] = val;
  }
  return out;
}

function safeArr_(v) {
  return Array.isArray(v) ? v : [];
}

function addDaysIso_(nowDate, days) {
  const baseMs = nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate.getTime() : Date.now();
  return new Date(baseMs + Math.max(1, Number(days) || CRM_OVERRIDE_GRACE_DAYS) * MS_PER_DAY).toISOString();
}

function formatIsoValForComparison_(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return toSheetDateFormat(val) || val.toISOString().slice(0, 10);
  }
  return String(val).trim();
}

export function normalizeCrmOverrideScalarValue(fieldKey, val) {
  if (val === null || val === undefined) return "";
  if (fieldKey === "startDate" || fieldKey === "endDate" || fieldKey === "dateConf") {
    if (isNoEndDateSentinel(val)) return NO_END_DATE_SHEET_VALUE;
    if (typeof val === "number" && Number.isFinite(val) && val > 20000 && val < 90000) {
      const dt = new Date(EPOCH_1899_MS + Math.round(val) * MS_PER_DAY);
      return toSheetDateFormat(dt) || String(val);
    }
    const formatted = toSheetDateFormat(val);
    return formatted || String(val).trim();
  }
  if (fieldKey === "revenue" || fieldKey === "directCosts" || fieldKey === "externalCosts" || fieldKey === "contractorCosts" || fieldKey === "directContractorCosts" || fieldKey === "directPassthroughCosts") {
    if (typeof val === "number" && Number.isFinite(val)) return val;
    const cleaned = String(val).replace(/[£$€,\s]/g, "").trim();
    if (!cleaned) return "";
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : String(val).trim();
  }
  if (fieldKey === "likelihood") {
    if (typeof val === "number" && Number.isFinite(val)) {
      return val > 1 && val <= 100 ? val / 100 : val;
    }
    const raw = String(val).trim();
    if (!raw) return "";
    const hasPct = raw.includes("%");
    const num = Number(raw.replace(/[%\s,]/g, ""));
    if (!Number.isFinite(num)) return raw;
    return hasPct || (num > 1 && num <= 100) ? num / 100 : num;
  }
  return String(val).trim();
}

export function overrideValuesEqual_(fieldKey, val1, val2) {
  const n1 = normalizeCrmOverrideScalarValue(fieldKey, val1);
  const n2 = normalizeCrmOverrideScalarValue(fieldKey, val2);
  if (fieldKey === "likelihood") {
    const num1 = typeof n1 === "number" ? n1 : Number(n1);
    const num2 = typeof n2 === "number" ? n2 : Number(n2);
    if (Number.isFinite(num1) && Number.isFinite(num2)) {
      return Math.abs(num1 - num2) < 0.005;
    }
  }
  return !valuesAreDifferent_(formatIsoValForComparison_(n1), formatIsoValForComparison_(n2));
}

export function wasStageDealFoundAtOverride_(stageOverride) {
  if (!stageOverride || typeof stageOverride !== "object") return false;
  if (typeof stageOverride.crmFoundAtOverride === "boolean") {
    return stageOverride.crmFoundAtOverride;
  }
  const hasBaselineStatus = String(stageOverride.crmBaselineStatus ?? "").trim() !== "";
  const lik = stageOverride.crmBaselineLikelihood;
  const hasBaselineLikelihood = lik !== "" && lik !== null && lik !== undefined;
  return hasBaselineStatus || hasBaselineLikelihood;
}

export function isRowEmptyOfState_(row) {
  if (!row) return true;
  const fields = safeObj_(row.field_overrides);
  const hasFields = Object.keys(fields).length > 0;
  const hasStage = Boolean(row.stage_override && typeof row.stage_override === "object" && row.stage_override.forcedStage);
  const hasConflict = Boolean(row.conflict_state && typeof row.conflict_state === "object" && row.conflict_state.kind);
  const hasSuperseded = Array.isArray(row.superseded_events) && row.superseded_events.length > 0;
  return !hasFields && !hasStage && !hasConflict && !hasSuperseded;
}

export async function loadClientCrmOverrides(clientId, { supabase = null } = {}) {
  const map = new Map();
  if (!clientId) return map;
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return map;

  const PAGE_SIZE = 1000;
  for (let from = 0; ; from += PAGE_SIZE) {
    try {
      const { data, error } = await sb
        .from("pulse_crm_overrides")
        .select(CRM_OVERRIDE_SELECT_COLS)
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error) {
        if (isMissingOverridesTableErr_(error)) return map;
        console.warn("[crmOverridesService] Failed loading overrides:", error.message);
        return map;
      }
      const rows = Array.isArray(data) ? data : [];
      for (const r of rows) {
        const key = normalizeOverrideProjectCode(r.project_code_norm || r.project_code);
        if (!key || PROTOTYPE_KEYS.has(key)) continue;
        map.set(key, {
          ...r,
          field_overrides: safeObj_(r.field_overrides),
          stage_override: r.stage_override && typeof r.stage_override === "object" ? r.stage_override : null,
          conflict_state: r.conflict_state && typeof r.conflict_state === "object" ? r.conflict_state : null,
          superseded_events: safeArr_(r.superseded_events),
        });
      }
      if (rows.length < PAGE_SIZE) break;
    } catch (err) {
      if (isMissingOverridesTableErr_(err)) return map;
      console.warn("[crmOverridesService] Exception loading overrides:", err?.message || err);
      return map;
    }
  }
  return map;
}

export function serializeCrmOverridesForClient(overridesMap, { isPortal = false, nowMs = Date.now() } = {}) {
  const out = {};
  if (!(overridesMap instanceof Map) || overridesMap.size === 0) return out;

  for (const [codeKey, row] of overridesMap.entries()) {
    if (!codeKey || PROTOTYPE_KEYS.has(codeKey) || !row) continue;
    const rawFields = safeObj_(row.field_overrides);
    const stageOv = row.stage_override && typeof row.stage_override === "object" ? row.stage_override : null;
    const conflictState = row.conflict_state && typeof row.conflict_state === "object" ? row.conflict_state : null;
    const supersededEvents = safeArr_(row.superseded_events);

    if (isPortal) {
      const activeFields = Object.keys(rawFields).filter((k) => !PROTOTYPE_KEYS.has(k));
      const hasStage = Boolean(stageOv?.forcedStage);
      if (activeFields.length === 0 && !hasStage) continue;
      out[codeKey] = {
        projectCode: row.project_code || codeKey,
        activeFields,
        stageOverride: stageOv?.forcedStage || null,
        updatedAt: row.updated_at || null,
      };
      continue;
    }

    const fieldOverrides = {};
    for (const [fKey, ov] of Object.entries(rawFields)) {
      if (!ov || typeof ov !== "object" || PROTOTYPE_KEYS.has(fKey)) continue;
      const graceMs = Date.parse(ov.graceEndsAt || "");
      const msLeft = Number.isFinite(graceMs) ? graceMs - nowMs : null;
      fieldOverrides[fKey] = {
        ...ov,
        fieldLabel: CRM_OVERRIDE_FIELD_LABELS[fKey] || fKey,
        daysRemaining: msLeft !== null ? Math.max(0, Math.ceil(msLeft / MS_PER_DAY)) : CRM_OVERRIDE_GRACE_DAYS,
        isStale: msLeft !== null ? msLeft <= 0 : false,
      };
    }

    let formattedStage = null;
    if (stageOv?.forcedStage) {
      const graceMs = Date.parse(stageOv.graceEndsAt || "");
      const msLeft = Number.isFinite(graceMs) ? graceMs - nowMs : null;
      formattedStage = {
        ...stageOv,
        daysRemaining: msLeft !== null ? Math.max(0, Math.ceil(msLeft / MS_PER_DAY)) : CRM_OVERRIDE_GRACE_DAYS,
        isStale: msLeft !== null ? msLeft <= 0 : false,
      };
    }

    if (
      Object.keys(fieldOverrides).length === 0 &&
      !formattedStage &&
      !conflictState &&
      supersededEvents.length === 0
    ) {
      continue;
    }

    const hasActiveOverride = Boolean(
      Object.keys(fieldOverrides).length > 0 || formattedStage?.forcedStage || conflictState?.kind
    );
    const stale = Boolean(
      formattedStage?.isStale || Object.values(fieldOverrides).some((ov) => ov?.isStale)
    );
    const note = formattedStage?.note || Object.values(fieldOverrides).find((ov) => ov?.note)?.note || "";
    const isMissingNeverMatched =
      conflictState?.kind === "crm_not_found" ||
      (conflictState?.kind === "crm_removed" &&
        (conflictState?.wasPresentAtOverride === false ||
          (conflictState?.wasPresentAtOverride === undefined &&
            formattedStage &&
            !wasStageDealFoundAtOverride_(formattedStage))));
    const conflictReason =
      conflictState?.kind === "crm_marked_lost"
        ? `Marked '${conflictState.crmStatus || "Lost"}' in CRM`
        : isMissingNeverMatched
          ? "No matching deal found in CRM"
          : conflictState?.kind === "crm_removed"
            ? "Deal removed from CRM"
            : conflictState?.kind === "delete_blocked_actuals"
              ? "Kept because linked invoices or expenses exist"
              : "";

    out[codeKey] = {
      id: row.id || null,
      projectCode: row.project_code || codeKey,
      crmTool: row.crm_tool || "",
      hasActiveOverride,
      stale,
      note,
      conflictReason,
      fieldOverrides,
      stageOverride: formattedStage,
      conflictState,
      supersededEvents,
      updatedAt: row.updated_at || null,
    };
  }

  return out;
}

/**
 * Extracts normalized CRM deal field values (`client`, `jobName`, `projectCode`,
 * `revenue`, `directCosts`, `startDate`, `endDate`, `likelihood`, `status`,
 * `projectRetainer`, `leadSrc`, `dateConf`, `prodLine`) from evaluated
 * `evaluateRelationalCrmDomain().aRows` cells `[0..12]`.
 */
export function mappedCrmARowToSnapshot_(aRowCells = []) {
  const c = Array.isArray(aRowCells) ? aRowCells : [];
  return {
    found: true,
    client: c[0] ?? "",
    jobName: c[1] ?? "",
    projectCode: c[2] ?? "",
    revenue: c[3] ?? "",
    directCosts: c[4] ?? "",
    externalCosts: c[4] ?? "",
    contractorCosts: c[4] ?? "",
    directContractorCosts: c[4] ?? "",
    directPassthroughCosts: c[4] ?? "",
    startDate: c[5] ?? "",
    endDate: c[6] ?? "",
    likelihood: c[7] ?? "",
    status: c[8] ?? "",
    projectRetainer: c[9] ?? "",
    leadSrc: c[10] ?? "",
    dateConf: c[11] ?? "",
    prodLine: c[12] ?? "",
  };
}

export async function extractCurrentCrmDealSnapshotForCode({
  clientId = undefined,
  clientName = "",
  projectCode = undefined,
  supabase = null,
  masterBundle = null,
  tki = null,
} = {}) {
  const codeNorm = normalizeOverrideProjectCode(projectCode);
  if (!clientId || !codeNorm) return { found: false };
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return { found: false };

  try {
    const [{ preloadClientRelationalMasterBundle, buildMasterComparisonSeedGridsFromBundle }, { loadTenantKeyInfo }, { patchMasterGridsFromTenantKeyInfo }, { evaluateRelationalCrmDomain }] =
      await Promise.all([
        import("./relationalMasterService.js"),
        import("./tenantKeyInfoService.js"),
        import("./tenantKeyInfoService.js"),
        import("./relationalComparisonEngine.js"),
      ]);

    const [effTki, effBundle] = await Promise.all([
      tki ? Promise.resolve(tki) : loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null),
      masterBundle
        ? Promise.resolve(masterBundle)
        : preloadClientRelationalMasterBundle({ clientId, clientName }, { source: "db", tables: ["crmDeals"] }).catch(() => null),
    ]);

    if (!effBundle) return { found: false };
    const seeds = buildMasterComparisonSeedGridsFromBundle(effBundle);
    const patched = effTki ? patchMasterGridsFromTenantKeyInfo(effTki, {}) : {};
    const keyInfoGrid = patched.masterKeyInfoGrid || [];
    const dataChgAlertGrid = patched.dataChgAlertGrid || [];
    if (effTki) effBundle.tenantKeyInfo = effTki;

    const domainRes = evaluateRelationalCrmDomain({
      clientId,
      clientName,
      masterBundle: effBundle,
      dataChgAlertGrid,
      keyInfoGrid,
      crmListSeed: seeds.CRMList || [],
      crmCompSeed: seeds.CRMComp || [],
      crmMode: "Pipeline",
      entityInputs: {
        tenantKeyInfo: effTki,
        confirmedJobs: [],
        pipelineJobs: [],
        invoices: [],
        expenses: [],
        retainerPeriods: [],
        series: [],
        bridgeLayoutByTab: { Confirmed: new Map(), Pipeline: new Map() },
        preferEntityInputs: true,
      },
    });

    const aRows = Array.isArray(domainRes?.aRows) ? domainRes.aRows : [];
    const hit = aRows.find((r) => normalizeOverrideProjectCode(r?.[2]) === codeNorm);
    if (!hit) return { found: false };

    const snap = mappedCrmARowToSnapshot_(hit);
    return {
      ...snap,
      crmTool: String(effTki?.crm_tool || "").trim(),
      controls: domainRes?.controls || null,
    };
  } catch (err) {
    console.warn("[crmOverridesService] extractCurrentCrmDealSnapshotForCode error:", err?.message || err);
    return { found: false };
  }
}

async function loadSingleOverrideRow_(sb, clientId, codeNorm) {
  const { data, error } = await sb
    .from("pulse_crm_overrides")
    .select(CRM_OVERRIDE_SELECT_COLS)
    .eq("client_id", clientId)
    .eq("project_code_norm", codeNorm)
    .maybeSingle();
  if (error) {
    if (isMissingOverridesTableErr_(error)) return { missingTable: true, row: null };
    throw new Error(`Failed reading CRM override: ${error.message}`);
  }
  return { missingTable: false, row: data || null };
}

export async function recordCrmFieldOverrides({
  clientId = undefined,
  clientName = "",
  job = null,
  tabName = "Confirmed",
  fieldValues = {},
  crmTool = "",
  userEmail = "",
  userRole = "",
  note = "",
  graceDays = CRM_OVERRIDE_GRACE_DAYS,
  nowDate = new Date(),
  supabase = null,
} = {}) {
  const projectCode = String(job?.project_code ?? job?.projectCode ?? "").trim();
  const codeNorm = normalizeOverrideProjectCode(projectCode);
  if (!clientId || !codeNorm || !fieldValues || typeof fieldValues !== "object") {
    return { recorded: false };
  }
  const entries = Object.entries(fieldValues).filter(
    ([k]) => !PROTOTYPE_KEYS.has(k) && k !== "rechargedExpenses" && k !== "vat" && k !== "projectCode"
  );
  if (entries.length === 0) return { recorded: false };

  const sb = supabase || getSupabaseAdmin();
  if (!sb) return { recorded: false };

  const { missingTable, row: existing } = await loadSingleOverrideRow_(sb, clientId, codeNorm);
  if (missingTable) return { recorded: false, missingTable: true };

  const snap = await extractCurrentCrmDealSnapshotForCode({
    clientId,
    clientName,
    projectCode,
    supabase: sb,
  });

  const nowIso = (nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date()).toISOString();
  const graceEndsAt = addDaysIso_(nowDate, graceDays);
  const cleanNote = sanitizeNoteText_(note);
  const nextFieldOverrides = safeObj_(existing?.field_overrides);
  const discrLookup = await lookupEarliestCrmDiscrepancyFirstSeen({
    supabase: sb,
    clientId,
    jobIds: job?.id ? [job.id] : [],
    projectCodesNorm: [codeNorm],
  });
  const matchedDiscrFirstSeen =
    (job?.id ? discrLookup.byJobId.get(String(job.id)) : "") ||
    discrLookup.byCodeNorm.get(codeNorm) ||
    "";

  for (const [fKey, forcedRaw] of entries) {
    const prevOv = nextFieldOverrides[fKey];
    const baselineVal = snap.found
      ? normalizeCrmOverrideScalarValue(fKey, snap[fKey])
      : prevOv?.crmBaselineValue !== undefined
        ? prevOv.crmBaselineValue
        : "";
    const forcedVal = normalizeCrmOverrideScalarValue(fKey, forcedRaw);
    if (snap.found && overrideValuesEqual_(fKey, baselineVal, forcedVal)) {
      delete nextFieldOverrides[fKey];
      continue;
    }
    nextFieldOverrides[fKey] = {
      forcedValue: forcedVal,
      crmBaselineValue: baselineVal,
      tabName,
      forcedBy: String(userEmail || "PMA User").slice(0, 120),
      forcedByRole: String(userRole || "").slice(0, 40),
      forcedAt: nowIso,
      graceEndsAt,
      discrepancyFirstSeenAt: matchedDiscrFirstSeen || prevOv?.discrepancyFirstSeenAt || nowIso,
      hasPriorDiscrepancyAlert: Boolean(matchedDiscrFirstSeen || prevOv?.hasPriorDiscrepancyAlert),
      note: cleanNote || prevOv?.note || "",
    };
  }

  const nextRow = {
    client_id: clientId,
    client_name: String(clientName || existing?.client_name || ""),
    project_code: projectCode,
    project_code_norm: codeNorm,
    job_id: job?.id || existing?.job_id || null,
    end_client_name: String(job?.customer_name ?? job?.client ?? existing?.end_client_name ?? ""),
    job_name: String(job?.job_name ?? job?.jobName ?? existing?.job_name ?? ""),
    crm_tool: String(crmTool || /** @type {any} */ (snap).crmTool || existing?.crm_tool || ""),
    field_overrides: nextFieldOverrides,
    stage_override: existing?.stage_override || null,
    conflict_state: existing?.conflict_state || null,
    superseded_events: safeArr_(existing?.superseded_events),
  };

  if (isRowEmptyOfState_(nextRow)) {
    if (existing?.id) {
      const { error: delErr } = await sb.from("pulse_crm_overrides").delete().eq("id", existing.id).eq("client_id", clientId);
      if (delErr && !isMissingOverridesTableErr_(delErr)) {
        throw new Error(`Failed deleting empty CRM override row: ${delErr.message}`);
      }
    }
    return { recorded: false };
  }

  const { error: upErr } = await sb
    .from("pulse_crm_overrides")
    .upsert(nextRow, { onConflict: "client_id,project_code_norm" });
  if (upErr) {
    if (isMissingOverridesTableErr_(upErr)) return { recorded: false, missingTable: true };
    throw new Error(`Failed saving CRM field override: ${upErr.message}`);
  }
  return { recorded: true, fieldOverrides: nextFieldOverrides };
}

export async function recordCrmStageOverride({
  clientId = undefined,
  clientName = "",
  job = null,
  forcedStage = undefined,
  crmTool = "",
  userEmail = "",
  userRole = "",
  note = "",
  graceDays = CRM_OVERRIDE_GRACE_DAYS,
  nowDate = new Date(),
  supabase = null,
} = {}) {
  const cleanStage = String(forcedStage || "").trim().toLowerCase();
  if (cleanStage !== "confirmed" && cleanStage !== "pipeline") {
    return { recorded: false };
  }
  const projectCode = String(job?.project_code ?? job?.projectCode ?? "").trim();
  const codeNorm = normalizeOverrideProjectCode(projectCode);
  if (!clientId || !codeNorm) return { recorded: false };

  const sb = supabase || getSupabaseAdmin();
  if (!sb) return { recorded: false };

  const { missingTable, row: existing } = await loadSingleOverrideRow_(sb, clientId, codeNorm);
  if (missingTable) return { recorded: false, missingTable: true };

  const snap = await extractCurrentCrmDealSnapshotForCode({
    clientId,
    clientName,
    projectCode,
    supabase: sb,
  });

  const nowIso = (nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date()).toISOString();
  const graceEndsAt = addDaysIso_(nowDate, graceDays);
  const cleanNote = sanitizeNoteText_(note);
  const discrLookup = await lookupEarliestCrmDiscrepancyFirstSeen({
    supabase: sb,
    clientId,
    jobIds: job?.id ? [job.id] : [],
    projectCodesNorm: [codeNorm],
  });
  const matchedDiscrFirstSeen =
    (job?.id ? discrLookup.byJobId.get(String(job.id)) : "") ||
    discrLookup.byCodeNorm.get(codeNorm) ||
    "";

  const nextFieldOverrides = safeObj_(existing?.field_overrides);
  if (cleanStage === "confirmed" && nextFieldOverrides.likelihood) {
    delete nextFieldOverrides.likelihood;
  }

  const nextStageOverride = {
    forcedStage: cleanStage,
    crmFoundAtOverride: Boolean(snap.found),
    crmBaselineStatus: snap.found ? String(/** @type {any} */ (snap).status ?? "") : String(existing?.stage_override?.crmBaselineStatus ?? ""),
    crmBaselineLikelihood: snap.found
      ? normalizeCrmOverrideScalarValue("likelihood", /** @type {any} */ (snap).likelihood)
      : existing?.stage_override?.crmBaselineLikelihood ?? "",
    forcedBy: String(userEmail || "PMA User").slice(0, 120),
    forcedByRole: String(userRole || "").slice(0, 40),
    forcedAt: nowIso,
    graceEndsAt,
    discrepancyFirstSeenAt: matchedDiscrFirstSeen || existing?.stage_override?.discrepancyFirstSeenAt || nowIso,
    hasPriorDiscrepancyAlert: Boolean(matchedDiscrFirstSeen || existing?.stage_override?.hasPriorDiscrepancyAlert),
    note: cleanNote,
  };

  const nextRow = {
    client_id: clientId,
    client_name: String(clientName || existing?.client_name || ""),
    project_code: projectCode,
    project_code_norm: codeNorm,
    job_id: job?.id || existing?.job_id || null,
    end_client_name: String(job?.customer_name ?? job?.client ?? existing?.end_client_name ?? ""),
    job_name: String(job?.job_name ?? job?.jobName ?? existing?.job_name ?? ""),
    crm_tool: String(crmTool || /** @type {any} */ (snap).crmTool || existing?.crm_tool || ""),
    field_overrides: nextFieldOverrides,
    stage_override: nextStageOverride,
    conflict_state: null,
    superseded_events: safeArr_(existing?.superseded_events),
  };

  const { error: upErr } = await sb
    .from("pulse_crm_overrides")
    .upsert(nextRow, { onConflict: "client_id,project_code_norm" });
  if (upErr) {
    if (isMissingOverridesTableErr_(upErr)) return { recorded: false, missingTable: true };
    throw new Error(`Failed saving CRM stage override: ${upErr.message}`);
  }
  return { recorded: true, stageOverride: nextStageOverride };
}

/**
 * Pure deterministic reconciliation of stored `pulse_crm_overrides` against
 * current evaluated CRM deals (`crmDealsByCode`, keyed by uppercase projectCode).
 */
export function reconcileCrmOverridesAgainstDeals({
  overridesMap = undefined,
  crmDealsByCode = undefined,
  confirmedRuleFn = null,
  pipelineRuleFn = null,
  nowDate = new Date(),
} = {}) {
  const effectiveOverridesByCode = new Map();
  const rowsToUpsert = [];
  const rowsToDelete = [];
  const logs = [];

  if (!(overridesMap instanceof Map) || overridesMap.size === 0) {
    return { effectiveOverridesByCode, rowsToUpsert, rowsToDelete, logs };
  }

  const nowIso = (nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date()).toISOString();

  for (const [codeKey, row] of overridesMap.entries()) {
    if (!row || PROTOTYPE_KEYS.has(codeKey)) continue;
    const codeNorm = normalizeOverrideProjectCode(codeKey || row.project_code_norm || row.project_code);
    if (!codeNorm) continue;

    const deal = crmDealsByCode instanceof Map ? crmDealsByCode.get(codeNorm) || null : null;
    const jobLabel = [row.end_client_name, row.job_name].filter(Boolean).join(" | ") || row.project_code || codeNorm;

    const origFields = safeObj_(row.field_overrides);
    const nextFields = {};
    const effectiveFields = {};
    let nextSuperseded = [...safeArr_(row.superseded_events)];
    let dirty = false;

    for (const [fKey, ov] of Object.entries(origFields)) {
      if (!ov || typeof ov !== "object" || PROTOTYPE_KEYS.has(fKey)) continue;
      if (!deal) {
        nextFields[fKey] = ov;
        effectiveFields[fKey] = ov;
        continue;
      }

      const currentCrmVal = deal[fKey];
      const baselineSame = overrideValuesEqual_(fKey, currentCrmVal, ov.crmBaselineValue);
      if (baselineSame) {
        nextFields[fKey] = ov;
        effectiveFields[fKey] = ov;
        continue;
      }

      dirty = true;
      const matchesForced = overrideValuesEqual_(fKey, currentCrmVal, ov.forcedValue);
      const fieldLabel = CRM_OVERRIDE_FIELD_LABELS[fKey] || fKey;
      if (matchesForced) {
        logs.push(`[CRM Override] CRM caught up for ${jobLabel} [${codeNorm}] (${fieldLabel}) — normal sync resumed.`);
      } else {
        const normNewCrm = normalizeCrmOverrideScalarValue(fKey, currentCrmVal);
        const alreadyLogged = nextSuperseded.some(
          (ev) => ev?.fieldKey === fKey && overrideValuesEqual_(fKey, ev?.newCrmValue, normNewCrm)
        );
        if (!alreadyLogged) {
          nextSuperseded.push({
            id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            fieldKey: fKey,
            fieldLabel,
            tabName: ov.tabName || "Confirmed",
            forcedValue: ov.forcedValue,
            crmBaselineValue: ov.crmBaselineValue,
            newCrmValue: normNewCrm,
            forcedBy: ov.forcedBy || "",
            forcedAt: ov.forcedAt || "",
            supersededAt: nowIso,
            note: ov.note || "",
          });
          if (nextSuperseded.length > MAX_SUPERSEDED_EVENTS) {
            nextSuperseded = nextSuperseded.slice(-MAX_SUPERSEDED_EVENTS);
          }
        }
        logs.push(
          `[CRM Override] CRM updated ${fieldLabel} for ${jobLabel} [${codeNorm}] from '${ov.crmBaselineValue}' to '${normNewCrm}', superseding PMA override '${ov.forcedValue}' — alert raised.`
        );
      }
    }

    let nextStage = row.stage_override && typeof row.stage_override === "object" ? { ...row.stage_override } : null;
    let effectiveStage = null;
    let nextConflict = row.conflict_state && typeof row.conflict_state === "object" ? { ...row.conflict_state } : null;

    if (nextStage?.forcedStage === "confirmed") {
      if (!deal) {
        effectiveStage = nextStage;
        const foundAtOverride = wasStageDealFoundAtOverride_(nextStage);
        const missingKind = foundAtOverride ? "crm_removed" : "crm_not_found";
        if (nextConflict?.kind !== missingKind || nextConflict?.wasPresentAtOverride !== foundAtOverride) {
          nextConflict = {
            kind: missingKind,
            wasPresentAtOverride: foundAtOverride,
            detectedAt: nowIso,
            crmStatus: "",
            crmLikelihood: "",
            forcedStage: "confirmed",
            forcedBy: nextStage.forcedBy || "",
            forcedAt: nextStage.forcedAt || "",
            note: nextStage.note || "",
          };
          dirty = true;
          logs.push(
            foundAtOverride
              ? `[CRM Override Conflict] ${jobLabel} [${codeNorm}] is missing from CRM while forced Confirmed — kept in Pulse and raised conflict alert.`
              : `[CRM Override Conflict] ${jobLabel} [${codeNorm}] was not found in active CRM data while forced Confirmed — kept in Pulse and raised conflict alert.`
          );
        }
      } else {
        const isNowConfirmed = typeof confirmedRuleFn === "function" ? Boolean(confirmedRuleFn(deal)) : false;
        if (isNowConfirmed) {
          dirty = true;
          nextStage = null;
          if (nextConflict && nextConflict.kind !== "delete_blocked_actuals") {
            nextConflict = null;
          }
          logs.push(`[CRM Override] CRM moved ${jobLabel} [${codeNorm}] to Confirmed — normal sync resumed.`);
        } else {
          effectiveStage = nextStage;
          const statusChanged = valuesAreDifferent_(
            String(deal.status ?? "").trim().toLowerCase(),
            String(nextStage.crmBaselineStatus ?? "").trim().toLowerCase()
          );
          const likelChanged = !overrideValuesEqual_("likelihood", deal.likelihood, nextStage.crmBaselineLikelihood);
          const isLostOrExcluded =
            typeof pipelineRuleFn === "function"
              ? !pipelineRuleFn(deal)
              : Number(normalizeCrmOverrideScalarValue("likelihood", deal.likelihood)) === 0;
          if ((statusChanged || likelChanged) && isLostOrExcluded) {
            const newStatusStr = String(deal.status ?? "");
            if (nextConflict?.kind !== "crm_marked_lost" || nextConflict?.crmStatus !== newStatusStr) {
              nextConflict = {
                kind: "crm_marked_lost",
                detectedAt: nowIso,
                crmStatus: newStatusStr,
                crmLikelihood: normalizeCrmOverrideScalarValue("likelihood", deal.likelihood),
                forcedStage: "confirmed",
                forcedBy: nextStage.forcedBy || "",
                forcedAt: nextStage.forcedAt || "",
                note: nextStage.note || "",
              };
              dirty = true;
              logs.push(
                `[CRM Override Conflict] CRM updated ${jobLabel} [${codeNorm}] to '${newStatusStr || "Lost/Excluded"}' while forced Confirmed — kept in Pulse and raised conflict alert.`
              );
            }
          }
        }
      }
    } else if (nextStage?.forcedStage === "pipeline") {
      const isStillConfirmedInCrm = Boolean(deal && typeof confirmedRuleFn === "function" && confirmedRuleFn(deal));
      if (!isStillConfirmedInCrm) {
        dirty = true;
        nextStage = null;
        if (nextConflict && nextConflict.kind !== "delete_blocked_actuals") {
          nextConflict = null;
        }
        logs.push(`[CRM Override] CRM moved ${jobLabel} [${codeNorm}] out of Confirmed — normal sync resumed.`);
      } else {
        effectiveStage = nextStage;
      }
    }

    if (Object.keys(effectiveFields).length > 0 || effectiveStage) {
      effectiveOverridesByCode.set(codeNorm, {
        ...row,
        field_overrides: effectiveFields,
        stage_override: effectiveStage,
        conflict_state: nextConflict,
      });
    }

    if (dirty) {
      const updatedRow = {
        ...row,
        field_overrides: nextFields,
        stage_override: nextStage,
        conflict_state: nextConflict,
        superseded_events: nextSuperseded,
      };
      if (isRowEmptyOfState_(updatedRow)) {
        rowsToDelete.push(updatedRow);
      } else {
        rowsToUpsert.push(updatedRow);
      }
    }
  }

  return {
    effectiveOverridesByCode,
    rowsToUpsert,
    rowsToDelete,
    logs,
  };
}

export async function persistReconciledCrmOverrides({
  supabase = null,
  clientId = undefined,
  rowsToUpsert = [],
  rowsToDelete = [],
} = {}) {
  if (!clientId || (rowsToUpsert.length === 0 && rowsToDelete.length === 0)) return;
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return;

  try {
    if (rowsToDelete.length > 0) {
      const delCodes = rowsToDelete
        .map((r) => normalizeOverrideProjectCode(r.project_code_norm || r.project_code))
        .filter(Boolean);
      if (delCodes.length > 0) {
        const { error: delErr } = await sb
          .from("pulse_crm_overrides")
          .delete()
          .eq("client_id", clientId)
          .in("project_code_norm", delCodes);
        if (delErr && !isMissingOverridesTableErr_(delErr)) {
          console.warn("[crmOverridesService] Failed deleting retired overrides:", delErr.message);
        }
      }
    }

    if (rowsToUpsert.length > 0) {
      const payload = rowsToUpsert.map((r) => ({
        client_id: clientId,
        client_name: r.client_name || "",
        project_code: r.project_code || r.project_code_norm,
        project_code_norm: normalizeOverrideProjectCode(r.project_code_norm || r.project_code),
        job_id: r.job_id || null,
        end_client_name: r.end_client_name || "",
        job_name: r.job_name || "",
        crm_tool: r.crm_tool || "",
        field_overrides: safeObj_(r.field_overrides),
        stage_override: r.stage_override || null,
        conflict_state: r.conflict_state || null,
        superseded_events: safeArr_(r.superseded_events),
      }));
      const { error: upErr } = await sb
        .from("pulse_crm_overrides")
        .upsert(payload, { onConflict: "client_id,project_code_norm" });
      if (upErr && !isMissingOverridesTableErr_(upErr)) {
        console.warn("[crmOverridesService] Failed upserting reconciled overrides:", upErr.message);
      }
    }
  } catch (err) {
    if (!isMissingOverridesTableErr_(err)) {
      console.warn("[crmOverridesService] Exception persisting reconciled overrides:", err?.message || err);
    }
  }
}

export async function recordDeleteBlockedConflict({
  supabase = null,
  clientId = undefined,
  clientName = "",
  job = null,
  crmTool = "",
  nowDate = new Date(),
} = {}) {
  const projectCode = String(job?.project_code ?? "").trim();
  const codeNorm = normalizeOverrideProjectCode(projectCode);
  if (!clientId || !codeNorm) return;
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return;

  try {
    const { missingTable, row: existing } = await loadSingleOverrideRow_(sb, clientId, codeNorm);
    if (missingTable) return;
    const nowIso = (nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date()).toISOString();
    const nextRow = {
      client_id: clientId,
      client_name: String(clientName || existing?.client_name || ""),
      project_code: projectCode,
      project_code_norm: codeNorm,
      job_id: job?.id || existing?.job_id || null,
      end_client_name: String(job?.customer_name ?? existing?.end_client_name ?? ""),
      job_name: String(job?.job_name ?? existing?.job_name ?? ""),
      crm_tool: String(crmTool || existing?.crm_tool || ""),
      field_overrides: safeObj_(existing?.field_overrides),
      stage_override: existing?.stage_override || null,
      conflict_state: {
        kind: "delete_blocked_actuals",
        detectedAt: nowIso,
        crmStatus: "",
        crmLikelihood: "",
        forcedStage: "confirmed",
        forcedBy: existing?.stage_override?.forcedBy || "CRM Sync Guard",
        forcedAt: existing?.stage_override?.forcedAt || nowIso,
        note: "Confirmed job has linked accounting invoices or expenses and was protected from CRM deletion.",
      },
      superseded_events: safeArr_(existing?.superseded_events),
    };
    const { error } = await sb
      .from("pulse_crm_overrides")
      .upsert(nextRow, { onConflict: "client_id,project_code_norm" });
    if (error && !isMissingOverridesTableErr_(error)) {
      console.warn("[crmOverridesService] Failed recording delete_blocked_actuals conflict:", error.message);
    }
  } catch (err) {
    if (!isMissingOverridesTableErr_(err)) {
      console.warn("[crmOverridesService] Exception recording delete_blocked_actuals:", err?.message || err);
    }
  }
}

export async function extendCrmOverrideGrace({
  supabase = null,
  clientId = undefined,
  projectCode = undefined,
  fieldKey = null,
  includeStage = true,
  extraDays = CRM_OVERRIDE_GRACE_DAYS,
  userEmail = "",
  nowDate = new Date(),
} = {}) {
  const codeNorm = normalizeOverrideProjectCode(projectCode);
  if (!clientId || !codeNorm) return { success: false, error: "Valid clientId and projectCode are required." };
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return { success: false, error: "Database unavailable." };

  const { missingTable, row } = await loadSingleOverrideRow_(sb, clientId, codeNorm);
  if (missingTable || !row) return { success: false, error: "Override record not found." };

  const nextGrace = addDaysIso_(nowDate, extraDays);
  const nextFields = safeObj_(row.field_overrides);
  let updated = false;

  for (const [k, ov] of Object.entries(nextFields)) {
    if (!ov || typeof ov !== "object") continue;
    if (!fieldKey || k === fieldKey) {
      nextFields[k] = {
        ...ov,
        graceEndsAt: nextGrace,
        extendedBy: String(userEmail || "").slice(0, 120),
        extendedAt: new Date(nowDate).toISOString(),
      };
      updated = true;
    }
  }

  let nextStage = row.stage_override && typeof row.stage_override === "object" ? { ...row.stage_override } : null;
  if (includeStage && nextStage?.forcedStage && (!fieldKey || fieldKey === "stage")) {
    nextStage = {
      ...nextStage,
      graceEndsAt: nextGrace,
      extendedBy: String(userEmail || "").slice(0, 120),
      extendedAt: new Date(nowDate).toISOString(),
    };
    updated = true;
  }

  if (!updated) return { success: false, error: "No matching active override to extend." };

  const { error } = await sb
    .from("pulse_crm_overrides")
    .update({ field_overrides: nextFields, stage_override: nextStage })
    .eq("id", row.id)
    .eq("client_id", clientId);
  if (error) throw new Error(`Failed extending CRM override grace period: ${error.message}`);

  return { success: true, graceEndsAt: nextGrace };
}

export async function acknowledgeCrmOverrideAlert({
  supabase = null,
  clientId = undefined,
  projectCode = undefined,
  eventId = null,
  clearConflict = false,
} = {}) {
  const codeNorm = normalizeOverrideProjectCode(projectCode);
  if (!clientId || !codeNorm) return { success: false, error: "Valid clientId and projectCode are required." };
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return { success: false, error: "Database unavailable." };

  const { missingTable, row } = await loadSingleOverrideRow_(sb, clientId, codeNorm);
  if (missingTable || !row) return { success: true };

  const nextSuperseded = eventId
    ? safeArr_(row.superseded_events).filter((ev) => String(ev?.id || "") !== String(eventId))
    : safeArr_(row.superseded_events);
  const nextConflict = clearConflict ? null : row.conflict_state || null;

  const updatedRow = {
    ...row,
    conflict_state: nextConflict,
    superseded_events: nextSuperseded,
  };
  if (isRowEmptyOfState_(updatedRow)) {
    const { error: delErr } = await sb.from("pulse_crm_overrides").delete().eq("id", row.id).eq("client_id", clientId);
    if (delErr) throw new Error(`Failed deleting empty CRM override row after acknowledge: ${delErr.message}`);
  } else {
    const { error } = await sb
      .from("pulse_crm_overrides")
      .update({ conflict_state: nextConflict, superseded_events: nextSuperseded })
      .eq("id", row.id)
      .eq("client_id", clientId);
    if (error) throw new Error(`Failed acknowledging CRM override alert: ${error.message}`);
  }
  return { success: true };
}

export async function deleteCrmOverrideEntry({
  supabase = null,
  clientId = undefined,
  projectCode = undefined,
  fieldKey = null,
  includeStage = false,
  clearConflict = false,
} = {}) {
  const codeNorm = normalizeOverrideProjectCode(projectCode);
  if (!clientId || !codeNorm) return { success: false };
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return { success: false };

  const { missingTable, row } = await loadSingleOverrideRow_(sb, clientId, codeNorm);
  if (missingTable || !row) return { success: true };

  const nextFields = safeObj_(row.field_overrides);
  if (fieldKey === "ALL") {
    for (const k of Object.keys(nextFields)) delete nextFields[k];
  } else if (fieldKey && Object.prototype.hasOwnProperty.call(nextFields, fieldKey)) {
    delete nextFields[fieldKey];
  }

  const nextStage = includeStage ? null : row.stage_override || null;
  const nextConflict = clearConflict ? null : row.conflict_state || null;
  const updatedRow = {
    ...row,
    field_overrides: nextFields,
    stage_override: nextStage,
    conflict_state: nextConflict,
  };

  if (isRowEmptyOfState_(updatedRow)) {
    const { error: delErr } = await sb.from("pulse_crm_overrides").delete().eq("id", row.id).eq("client_id", clientId);
    if (delErr) throw new Error(`Failed deleting empty CRM override entry: ${delErr.message}`);
  } else {
    const { error } = await sb
      .from("pulse_crm_overrides")
      .update({
        field_overrides: nextFields,
        stage_override: nextStage,
        conflict_state: nextConflict,
      })
      .eq("id", row.id)
      .eq("client_id", clientId);
    if (error) throw new Error(`Failed deleting CRM override entry: ${error.message}`);
  }
  return { success: true, remainingRow: isRowEmptyOfState_(updatedRow) ? null : updatedRow };
}
