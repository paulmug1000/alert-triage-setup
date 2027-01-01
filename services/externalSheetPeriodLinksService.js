/**
 * ============================================================================
 * EXTERNAL GOOGLE SHEET RETAINER PERIOD LINKS SERVICE
 * ============================================================================
 * Links individual unified retainer monthly schedule cells (`revenue` or
 * `directCosts` on `pulse_retainer_periods`) to external Google Sheet cells
 * accessed via the Pulse Service Account.
 *
 * Link metadata is stored on `pulse_retainer_periods.metadata._externalLinks`:
 * {
 *   revenue?: {
 *     linked: true, spreadsheetId, spreadsheetUrl, sheetGid, sheetName, cellRef,
 *     lastValue, lastSyncedAt, lastCheckedAt, lastStatus, lastError, linkedBy, linkedAt
 *   },
 *   directCosts?: { ... }
 * }
 *
 * Server-only (`AGENTS.md` Rules 13, 15, 17).
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { getSheetsClient, getPrimaryRawGoogleClients, withRetry } from "./sheetsClient.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import {
  invalidateMasterEngineCache,
  yieldIfInteractiveTrafficActive_,
} from "./masterEngineService.js";
import { invalidateClientRelationalFinancialsCache } from "./relationalFinancialsService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { extractCrmFieldMappingsFromTki, resolveCrmTabFieldLocks } from "../utils/crmSyncPermissions.js";
import { assertExternalCrmSpreadsheet, hasForbiddenInternalPulseTabs } from "./googleSheetService.js";
import { isCrmDeal, sanitizeSpreadsheetTerms } from "../utils/helpers.js";
import { formatYmShortLabel } from "../utils/retainerLifecycleEngine.js";
import {
  buildQuotedA1Range,
  formatGoogleSheetAccessError_,
  isClientExternalSheetLinkingEnabled,
  parseExternalNumericValue,
  previewExternalSheetCell,
} from "./externalSheetLinksService.js";
import { setRetainerPeriodOverride } from "./unifiedRetainerService.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/externalSheetPeriodLinksService.js must never run in browser code."
  );
}

const YM_RE = /^\d{4}-\d{2}$/;
const GOOGLE_SPREADSHEET_ID_RE = /^[a-zA-Z0-9_-]{20,100}$/;
const CELL_REF_RE = /^[A-Z]{1,3}[1-9][0-9]{0,6}$/;
const PERIOD_SELECT_COLS =
  "id, client_id, client_name, job_id, retainer_series_id, tab_type, period_ym, customer_name, job_name, revenue, direct_costs, is_manual_override, period_status, metadata";

async function getRawSheets_() {
  const { rawSheets } = getPrimaryRawGoogleClients();
  if (rawSheets) return rawSheets;
  await getSheetsClient();
  const after = getPrimaryRawGoogleClients().rawSheets;
  if (!after) throw new Error("Google Sheets service account client is not configured.");
  return after;
}

async function isJobFieldCrmLocked_(ctx, job, fieldType) {
  try {
    const tki = await loadTenantKeyInfo(ctx.clientId || ctx.clientName).catch(() => null);
    const crmTool = String(tki?.crm_tool || "None").trim();
    const crmDrives = String(tki?.crm_drives || "NA").trim();
    const tabTitle = String(job?.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
    if (!isCrmDeal({ tabName: tabTitle, projectCode: job?.project_code || "" }, crmTool, crmDrives)) {
      return false;
    }
    const { lockedFields } = resolveCrmTabFieldLocks({
      crmTool,
      crmDrives,
      crmFieldMappings: extractCrmFieldMappingsFromTki(tki),
      crmRules: tki?.automation_config?.crm?.rules || null,
      tabName: tabTitle,
      isJobCosting: Boolean(job?.is_job_costing) || String(tki?.job_costing_style || "").trim().toLowerCase() === "jobcosting",
    });
    const fieldKey = fieldType === "directCosts" ? "directCosts" : "revenue";
    return lockedFields?.[fieldKey] !== false;
  } catch {
    return false;
  }
}

async function loadTargetPeriod_({ sb, clientId, jobUuid = null, retainerPeriodId = null, periodYm = "" }) {
  if (retainerPeriodId) {
    const { data, error } = await sb
      .from("pulse_retainer_periods")
      .select(PERIOD_SELECT_COLS)
      .eq("client_id", clientId)
      .eq("id", retainerPeriodId)
      .maybeSingle();
    if (error) throw new Error(`Failed loading retainer period ${retainerPeriodId}: ${error.message}`);
    if (data?.id) return data;
  }
  const cleanYm = String(periodYm || "").trim();
  if (jobUuid && YM_RE.test(cleanYm)) {
    const { data, error } = await sb
      .from("pulse_retainer_periods")
      .select(PERIOD_SELECT_COLS)
      .eq("client_id", clientId)
      .eq("job_id", jobUuid)
      .eq("period_ym", cleanYm)
      .maybeSingle();
    if (error) throw new Error(`Failed loading retainer period ${cleanYm}: ${error.message}`);
    if (data?.id) return data;
  }
  return null;
}

/**
 * Links an individual unified retainer month's `revenue` or `directCosts`
 * to an external Google Sheet cell, immediately pulls the value, updates the
 * month's override and unbilled placeholders, and schedules recalculation.
 */
export async function linkRetainerPeriodFieldToExternalSheet({
  ctx,
  sheets = null,
  jobUuid,
  retainerPeriodId = null,
  periodYm,
  tabName = "Confirmed",
  fieldType,
  spreadsheetUrl,
  sheetName,
  cellRef,
  userEmail = "",
  sessionUser = null,
}) {
  if (fieldType !== "revenue" && fieldType !== "directCosts") {
    throw Object.assign(new Error("Invalid fieldType. Must be revenue or directCosts."), { statusCode: 400 });
  }
  const cleanYm = String(periodYm || "").trim();
  if (!YM_RE.test(cleanYm)) {
    throw Object.assign(new Error("Invalid periodYm. Must be YYYY-MM."), { statusCode: 400 });
  }
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");
  const sheetsApi = sheets || (await getSheetsClient());

  const enabled = await isClientExternalSheetLinkingEnabled({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    clientSheetId: ctx.clientSheetId,
    masterSheetId: ctx.masterSheetId,
    sheets: sheetsApi,
  });
  if (!enabled) {
    throw Object.assign(
      new Error("External sheet linking is disabled for this client. Enable it in Main settings first."),
      { statusCode: 403 }
    );
  }

  let resolvedJobId = String(jobUuid || "").trim();
  if (!resolvedJobId && retainerPeriodId) {
    const existingPeriod = await loadTargetPeriod_({ sb, clientId: ctx.clientId, retainerPeriodId });
    resolvedJobId = String(existingPeriod?.job_id || "").trim();
  }
  if (!resolvedJobId) {
    throw Object.assign(new Error("Target retainer job could not be found."), { statusCode: 404 });
  }

  const { data: job, error: jobErr } = await sb
    .from("pulse_jobs")
    .select("id, client_id, tab_type, job_type, project_code, is_job_costing, retainer_series_id")
    .eq("client_id", ctx.clientId)
    .eq("id", resolvedJobId)
    .maybeSingle();
  if (jobErr) throw new Error(`Failed loading retainer job: ${jobErr.message}`);
  if (!job?.id) {
    throw Object.assign(new Error("Target retainer job could not be found."), { statusCode: 404 });
  }
  if (!String(job.job_type || "").toLowerCase().includes("retainer")) {
    throw Object.assign(new Error("Monthly external links are only supported on retainers."), { statusCode: 400 });
  }
  if (job.is_job_costing) {
    throw Object.assign(new Error("External sheet linking is only supported on standard jobs."), { statusCode: 400 });
  }
  if (await isJobFieldCrmLocked_(ctx, job, fieldType)) {
    throw Object.assign(new Error("External sheet linking is disabled on fields synced with your CRM."), { statusCode: 400 });
  }

  const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const preview = await previewExternalSheetCell({
    spreadsheetUrl,
    sheetName,
    cellRef,
    isSysAdmin,
    sheets: sheetsApi,
  });
  if (!preview.ok) {
    throw Object.assign(new Error(preview.error), { statusCode: 400 });
  }

  // Ensure the period exists and apply the pulled value + placeholder update + recalc + bridge sync
  const effSession = sessionUser || { email: userEmail || "system", role: "Admin", isAdmin: true, isReadOnly: false };
  await setRetainerPeriodOverride({
    sessionUser: effSession,
    clientId: ctx.clientId,
    clientSheetId: ctx.clientSheetId,
    clientName: ctx.clientName,
    jobId: job.id,
    retainerSeriesId: job.retainer_series_id || "",
    periodYm: cleanYm,
    monthlyRevenue: fieldType === "revenue" ? preview.numericValue : null,
    monthlyDirectCosts: fieldType === "directCosts" ? preview.numericValue : null,
    resetToTier: false,
    unlockClosedMonths: true,
  });

  const periodRow = await loadTargetPeriod_({
    sb,
    clientId: ctx.clientId,
    jobUuid: job.id,
    retainerPeriodId,
    periodYm: cleanYm,
  });
  if (!periodRow?.id) {
    throw new Error(`Failed locating materialized retainer period ${cleanYm}.`);
  }

  const nowIso = new Date().toISOString();
  const prevMeta = periodRow.metadata && typeof periodRow.metadata === "object" ? { ...periodRow.metadata } : {};
  const prevLinks = prevMeta._externalLinks && typeof prevMeta._externalLinks === "object"
    ? { ...prevMeta._externalLinks }
    : {};

  const linkObj = {
    linked: true,
    spreadsheetId: preview.spreadsheetId,
    spreadsheetUrl: preview.spreadsheetUrl,
    sheetGid: preview.sheetGid || "",
    sheetName: preview.sheetName,
    cellRef: preview.cellRef,
    lastValue: preview.numericValue,
    lastSyncedAt: nowIso,
    lastCheckedAt: nowIso,
    lastStatus: "ok",
    lastError: null,
    linkedBy: String(userEmail || "").trim(),
    linkedAt: prevLinks[fieldType]?.linkedAt || nowIso,
  };

  const nextLinks = { ...prevLinks, [fieldType]: linkObj };
  const nextMeta = {
    ...prevMeta,
    _externalLinks: nextLinks,
    ...(fieldType === "revenue" ? { revenueOverridden: true } : { directCostOverridden: true }),
  };

  const { error: upErr } = await sb
    .from("pulse_retainer_periods")
    .update({ metadata: nextMeta })
    .eq("client_id", ctx.clientId)
    .eq("id", periodRow.id);
  if (upErr) throw new Error(`Failed saving monthly external link metadata: ${upErr.message}`);

  const resolvedTab = String(job.tab_type || tabName || "Confirmed").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
  invalidateMasterEngineCache(
    ctx.clientName,
    "client",
    ["Confirmed", "Pipeline", "ConfCalcs", "PipeCalcs", "Calcs", "Dashboard", "VAT", "Cash"],
    { invalidateSheetContext: false }
  );
  invalidateClientRelationalFinancialsCache(ctx.clientName);
  await invalidatePmaClientCache(
    ctx.clientSheetId,
    ctx.masterSheetId || null,
    ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
  ).catch(() => {});

  return {
    success: true,
    jobUuid: job.id,
    retainerPeriodId: periodRow.id,
    periodYm: cleanYm,
    tabName: resolvedTab,
    fieldType,
    value: preview.numericValue,
    revenue: periodRow.revenue,
    directCosts: periodRow.direct_costs,
    link: linkObj,
    externalSheetLinks: nextLinks,
  };
}

/**
 * Removes external sheet link(s) from a single unified retainer period row
 * while preserving the existing numeric `revenue` and `direct_costs` values.
 */
export async function unlinkRetainerPeriodExternalSheetField({
  ctx,
  jobUuid = null,
  retainerPeriodId = null,
  periodYm = "",
  fieldType = "all",
}) {
  if (!["all", "revenue", "directCosts"].includes(fieldType)) {
    throw Object.assign(new Error("Invalid fieldType."), { statusCode: 400 });
  }
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");

  const periodRow = await loadTargetPeriod_({
    sb,
    clientId: ctx.clientId,
    jobUuid,
    retainerPeriodId,
    periodYm,
  });
  if (!periodRow?.id) {
    throw Object.assign(new Error("Target retainer month could not be found."), { statusCode: 404 });
  }

  const prevMeta = periodRow.metadata && typeof periodRow.metadata === "object" ? { ...periodRow.metadata } : {};
  const prevLinks = prevMeta._externalLinks && typeof prevMeta._externalLinks === "object"
    ? { ...prevMeta._externalLinks }
    : null;
  if (!prevLinks) {
    return {
      success: true,
      unlinkedCount: 0,
      jobUuid: periodRow.job_id,
      retainerPeriodId: periodRow.id,
      periodYm: periodRow.period_ym,
      externalSheetLinks: null,
    };
  }

  const nextLinks = { ...prevLinks };
  if (fieldType === "all" || fieldType === "revenue") delete nextLinks.revenue;
  if (fieldType === "all" || fieldType === "directCosts") delete nextLinks.directCosts;

  const nextMeta = { ...prevMeta };
  let lastNextLinks = null;
  if (nextLinks.revenue || nextLinks.directCosts) {
    nextMeta._externalLinks = nextLinks;
    lastNextLinks = nextLinks;
  } else {
    delete nextMeta._externalLinks;
  }

  const { error: upErr } = await sb
    .from("pulse_retainer_periods")
    .update({ metadata: nextMeta })
    .eq("client_id", ctx.clientId)
    .eq("id", periodRow.id);
  if (upErr) throw new Error(`Failed removing monthly external link: ${upErr.message}`);

  await invalidatePmaClientCache(
    ctx.clientSheetId,
    ctx.masterSheetId || null,
    ["jobs", "retainers", "views"]
  ).catch(() => {});

  return {
    success: true,
    unlinkedCount: 1,
    jobUuid: periodRow.job_id,
    retainerPeriodId: periodRow.id,
    periodYm: periodRow.period_ym,
    externalSheetLinks: lastNextLinks,
  };
}

/**
 * Immediately re-syncs all linked fields on a single unified retainer period row.
 */
export async function syncSingleRetainerPeriodExternalLinks({
  ctx,
  sheets = null,
  jobUuid = null,
  retainerPeriodId = null,
  periodYm = "",
  fieldType = "all",
}) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");
  const prePeriod = await loadTargetPeriod_({ sb, clientId: ctx.clientId, jobUuid, retainerPeriodId, periodYm });
  if (!prePeriod?.id) {
    throw Object.assign(new Error("Target retainer month could not be found."), { statusCode: 404 });
  }
  const res = await syncAllExternalSheetPeriodLinks({
    clientName: ctx.clientName,
    jobUuid: prePeriod.job_id,
    retainerPeriodId: prePeriod.id,
    periodYm: prePeriod.period_ym,
    fieldType,
    sheets,
    forceWrite: true,
  });
  const updatedPeriod = await loadTargetPeriod_({ sb, clientId: ctx.clientId, retainerPeriodId: prePeriod.id });
  return {
    ...res,
    jobUuid: updatedPeriod?.job_id || prePeriod.job_id,
    retainerPeriodId: updatedPeriod?.id || prePeriod.id,
    periodYm: updatedPeriod?.period_ym || prePeriod.period_ym,
    revenue: updatedPeriod?.revenue ?? prePeriod.revenue,
    directCosts: updatedPeriod?.direct_costs ?? prePeriod.direct_costs,
    externalSheetLinks: updatedPeriod?.metadata?._externalLinks || null,
  };
}

/**
 * Syncs all externally linked unified retainer period cells across active clients
 * (or scoped to one client / job / period). Invoked from hourly cron and manual Sync now.
 */
export async function syncAllExternalSheetPeriodLinks({
  clientName = null,
  jobUuid = null,
  retainerPeriodId = null,
  periodYm = "",
  fieldType = "all",
  sheets = null,
  forceWrite = false,
} = {}) {
  const sb = getSupabaseAdmin();
  if (!sb) return { success: true, checked: 0, updated: 0, errors: 0, details: [] };

  const pagedRes = await fetchAllPagedRows((from, to) => {
    let q = sb
      .from("pulse_retainer_periods")
      .select(PERIOD_SELECT_COLS)
      .not("metadata->_externalLinks", "is", null);
    if (clientName) q = q.eq("client_name", clientName);
    if (jobUuid) q = q.eq("job_id", jobUuid);
    if (retainerPeriodId) q = q.eq("id", retainerPeriodId);
    if (periodYm && YM_RE.test(String(periodYm).trim())) q = q.eq("period_ym", String(periodYm).trim());
    return q.order("id", { ascending: true }).range(from, to);
  });
  if (pagedRes?.error) {
    throw new Error(`Failed loading externally linked retainer periods: ${pagedRes.error.message || pagedRes.error}`);
  }
  const linkedPeriods = Array.isArray(pagedRes?.data) ? pagedRes.data : [];
  if (linkedPeriods.length === 0) {
    return { success: true, checked: 0, updated: 0, errors: 0, details: [] };
  }

  const clientIds = Array.from(new Set(linkedPeriods.map((p) => p.client_id).filter(Boolean)));
  const jobIds = Array.from(new Set(linkedPeriods.map((p) => p.job_id).filter(Boolean)));
  const [{ data: clientRows }, { data: jobRows }] = await Promise.all([
    sb
      .from("clients")
      .select("id, client_name, status, client_sheet_id, master_sheet_id, normalized_key")
      .in("id", clientIds),
    sb
      .from("pulse_jobs")
      .select("id, client_id, tab_type, project_code, is_job_costing, retainer_series_id")
      .in("id", jobIds),
  ]);

  const clientById = new Map((clientRows || []).map((c) => [c.id, c]));
  const jobById = new Map((jobRows || []).map((j) => [j.id, j]));
  const sheetsApi = sheets || (await getSheetsClient());
  const rawSheets = await getRawSheets_();

  const enabledCache = new Map();
  const isEnabledForClient_ = async (cl) => {
    if (!cl) return false;
    if (["archived", "retired", "setup"].includes(String(cl.status || "").trim().toLowerCase())) return false;
    if (enabledCache.has(cl.id)) return enabledCache.get(cl.id);
    const ok = await isClientExternalSheetLinkingEnabled({
      clientId: cl.id,
      clientName: cl.client_name,
      clientSheetId: cl.client_sheet_id,
      masterSheetId: cl.master_sheet_id,
      sheets: sheetsApi,
    });
    enabledCache.set(cl.id, ok);
    return ok;
  };

  const byExternalSpreadsheet = new Map();
  const resolvedValues = new Map();

  for (const period of linkedPeriods) {
    const cl = clientById.get(period.client_id);
    if (!(await isEnabledForClient_(cl))) continue;
    const job = jobById.get(period.job_id);
    const links = period.metadata?._externalLinks;
    if (!links || typeof links !== "object") continue;

    for (const fType of ["revenue", "directCosts"]) {
      if (fieldType !== "all" && fieldType !== fType) continue;
      const cfg = links[fType];
      if (!cfg?.spreadsheetId || !cfg?.sheetName || !cfg?.cellRef) continue;
      if (!GOOGLE_SPREADSHEET_ID_RE.test(String(cfg.spreadsheetId)) || !CELL_REF_RE.test(String(cfg.cellRef).toUpperCase())) continue;

      if (job?.is_job_costing) {
        resolvedValues.set(`${period.id}:${fType}`, { ok: false, error: "Skipped: Job uses Job Costing." });
        continue;
      }
      if (job && (await isJobFieldCrmLocked_(cl, job, fType).catch(() => false))) {
        resolvedValues.set(`${period.id}:${fType}`, { ok: false, error: "Skipped: Field is managed by CRM sync." });
        continue;
      }
      const range = buildQuotedA1Range(cfg.sheetName, String(cfg.cellRef).toUpperCase());
      if (!byExternalSpreadsheet.has(cfg.spreadsheetId)) byExternalSpreadsheet.set(cfg.spreadsheetId, []);
      byExternalSpreadsheet.get(cfg.spreadsheetId).push({ period, fType, range });
    }
  }

  for (const [extId, tasks] of byExternalSpreadsheet.entries()) {
    await yieldIfInteractiveTrafficActive_();
    const uniqueRanges = Array.from(new Set(tasks.map((t) => t.range)));
    const rangeData = new Map();

    try {
      await assertExternalCrmSpreadsheet(sheetsApi, extId);
      const wbMeta = await withRetry(() =>
        rawSheets.spreadsheets.get({ spreadsheetId: extId, fields: "sheets.properties(title)" })
      );
      const wbTabs = (wbMeta?.data?.sheets || []).map((s) => s?.properties?.title || "").filter(Boolean);
      if (hasForbiddenInternalPulseTabs(wbTabs)) {
        throw new Error("Access denied: Cannot inspect or link an internal Pulse resource.");
      }
    } catch {
      for (const t of tasks) {
        resolvedValues.set(`${t.period.id}:${t.fType}`, {
          ok: false,
          error: "Access denied: This resource cannot be linked as an external source.",
        });
      }
      continue;
    }

    try {
      const [unfmtBatch, fmtBatch] = await Promise.all([
        withRetry(() => rawSheets.spreadsheets.values.batchGet({ spreadsheetId: extId, ranges: uniqueRanges, valueRenderOption: "UNFORMATTED_VALUE" })),
        withRetry(() => rawSheets.spreadsheets.values.batchGet({ spreadsheetId: extId, ranges: uniqueRanges, valueRenderOption: "FORMATTED_VALUE" })),
      ]);
      const uList = unfmtBatch?.data?.valueRanges || [];
      const fList = fmtBatch?.data?.valueRanges || [];
      for (let i = 0; i < uniqueRanges.length; i++) {
        rangeData.set(uniqueRanges[i], { ok: true, unfmt: uList[i]?.values?.[0]?.[0], fmt: fList[i]?.values?.[0]?.[0] });
      }
    } catch (batchErr) {
      const status = Number(batchErr?.code || batchErr?.status || batchErr?.response?.status || 0);
      if (status === 403 || status === 404) {
        const msg = formatGoogleSheetAccessError_(batchErr, extId);
        for (const r of uniqueRanges) rangeData.set(r, { ok: false, error: msg });
      } else {
        for (const r of uniqueRanges) {
          try {
            const [uResp, fResp] = await Promise.all([
              withRetry(() => rawSheets.spreadsheets.values.get({ spreadsheetId: extId, range: r, valueRenderOption: "UNFORMATTED_VALUE" })),
              withRetry(() => rawSheets.spreadsheets.values.get({ spreadsheetId: extId, range: r, valueRenderOption: "FORMATTED_VALUE" })),
            ]);
            rangeData.set(r, { ok: true, unfmt: uResp?.data?.values?.[0]?.[0], fmt: fResp?.data?.values?.[0]?.[0] });
          } catch (singleErr) {
            rangeData.set(r, { ok: false, error: formatGoogleSheetAccessError_(singleErr, extId) });
          }
        }
      }
    }

    for (const t of tasks) {
      const cellRes = rangeData.get(t.range);
      const key = `${t.period.id}:${t.fType}`;
      if (!cellRes?.ok) resolvedValues.set(key, { ok: false, error: cellRes?.error || "Failed to read external sheet." });
      else {
        const parsed = parseExternalNumericValue(cellRes.unfmt, cellRes.fmt);
        resolvedValues.set(key, parsed.ok ? { ok: true, value: parsed.value } : { ok: false, error: parsed.error });
      }
    }
  }

  let checked = 0;
  let updated = 0;
  let errors = 0;
  const details = [];
  const nowIso = new Date().toISOString();
  const sysSession = { email: "cron:external-sheet-links", role: "Admin", isAdmin: true, isReadOnly: false };

  for (const period of linkedPeriods) {
    const cl = clientById.get(period.client_id);
    if (!cl) continue;
    const prevMeta = period.metadata && typeof period.metadata === "object" ? { ...period.metadata } : {};
    const prevLinks = prevMeta._externalLinks && typeof prevMeta._externalLinks === "object" ? { ...prevMeta._externalLinks } : {};
    const nextLinks = { ...prevLinks };
    let metaChanged = false;
    let newRev = null;
    let newDc = null;
    const pendingOkFields = [];

    try {
      for (const fType of ["revenue", "directCosts"]) {
        const key = `${period.id}:${fType}`;
        if (!resolvedValues.has(key)) continue;
        checked++;
        const res = resolvedValues.get(key);
        const prevCfg = prevLinks[fType];
        if (!res.ok) {
          errors++;
          nextLinks[fType] = { ...prevCfg, lastStatus: "error", lastError: res.error, lastCheckedAt: nowIso };
          metaChanged = true;
          details.push({ clientName: cl.client_name, jobUuid: period.job_id, retainerPeriodId: period.id, periodYm: period.period_ym, fieldType: fType, status: "error", error: res.error });
          continue;
        }
        const prevRaw = fType === "revenue" ? period.revenue : period.direct_costs;
        const prevVal = Number(prevRaw) || 0;
        const valChanged = prevRaw === null || prevRaw === undefined || Math.abs(res.value - Number(prevRaw)) > 0.005;
        const wasErrored = prevCfg.lastStatus === "error" || Boolean(prevCfg.lastError);
        const lastValChanged = prevCfg.lastValue == null || Math.abs(Number(prevCfg.lastValue) - res.value) > 0.005;

        nextLinks[fType] = { ...prevCfg, linked: true, lastValue: res.value, lastSyncedAt: nowIso, lastCheckedAt: nowIso, lastStatus: "ok", lastError: null };
        metaChanged = metaChanged || valChanged || wasErrored || lastValChanged;
        pendingOkFields.push({ fType, prevVal, value: res.value, willWrite: valChanged || forceWrite });

        if (valChanged || forceWrite) {
          if (fType === "revenue") newRev = res.value;
          else newDc = res.value;
        }
      }

      if (newRev !== null || newDc !== null) {
        const effectiveSheetId = cl.client_sheet_id || (cl.normalized_key ? `sb-client-${cl.normalized_key}` : `sb-client-${cl.id}`);
        await setRetainerPeriodOverride({ // multi-tenant-recalc-loop-ok
          sessionUser: sysSession,
          clientId: cl.id,
          clientSheetId: effectiveSheetId,
          clientName: cl.client_name,
          jobId: period.job_id,
          retainerSeriesId: period.retainer_series_id || "",
          periodYm: period.period_ym,
          monthlyRevenue: newRev,
          monthlyDirectCosts: newDc,
          resetToTier: false,
          unlockClosedMonths: true,
        });

        for (const item of pendingOkFields) {
          if (item.willWrite) {
            updated++;
            details.push({ clientName: cl.client_name, jobUuid: period.job_id, retainerPeriodId: period.id, periodYm: period.period_ym, fieldType: item.fType, status: "updated", previousValue: item.prevVal, value: item.value });
          }
        }

        if (metaChanged) {
          const { data: freshPeriod } = await sb
            .from("pulse_retainer_periods")
            .select("metadata")
            .eq("client_id", cl.id)
            .eq("id", period.id)
            .maybeSingle();
          const freshMeta = freshPeriod?.metadata && typeof freshPeriod.metadata === "object" ? freshPeriod.metadata : prevMeta;
          const { error: mErr } = await sb
            .from("pulse_retainer_periods")
            .update({ metadata: { ...freshMeta, _externalLinks: nextLinks } })
            .eq("client_id", cl.id)
            .eq("id", period.id);
          if (mErr) throw new Error(`Failed updating period external link metadata (${period.id}): ${mErr.message}`);
        }
      } else if (metaChanged) {
        const { error: mErr } = await sb
          .from("pulse_retainer_periods")
          .update({ metadata: { ...prevMeta, _externalLinks: nextLinks } })
          .eq("client_id", cl.id)
          .eq("id", period.id);
        if (mErr) throw new Error(`Failed updating period external link metadata (${period.id}): ${mErr.message}`);
        await invalidatePmaClientCache(cl.client_sheet_id, cl.master_sheet_id || null, ["jobs", "retainers", "views"]).catch(() => {});
      }
    } catch (periodErr) {
      errors++;
      const errMsg = sanitizeSpreadsheetTerms(periodErr?.message || String(periodErr));
      const errLinks = { ...prevLinks };
      const targetFields = pendingOkFields.length > 0
        ? pendingOkFields.filter((i) => i.willWrite).map((i) => i.fType)
        : Object.keys(prevLinks).filter((fk) => fk === "revenue" || fk === "directCosts");
      for (const fType of targetFields) {
        errLinks[fType] = {
          ...(prevLinks[fType] || {}),
          lastStatus: "error",
          lastError: errMsg,
          lastCheckedAt: nowIso,
        };
        details.push({
          clientName: cl.client_name,
          jobUuid: period.job_id,
          retainerPeriodId: period.id,
          periodYm: period.period_ym,
          fieldType: fType,
          status: "error",
          error: errMsg,
        });
      }
      await sb
        .from("pulse_retainer_periods")
        .update({ metadata: { ...prevMeta, _externalLinks: errLinks } })
        .eq("client_id", cl.id)
        .eq("id", period.id)
        .then(({ error: eErr }) => {
          if (eErr) console.warn(`[externalSheetPeriodLinks] Failed saving error status (${period.id}):`, eErr.message);
        })
        .catch(() => {});
      await invalidatePmaClientCache(cl.client_sheet_id, cl.master_sheet_id || null, ["jobs", "retainers", "views"]).catch(() => {});
    }
  }

  return { success: true, checked, updated, errors, details };
}

/**
 * Returns errored external sheet link entries on unified retainer periods for proactive alerts.
 */
export async function getExternalSheetPeriodLinkErrorsForClient(clientId) {
  if (!clientId) return [];
  const sb = getSupabaseAdmin();
  if (!sb) return [];
  const res = await fetchAllPagedRows((from, to) =>
    sb
      .from("pulse_retainer_periods")
      .select(PERIOD_SELECT_COLS)
      .eq("client_id", clientId)
      .not("metadata->_externalLinks", "is", null)
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (res?.error) {
    throw new Error(`external_sheet_period_sync_error query failed: ${res.error.message || res.error}`);
  }
  const out = [];
  for (const p of res?.data || []) {
    const links = p?.metadata?._externalLinks;
    if (!links || typeof links !== "object") continue;
    const tabTitle = String(p.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
    const ymLabel = formatYmShortLabel(p.period_ym);
    for (const fType of ["revenue", "directCosts"]) {
      const cfg = links[fType];
      if (cfg && cfg.lastStatus === "error" && cfg.lastError) {
        out.push({
          jobId: p.job_id,
          retainerPeriodId: p.id,
          periodYm: p.period_ym,
          tabName: tabTitle,
          rowNum: null,
          customerName: p.customer_name || "",
          jobName: `${p.job_name || "Retainer"} (${ymLabel})`,
          fieldType: fType,
          fieldLabel: fType === "revenue" ? "Revenue" : "Direct costs",
          sheetName: cfg.sheetName || "",
          cellRef: cfg.cellRef || "",
          spreadsheetUrl: cfg.spreadsheetUrl || "",
          lastError: cfg.lastError,
          lastValue: cfg.lastValue ?? (fType === "revenue" ? p.revenue : p.direct_costs) ?? 0,
          lastSyncedAt: cfg.lastSyncedAt || null,
          lastCheckedAt: cfg.lastCheckedAt || null,
        });
      }
    }
  }
  return out;
}
