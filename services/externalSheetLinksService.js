/**
 * ============================================================================
 * EXTERNAL GOOGLE SHEET LINKS SERVICE
 * ============================================================================
 * Links individual job Revenue (col AG) and Direct Costs (col AH) fields to
 * cells inside external Google Sheets accessed via the Pulse Service Account.
 *
 * Link metadata is stored on `pulse_jobs.extra_fields._externalLinks` as:
 * {
 *   revenue?: {
 *     spreadsheetId, spreadsheetUrl, sheetGid, sheetName, cellRef,
 *     lastValue, lastSyncedAt, lastCheckedAt, lastStatus, lastError, linkedBy, linkedAt
 *   },
 *   directCosts?: { ... }
 * }
 *
 * Resolved numeric values are persisted to `pulse_jobs` + virtual client grids
 * (`Confirmed`/`Pipeline`) and recalculated through the standard native engine.
 * ============================================================================
 */

import { waitUntil } from "@vercel/functions";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { getSheetsClient, getPrimaryRawGoogleClients, withRetry } from "./sheetsClient.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import {
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
  flushImmediateAndScheduleBackgroundClientRecomputes,
  markClientRecentDirectEdit,
  yieldIfInteractiveTrafficActive_,
} from "./masterEngineService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { extractCrmFieldMappingsFromTki, resolveCrmTabFieldLocks } from "../utils/crmSyncPermissions.js";
import {
  resolveAuthoritativeJobAnchor,
} from "./relationalJobsService.js";
import { invalidateClientRelationalFinancialsCache } from "./relationalFinancialsService.js";
import { applyExternalSheetJobUpdatesDirect } from "./relationalViewsService.js";
import { assertExternalCrmSpreadsheet } from "./googleSheetService.js";
import { hasForbiddenInternalPulseTabs } from "./googleSheetService.js";
import { isCrmDeal } from "../utils/helpers.js";
import { checkDirectCostsV2SchemaStatus, readJobCostingOptOut } from "./directCostsV2SchemaStatus.js";
import { resolveDirectCostsSettings } from "./calcEngine/wave10DirectCostsVersion.js";

export const SERVICE_ACCOUNT_EMAIL = "alert-triage-backend@automation-commander.iam.gserviceaccount.com";

const GOOGLE_SPREADSHEET_ID_RE = /^[a-zA-Z0-9_-]{20,100}$/;
const GID_RE = /^\d{1,15}$/;
const CELL_REF_RE = /^[A-Z]{1,3}[1-9][0-9]{0,6}$/;
const SHEET_ERROR_VALUES = new Set([
  "#REF!",
  "#N/A",
  "#VALUE!",
  "#NAME?",
  "#ERROR!",
  "#DIV/0!",
  "#NUM!",
  "#NULL!",
  "#CALC!",
  "#SPILL!",
]);

/**
 * Strictly parses and validates a Google Sheets HTTPS URL.
 */
export function parseGoogleSpreadsheetUrl(rawUrl) {
  const input = String(rawUrl || "").trim();
  if (!input) {
    return { ok: false, error: "Please enter a Google Sheet URL." };
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return { ok: false, error: "Invalid URL format. Paste a full https://docs.google.com/spreadsheets/d/... URL." };
  }
  if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "docs.google.com") {
    return { ok: false, error: "Only https://docs.google.com/spreadsheets URLs are allowed." };
  }
  const match = parsed.pathname.match(/^\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,100})(?:\/.*)?$/);
  if (!match || !GOOGLE_SPREADSHEET_ID_RE.test(match[1])) {
    return { ok: false, error: "Could not find a valid Google Spreadsheet ID in that URL." };
  }
  const spreadsheetId = match[1];
  let sheetGid = "";
  const hashGid = parsed.hash ? parsed.hash.match(/gid=(\d{1,15})/)?.[1] : "";
  const queryGid = parsed.searchParams.get("gid") || "";
  const candidateGid = String(hashGid || queryGid || "").trim();
  if (candidateGid && GID_RE.test(candidateGid)) {
    sheetGid = candidateGid;
  }
  const normalizedUrl = sheetGid
    ? `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${sheetGid}`
    : `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
  return { ok: true, spreadsheetId, sheetGid, normalizedUrl };
}

/**
 * Validates and normalizes single-cell A1 coordinates (e.g. "h14" -> "H14").
 */
export function normalizeCellRef(rawRef) {
  const cleaned = String(rawRef || "").trim().toUpperCase().replace(/\$/g, "");
  if (!cleaned) {
    return { ok: false, error: "Please enter a cell coordinate (for example, H14)." };
  }
  if (!CELL_REF_RE.test(cleaned)) {
    return { ok: false, error: "Invalid cell coordinate. Enter a single cell reference such as H14 or AG25." };
  }
  return { ok: true, cellRef: cleaned };
}

/**
 * Validates and normalizes an external spreadsheet tab name.
 */
export function normalizeSheetTabName(rawName) {
  const trimmed = String(rawName || "").trim();
  if (!trimmed) {
    return { ok: false, error: "Please select or enter a tab name." };
  }
  if (trimmed.length > 100 || /[\r\n\0]/.test(trimmed)) {
    return { ok: false, error: "Invalid tab name." };
  }
  return { ok: true, sheetName: trimmed };
}

/**
 * Builds an escaped A1 notation range such as `'My Tab'!H14`.
 */
export function buildQuotedA1Range(sheetName, cellRef) {
  const escaped = String(sheetName || "").replace(/'/g, "''");
  return `'${escaped}'!${cellRef}`;
}

/**
 * Parses an external cell's unformatted + formatted value into a finite 2-decimal number,
 * rejecting empty cells, booleans, formulas errors, or non-numeric strings.
 */
export function parseExternalNumericValue(unformattedVal, formattedVal) {
  const fStr = formattedVal !== undefined && formattedVal !== null ? String(formattedVal).trim() : "";
  const uStr = unformattedVal !== undefined && unformattedVal !== null ? String(unformattedVal).trim() : "";

  if (SHEET_ERROR_VALUES.has(fStr.toUpperCase()) || SHEET_ERROR_VALUES.has(uStr.toUpperCase())) {
    return { ok: false, error: `External cell contains a formula error (${fStr || uStr}).` };
  }
  if (typeof unformattedVal === "boolean") {
    return { ok: false, error: "External cell contains a boolean instead of a number." };
  }
  if (typeof unformattedVal === "number") {
    if (!Number.isFinite(unformattedVal)) {
      return { ok: false, error: "External cell value is not a finite number." };
    }
    return { ok: true, value: Math.round(unformattedVal * 100) / 100 };
  }

  const candidate = uStr || fStr;
  if (!candidate) {
    return { ok: false, error: "External cell is blank." };
  }

  let normalized = candidate;
  let negativeParens = false;
  if (/^\(.*\)$/.test(normalized)) {
    negativeParens = true;
    normalized = normalized.slice(1, -1).trim();
  }
  normalized = normalized.replace(/[£$€¥,\s]/g, "");
  if (!/^-?\d+(?:\.\d+)?$/.test(normalized)) {
    return { ok: false, error: "External cell value is not numeric." };
  }
  let parsed = parseFloat(normalized);
  if (negativeParens && parsed > 0) parsed = -parsed;
  if (!Number.isFinite(parsed)) {
    return { ok: false, error: "External cell value is not a valid number." };
  }
  return { ok: true, value: Math.round(parsed * 100) / 100 };
}

async function getExternalRawSheets_() {
  const { rawSheets } = getPrimaryRawGoogleClients();
  if (rawSheets) return rawSheets;
  await getSheetsClient();
  const after = getPrimaryRawGoogleClients().rawSheets;
  if (!after) throw new Error("Google Sheets service account client is not configured.");
  return after;
}

export function formatGoogleSheetAccessError_(err, spreadsheetId, { isSysAdmin = false } = {}) {
  const status = Number(err?.code || err?.status || err?.response?.status || 0);
  const rawMsg = String(err?.message || "");
  if (status === 403 || /permission|caller does not have/i.test(rawMsg)) {
    return isSysAdmin
      ? `Access denied to Google Sheet (${spreadsheetId}). Please share the sheet with ${SERVICE_ACCOUNT_EMAIL} (Viewer access).`
      : "Access denied to the external Google Sheet. Please check sharing permissions or contact your administrator.";
  }
  if (status === 404 || /requested entity was not found/i.test(rawMsg)) {
    return isSysAdmin
      ? `Google Sheet (${spreadsheetId}) was not found. Check the URL and ensure it is shared with ${SERVICE_ACCOUNT_EMAIL}.`
      : "The external Google Sheet could not be found. Please check the link or contact your administrator.";
  }
  if (/unable to parse range/i.test(rawMsg)) {
    return isSysAdmin
      ? "Tab name or cell coordinate was not found in the external Google Sheet."
      : "The selected worksheet or cell could not be found in the external Google Sheet.";
  }
  return isSysAdmin && rawMsg ? rawMsg : "Failed to read from the external Google Sheet.";
}

/**
 * Inspects an external Google Sheet and lists its tabs.
 */
export async function inspectExternalGoogleSheet({ spreadsheetUrl, isSysAdmin = false, sheets = null }) {
  const urlRes = parseGoogleSpreadsheetUrl(spreadsheetUrl);
  if (!urlRes.ok) {
    return { ok: false, error: urlRes.error };
  }
  try {
    const sheetsForCheck = sheets || (await getSheetsClient());
    await assertExternalCrmSpreadsheet(sheetsForCheck, urlRes.spreadsheetId);
  } catch (guardErr) {
    return {
      ok: false,
      error: isSysAdmin
        ? (guardErr?.message || "Access denied: Cannot inspect internal resource.")
        : "Access denied: This resource cannot be linked as an external source.",
    };
  }
  const rawSheets = await getExternalRawSheets_();
  try {
    const resp = await withRetry(() => rawSheets.spreadsheets.get({ spreadsheetId: urlRes.spreadsheetId, fields: "properties.title,sheets.properties(sheetId,title)" }));
    const title = String(resp?.data?.properties?.title || "").trim();
    const tabs = (resp?.data?.sheets || []).map((s) => ({ sheetId: s?.properties?.sheetId !== undefined ? String(s.properties.sheetId) : "", title: String(s?.properties?.title || "").trim() })).filter((t) => t.title);
    if (hasForbiddenInternalPulseTabs(tabs.map((t) => t.title))) {
      return { ok: false, error: isSysAdmin ? "Access denied: Cannot inspect or link an internal Pulse resource." : "Access denied: This resource cannot be linked as an external source." };
    }
    const gidMatch = urlRes.sheetGid ? tabs.find((t) => t.sheetId === urlRes.sheetGid) : null;
    const defaultTabName = gidMatch?.title || tabs[0]?.title || "";
    return { ok: true, spreadsheetId: urlRes.spreadsheetId, spreadsheetUrl: urlRes.normalizedUrl, sheetGid: urlRes.sheetGid, title, tabs, defaultTabName };
  } catch (err) {
    return { ok: false, error: formatGoogleSheetAccessError_(err, urlRes.spreadsheetId, { isSysAdmin }) };
  }
}

/**
 * Previews and validates a single numeric cell from an external Google Sheet.
 */
export async function previewExternalSheetCell({ spreadsheetUrl, sheetName, cellRef, isSysAdmin = false, sheets = null }) {
  const urlRes = parseGoogleSpreadsheetUrl(spreadsheetUrl);
  if (!urlRes.ok) return { ok: false, error: urlRes.error };
  const tabRes = normalizeSheetTabName(sheetName);
  if (!tabRes.ok) return { ok: false, error: tabRes.error };
  const cellRes = normalizeCellRef(cellRef);
  if (!cellRes.ok) return { ok: false, error: cellRes.error };

  try {
    const sheetsForCheck = sheets || (await getSheetsClient());
    await assertExternalCrmSpreadsheet(sheetsForCheck, urlRes.spreadsheetId);
  } catch (guardErr) {
    return {
      ok: false,
      error: isSysAdmin
        ? (guardErr?.message || "Access denied: Cannot inspect internal resource.")
        : "Access denied: This resource cannot be linked as an external source.",
    };
  }

  if (hasForbiddenInternalPulseTabs([tabRes.sheetName])) {
    return {
      ok: false,
      error: isSysAdmin
        ? "Access denied: Cannot inspect or link an internal Pulse resource."
        : "Access denied: This resource cannot be linked as an external source.",
    };
  }

  const a1Range = buildQuotedA1Range(tabRes.sheetName, cellRes.cellRef);
  const rawSheets = await getExternalRawSheets_();
  try {
    const [metaResp, unfmtResp, fmtResp] = await Promise.all([
      withRetry(() =>
        rawSheets.spreadsheets.get({
          spreadsheetId: urlRes.spreadsheetId,
          fields: "sheets.properties(title)",
        })
      ),
      withRetry(() =>
        rawSheets.spreadsheets.values.get({
          spreadsheetId: urlRes.spreadsheetId,
          range: a1Range,
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      ),
      withRetry(() =>
        rawSheets.spreadsheets.values.get({
          spreadsheetId: urlRes.spreadsheetId,
          range: a1Range,
          valueRenderOption: "FORMATTED_VALUE",
        })
      ),
    ]);
    const wbTabs = (metaResp?.data?.sheets || []).map((s) => s?.properties?.title || "").filter(Boolean);
    if (hasForbiddenInternalPulseTabs(wbTabs)) {
      return {
        ok: false,
        error: isSysAdmin
          ? "Access denied: Cannot inspect or link an internal Pulse resource."
          : "Access denied: This resource cannot be linked as an external source.",
      };
    }
    const unfmtVal = unfmtResp?.data?.values?.[0]?.[0];
    const fmtVal = fmtResp?.data?.values?.[0]?.[0];
    const parsed = parseExternalNumericValue(unfmtVal, fmtVal);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    return {
      ok: true,
      spreadsheetId: urlRes.spreadsheetId,
      spreadsheetUrl: urlRes.normalizedUrl,
      sheetGid: urlRes.sheetGid,
      sheetName: tabRes.sheetName,
      cellRef: cellRes.cellRef,
      numericValue: parsed.value,
      formattedValue: fmtVal !== undefined && fmtVal !== null ? String(fmtVal) : String(parsed.value),
    };
  } catch (err) {
    return {
      ok: false,
      error: formatGoogleSheetAccessError_(err, urlRes.spreadsheetId, { isSysAdmin }),
    };
  }
}

/**
 * Reads KeyInfo!I3 to check if "Revenue / direct costs external sheet linking" is set to "Yes".
 */
export async function isClientExternalSheetLinkingEnabled({
  clientId = null,
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  sheets = null,
} = {}) {
  try {
    if (clientId || clientName) {
      const tki = await loadTenantKeyInfo(clientId || clientName).catch(() => null);
      const val = tki?.external_sheet_linking;
      if (val !== undefined && val !== null && String(val).trim() !== "") {
        return String(val).trim().toLowerCase() === "yes" || val === true;
      }
    }
  } catch (_) { }

  if (clientSheetId) {
    try {
      const s = sheets || (await getSheetsClient());
      const resp = await withRetry(() =>
        s.spreadsheets.values.get({
          spreadsheetId: clientSheetId,
          range: "KeyInfo!I3",
          valueRenderOption: "FORMATTED_VALUE",
        })
      );
      const val = resp?.data?.values?.[0]?.[0];
      return String(val || "").trim().toLowerCase() === "yes";
    } catch (_) { }
  }
  return false;
}

/**
 * Loads all externally linked fields on `pulse_jobs` for a given client,
 * indexed by both `job.id` and `"Confirmed:43"` / `"Pipeline:12"`.
 */
export async function getExternalSheetLinksMapForClient(clientId) {
  const byJobId = Object.create(null);
  const byTabRow = Object.create(null);
  if (!clientId) return { byJobId, byTabRow };

  const sb = getSupabaseAdmin();
  if (!sb) return { byJobId, byTabRow };

  const data = [];
  const PAGE_SIZE = 1000;
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data: page, error } = await sb
      .from("pulse_jobs")
      .select("id, tab_type, sheet_row_num, extra_fields")
      .eq("client_id", clientId)
      .not("extra_fields->_externalLinks", "is", null)
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error || !Array.isArray(page)) {
      if (from === 0) return { byJobId, byTabRow };
      break;
    }
    data.push(...page);
    if (page.length < PAGE_SIZE) break;
  }

  for (const row of data) {
    const links = row?.extra_fields?._externalLinks;
    if (!links || typeof links !== "object") continue;
    const cleaned = {};
    if (links.revenue && typeof links.revenue === "object") cleaned.revenue = links.revenue;
    if (links.directCosts && typeof links.directCosts === "object") cleaned.directCosts = links.directCosts;
    if (links.directContractorCosts && typeof links.directContractorCosts === "object") cleaned.directContractorCosts = links.directContractorCosts;
    if (links.directPassthroughCosts && typeof links.directPassthroughCosts === "object") cleaned.directPassthroughCosts = links.directPassthroughCosts;
    if (!cleaned.revenue && !cleaned.directCosts && !cleaned.directContractorCosts && !cleaned.directPassthroughCosts) continue;

    if (row.id) byJobId[row.id] = cleaned;
    const tabTitle = String(row.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
    if (Number.isInteger(Number(row.sheet_row_num))) {
      byTabRow[`${tabTitle}:${Number(row.sheet_row_num)}`] = cleaned;
    }
  }
  return { byJobId, byTabRow };
}

/**
 * Loads `_externalLinks` for a single job row (matching `jobUuid` or `(tabName, rowNum)`).
 * @param {{ clientId?: string | null, jobUuid?: string | null, tabName?: string, rowNum?: number | string | null }} [opts]
 */
export async function getJobExternalSheetLinks({ clientId = undefined, jobUuid = null, tabName = "Confirmed", rowNum = null } = {}) {
  if (!clientId) return null;
  const sb = getSupabaseAdmin();
  if (!sb) return null;
  if (jobUuid) {
    const { data } = await sb
      .from("pulse_jobs")
      .select("extra_fields")
      .eq("client_id", clientId)
      .eq("id", jobUuid)
      .maybeSingle();
    return data?.extra_fields?._externalLinks || null;
  }
  const r = parseInt(String(rowNum || ""), 10);
  if (Number.isInteger(r) && r >= 2) {
    const tabType = String(tabName || "").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
    const { data } = await sb
      .from("pulse_jobs")
      .select("extra_fields")
      .eq("client_id", clientId)
      .eq("tab_type", tabType)
      .eq("sheet_row_num", r)
      .maybeSingle();
    return data?.extra_fields?._externalLinks || null;
  }
  return null;
}

/**
 * Sanitizes external link metadata for non-admin Pulse Portal clients
 * (omits spreadsheet IDs, URLs, tab names, and cell coordinates per Rule 13).
 */
export function sanitizeExternalLinksForPortal(links) {
  if (!links || typeof links !== "object") return null;
  const out = {};
  for (const fk of ["revenue", "directCosts", "directContractorCosts", "directPassthroughCosts"]) {
    if (links[fk] && typeof links[fk] === "object") {
      out[fk] = { linked: true, lastSyncedAt: links[fk].lastSyncedAt || null, lastStatus: links[fk].lastStatus || "ok" };
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

async function getPulseJobWave10Cols_(sb) {
  const v10 = await checkDirectCostsV2SchemaStatus({ supabase: sb }).catch(() => ({ jobsReady: false }));
  return v10?.jobsReady ? ", jc_contractor_costs, jc_external_costs, job_costing_opt_out" : "";
}

async function resolveTargetPulseJob_({ sb, sbCtx, jobUuid, tabName, rowNum }) {
  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
  const wave10Cols = await getPulseJobWave10Cols_(sb);
  const selectCols = `id, client_id, client_name, tab_type, sheet_row_num, customer_name, job_name, project_code, uneven_split, is_job_costing, revenue, direct_costs, extra_fields${wave10Cols}`;
  if (jobUuid) {
    const anchor = await resolveAuthoritativeJobAnchor({
      spreadsheetId: sbCtx.clientSheetId,
      clientName: sbCtx.clientName,
      jobUuid,
      expectedTabName: tabName,
      fallbackRowNum: rowNum || null,
    }).catch(() => null);
    const resolvedId = anchor?.resolved && anchor.jobUuid ? anchor.jobUuid : jobUuid;
    const { data, error } = await sb
      .from("pulse_jobs")
      .select(selectCols)
      .eq("id", resolvedId)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (error) throw new Error(`Failed loading job ${resolvedId}: ${error.message}`);
    if (data?.id) return data;
  }

  const parsedRow = parseInt(String(rowNum || ""), 10);
  if (Number.isInteger(parsedRow) && parsedRow >= 2) {
    const { data, error } = await sb
      .from("pulse_jobs")
      .select(selectCols)
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .eq("sheet_row_num", parsedRow)
      .maybeSingle();
    if (error) throw new Error(`Failed loading ${tabName} row ${parsedRow}: ${error.message}`);
    if (data?.id) return data;
  }
  return null;
}

async function invalidateClientAfterExternalSync_(
  sheets,
  ctx,
  dirtyTabs = ["Confirmed", "Pipeline"],
  { deferBridgeSync = true } = {}
) {
  await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, ctx.clientName).catch(() => { });
  invalidateMasterEngineCache(ctx.clientName, "client", [
    "Confirmed",
    "Pipeline",
    "ConfCalcs",
    "PipeCalcs",
    "Calcs",
    "Dashboard",
    "VAT",
    "Cash",
  ], { invalidateSheetContext: false });
  invalidateClientRelationalFinancialsCache(ctx.clientName);
  await invalidatePmaClientCache(
    ctx.clientSheetId,
    ctx.masterSheetId || null,
    ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
  ).catch(() => { });
  if (ctx?.clientName) {
    await markClientRecentDirectEdit(ctx.clientName).catch(() => {});
    const runBridgeSync_ = () =>
      import("./clientSheetBridgeService.js")
        .then(({ checkAndSyncClientSheetBridge }) =>
          checkAndSyncClientSheetBridge(ctx.clientName, {
            direction: "both",
            dirtyTabsHint: Array.isArray(dirtyTabs) && dirtyTabs.length > 0 ? dirtyTabs : ["Confirmed", "Pipeline"],
          })
        )
        .catch((err) => {
          console.warn(`[externalSheetLinks] Bridge sync warning (${ctx.clientName}):`, err?.message || err);
        });
    if (deferBridgeSync && typeof waitUntil === "function") {
      try {
        waitUntil(runBridgeSync_());
      } catch {
        await runBridgeSync_();
      }
    } else {
      await runBridgeSync_();
    }
  }
}

async function checkJobFieldIsCrmLocked_(ctx, job, fieldType) {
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
    const fieldKey =
      fieldType === "directContractorCosts" ? "directContractorCosts"
        : fieldType === "directPassthroughCosts" ? "directPassthroughCosts"
          : fieldType === "directCosts" ? "directCosts"
            : "revenue";
    const lockVal =
      fieldKey === "directContractorCosts"
        ? (lockedFields?.directContractorCosts ?? lockedFields?.contractorCosts ?? lockedFields?.directCosts)
        : fieldKey === "directPassthroughCosts"
          ? (lockedFields?.directPassthroughCosts ?? lockedFields?.directCosts)
          : lockedFields?.[fieldKey];
    return lockVal !== false;
  } catch {
    return false;
  }
}

/**
 * Links a job's Revenue (`revenue`) or Direct Costs (`directCosts`) cell to an
 * external Google Sheet cell, immediately pulls the value, updates the job and
 * recalculates downstream financial tabs.
 */
export async function linkJobFieldToExternalSheet({
  ctx,
  sheets = null,
  jobUuid = null,
  retainerPeriodId = null,
  periodYm = "",
  tabName = "Confirmed",
  rowNum = null,
  fieldType,
  spreadsheetUrl,
  sheetName,
  cellRef,
  userEmail = "",
  sessionUser = null,
}) {
  if (retainerPeriodId || String(periodYm || "").trim()) {
    const { linkRetainerPeriodFieldToExternalSheet } = await import("./externalSheetPeriodLinksService.js");
    return linkRetainerPeriodFieldToExternalSheet({
      ctx,
      sheets,
      jobUuid,
      retainerPeriodId,
      periodYm,
      tabName,
      fieldType,
      spreadsheetUrl,
      sheetName,
      cellRef,
      userEmail,
      sessionUser,
    });
  }
  if (!["revenue", "directCosts", "directContractorCosts", "directPassthroughCosts"].includes(fieldType)) {
    throw Object.assign(new Error("Invalid fieldType. Must be revenue, directCosts, directContractorCosts, or directPassthroughCosts."), { statusCode: 400 });
  }
  if (tabName !== "Confirmed" && tabName !== "Pipeline") {
    throw Object.assign(new Error("Invalid tabName. Must be Confirmed or Pipeline."), { statusCode: 400 });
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

  const job = await resolveTargetPulseJob_({ sb, sbCtx: ctx, jobUuid, tabName, rowNum });
  if (!job?.id) {
    throw Object.assign(new Error("Target job row could not be found."), { statusCode: 404 });
  }
  if (job.is_job_costing) {
    throw Object.assign(
      new Error("External sheet linking is only supported on standard jobs."),
      { statusCode: 400 }
    );
  }
  if (String(job.uneven_split || "").trim().toLowerCase().startsWith("[split]")) {
    throw Object.assign(
      new Error("External sheet linking is disabled on jobs with an uneven revenue split."),
      { statusCode: 400 }
    );
  }
  if (await checkJobFieldIsCrmLocked_(ctx, job, fieldType)) {
    throw Object.assign(
      new Error("External sheet linking is disabled on fields synced with your CRM."),
      { statusCode: 400 }
    );
  }

  const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const preview = await previewExternalSheetCell({ spreadsheetUrl, sheetName, cellRef, isSysAdmin, sheets: sheetsApi });
  if (!preview.ok) throw Object.assign(new Error(preview.error), { statusCode: 400 });

  const nowIso = new Date().toISOString();
  const prevExtra = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};
  const prevLinks = prevExtra._externalLinks && typeof prevExtra._externalLinks === "object" ? { ...prevExtra._externalLinks } : {};
  const linkObj = { spreadsheetId: preview.spreadsheetId, spreadsheetUrl: preview.spreadsheetUrl, sheetGid: preview.sheetGid || "", sheetName: preview.sheetName, cellRef: preview.cellRef, lastValue: preview.numericValue, lastSyncedAt: nowIso, lastCheckedAt: nowIso, lastStatus: "ok", lastError: null, linkedBy: String(userEmail || "").trim(), linkedAt: prevLinks[fieldType]?.linkedAt || nowIso };
  const nextLinks = { ...prevLinks, [fieldType]: linkObj };
  const nextExtra = { ...prevExtra, _externalLinks: nextLinks };
  const [v10SchemaForLink, linkTki] = await Promise.all([
    checkDirectCostsV2SchemaStatus({ supabase: sb }).catch(() => ({ jobsReady: false })),
    loadTenantKeyInfo(ctx.clientId).catch(() => null),
  ]);
  const linkDcCfg = resolveDirectCostsSettings(linkTki);
  const autoContr_ = (rev, pt = 0) => linkDcCfg.wave10Active && linkDcCfg.useDirectContractorCosts && linkDcCfg.jobCostingPct > 0 && !readJobCostingOptOut(job) ? Math.round(Math.max(0, (Number(rev) || 0) - Math.max(0, Number(pt) || 0)) * linkDcCfg.jobCostingPct * 100) / 100 : 0;
  const isSingleContrLink = fieldType === "directCosts" && linkDcCfg.wave10Active && linkDcCfg.useDirectContractorCosts && !linkDcCfg.useDirectPassthroughCosts;
  const isSinglePtLink = fieldType === "directCosts" && linkDcCfg.wave10Active && !linkDcCfg.useDirectContractorCosts && linkDcCfg.useDirectPassthroughCosts;
  const linkMetaPatch = { extra_fields: nextExtra };
  const singleDirectJobPatch = { jobId: job.id };
  if (fieldType === "directContractorCosts") {
    if (v10SchemaForLink?.jobsReady) linkMetaPatch.jc_contractor_costs = preview.numericValue;
    singleDirectJobPatch.jcContractorCosts = preview.numericValue;
    singleDirectJobPatch.directCosts = Math.round((preview.numericValue + (Number(job.jc_external_costs) || 0)) * 100) / 100;
  } else if (fieldType === "directPassthroughCosts") {
    if (v10SchemaForLink?.jobsReady) linkMetaPatch.jc_external_costs = preview.numericValue;
    singleDirectJobPatch.jcExternalCosts = preview.numericValue;
    const siblingContr = job.jc_contractor_costs !== null && job.jc_contractor_costs !== undefined ? Number(job.jc_contractor_costs) || 0 : autoContr_(job.revenue, preview.numericValue);
    singleDirectJobPatch.directCosts = Math.round((siblingContr + preview.numericValue) * 100) / 100;
  } else if (fieldType === "directCosts") {
    singleDirectJobPatch.directCosts = preview.numericValue;
    if (isSingleContrLink) {
      if (v10SchemaForLink?.jobsReady) linkMetaPatch.jc_contractor_costs = preview.numericValue;
      singleDirectJobPatch.jcContractorCosts = preview.numericValue;
    } else if (isSinglePtLink) {
      if (v10SchemaForLink?.jobsReady) linkMetaPatch.jc_external_costs = preview.numericValue;
      singleDirectJobPatch.jcExternalCosts = preview.numericValue;
    }
  } else {
    singleDirectJobPatch[fieldType] = preview.numericValue;
    if (fieldType === "revenue" && (job.jc_contractor_costs === null || job.jc_contractor_costs === undefined) && linkDcCfg.wave10Active && linkDcCfg.useDirectContractorCosts && linkDcCfg.jobCostingPct > 0 && !readJobCostingOptOut(job)) {
      singleDirectJobPatch.directCosts = Math.round((autoContr_(preview.numericValue, job.jc_external_costs) + (Number(job.jc_external_costs) || 0)) * 100) / 100;
    }
  }
  const { error: upErr } = await sb.from("pulse_jobs").update(linkMetaPatch).eq("id", job.id).eq("client_id", ctx.clientId);
  if (upErr) throw new Error(`Failed saving external link metadata: ${upErr.message}`);
  const resolvedTab = String(job.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
  const targetCol = fieldType === "revenue" ? "AG"
    : (fieldType === "directContractorCosts" || isSingleContrLink) ? "K"
      : (fieldType === "directPassthroughCosts" || isSinglePtLink) ? "Q"
        : "AH";
  const directRes = await applyExternalSheetJobUpdatesDirect({ clientSheetId: ctx.clientSheetId, clientName: ctx.clientName, jobUpdates: [singleDirectJobPatch] });
  if (directRes?.handled) {
    invalidateMasterEngineCache(ctx.clientName, "client", ["Confirmed", "Pipeline", "ConfCalcs", "PipeCalcs", "Calcs", "Dashboard", "VAT", "Cash"], { invalidateSheetContext: false });
    invalidateClientRelationalFinancialsCache(ctx.clientName);
    await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId || null, ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]).catch(() => { });
  } else if (Number.isInteger(Number(job.sheet_row_num)) && Number(job.sheet_row_num) >= 2 && ctx.clientSheetId && !String(ctx.clientSheetId).startsWith("sb-")) {
    await withRetry(() => sheetsApi.spreadsheets.values.update({ spreadsheetId: ctx.clientSheetId, range: `${resolvedTab}!${targetCol}${job.sheet_row_num}`, valueInputOption: "USER_ENTERED", requestBody: { values: [[preview.numericValue]] } }));
    await invalidateClientAfterExternalSync_(sheetsApi, ctx, [resolvedTab]);
  }

  return {
    success: true,
    jobUuid: job.id,
    tabName: resolvedTab,
    rowNum: job.sheet_row_num,
    fieldType,
    value: preview.numericValue,
    ...(fieldType === "directContractorCosts" || isSingleContrLink ? { directContractorCosts: preview.numericValue } : {}),
    ...(fieldType === "directPassthroughCosts" || isSinglePtLink ? { directPassthroughCosts: preview.numericValue } : {}),
    link: linkObj,
    externalSheetLinks: nextLinks,
  };
}

/**
 * Removes external sheet link(s) from a single job row or a batch of job UUIDs,
 * preserving the existing numeric revenue and direct cost amounts.
 */
export async function unlinkJobExternalSheetField({
  ctx,
  sheets = null,
  jobUuid = null,
  jobUuids = null,
  retainerPeriodId = null,
  periodYm = "",
  tabName = "Confirmed",
  rowNum = null,
  fieldType = "all",
}) {
  if (retainerPeriodId || String(periodYm || "").trim()) {
    const { unlinkRetainerPeriodExternalSheetField } = await import("./externalSheetPeriodLinksService.js");
    return unlinkRetainerPeriodExternalSheetField({
      ctx,
      jobUuid,
      retainerPeriodId,
      periodYm,
      fieldType,
    });
  }
  if (!["all", "revenue", "directCosts", "directContractorCosts", "directPassthroughCosts"].includes(fieldType)) {
    throw Object.assign(new Error("Invalid fieldType."), { statusCode: 400 });
  }
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");
  const sheetsApi = sheets || (await getSheetsClient());

  let targetJobs = [];
  if (Array.isArray(jobUuids) && jobUuids.length > 0) {
    const cleanIds = jobUuids.map((id) => String(id || "").trim()).filter(Boolean).slice(0, 120);
    const { data, error } = await sb
      .from("pulse_jobs")
      .select("id, client_id, tab_type, sheet_row_num, extra_fields")
      .eq("client_id", ctx.clientId)
      .in("id", cleanIds);
    if (error) throw new Error(`Failed loading jobs to unlink: ${error.message}`);
    targetJobs = data || [];
  } else {
    const one = await resolveTargetPulseJob_({ sb, sbCtx: ctx, jobUuid, tabName, rowNum });
    if (!one?.id) {
      throw Object.assign(new Error("Target job row could not be found."), { statusCode: 404 });
    }
    targetJobs = [one];
  }

  let updatedCount = 0;
  let lastNextLinks = null;

  for (const job of targetJobs) {
    const prevExtra = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};
    const prevLinks = prevExtra._externalLinks && typeof prevExtra._externalLinks === "object"
      ? { ...prevExtra._externalLinks }
      : null;
    if (!prevLinks) continue;

    const nextLinks = { ...prevLinks };
    if (fieldType === "all" || fieldType === "revenue") delete nextLinks.revenue;
    if (fieldType === "all" || fieldType === "directCosts") delete nextLinks.directCosts;
    if (fieldType === "all" || fieldType === "directContractorCosts") delete nextLinks.directContractorCosts;
    if (fieldType === "all" || fieldType === "directPassthroughCosts") delete nextLinks.directPassthroughCosts;

    const nextExtra = { ...prevExtra };
    if (nextLinks.revenue || nextLinks.directCosts || nextLinks.directContractorCosts || nextLinks.directPassthroughCosts) {
      nextExtra._externalLinks = nextLinks;
      lastNextLinks = nextLinks;
    } else {
      delete nextExtra._externalLinks;
      lastNextLinks = null;
    }

    const { error: upErr } = await sb
      .from("pulse_jobs")
      .update({ extra_fields: nextExtra })
      .eq("id", job.id)
      .eq("client_id", ctx.clientId);
    if (upErr) throw new Error(`Failed removing external link: ${upErr.message}`);
    updatedCount++;
  }

  if (updatedCount > 0) {
    await invalidatePmaClientCache(
      ctx.clientSheetId,
      ctx.masterSheetId || null,
      ["jobs", "views"]
    ).catch(() => { });
    invalidateMasterEngineCache(ctx.clientName, "client", ["Confirmed", "Pipeline"], { invalidateSheetContext: false });
  }

  return {
    success: true,
    unlinkedCount: updatedCount,
    jobUuid: targetJobs[0]?.id || jobUuid || null,
    externalSheetLinks: lastNextLinks,
  };
}

/**
 * Immediately re-syncs all linked fields on a single job (or specific fieldType).
 */
export async function syncSingleJobExternalLinks({
  ctx,
  sheets = null,
  jobUuid = null,
  retainerPeriodId = null,
  periodYm = "",
  tabName = "Confirmed",
  rowNum = null,
  fieldType = "all",
}) {
  if (retainerPeriodId || String(periodYm || "").trim()) {
    const { syncSingleRetainerPeriodExternalLinks } = await import("./externalSheetPeriodLinksService.js");
    return syncSingleRetainerPeriodExternalLinks({
      ctx,
      sheets,
      jobUuid,
      retainerPeriodId,
      periodYm,
      fieldType,
    });
  }
  const sb = getSupabaseAdmin();
  const safeCtx = {
    ...ctx,
    clientSheetId: ctx?.clientSheetId ? unwrapSheetId(ctx.clientSheetId) : "",
    masterSheetId: ctx?.masterSheetId ? unwrapSheetId(ctx.masterSheetId) : "",
  };
  const preJob = await resolveTargetPulseJob_({ sb, sbCtx: safeCtx, jobUuid, tabName, rowNum });
  if (!preJob?.id) {
    throw Object.assign(new Error("Target job row could not be found."), { statusCode: 404 });
  }
  const res = await syncAllExternalSheetLinks({
    clientName: safeCtx.clientName,
    jobUuid: preJob.id,
    fieldType,
    sheets,
    forceWrite: true,
  });
  const updatedJob = await resolveTargetPulseJob_({ sb, sbCtx: safeCtx, jobUuid: preJob.id, tabName, rowNum: preJob.sheet_row_num });
  const links = updatedJob?.extra_fields?._externalLinks || null;
  return {
    ...res,
    jobUuid: updatedJob?.id || preJob.id,
    rowNum: updatedJob?.sheet_row_num || preJob.sheet_row_num,
    revenue: updatedJob?.revenue,
    directCosts: updatedJob?.direct_costs,
    directContractorCosts: updatedJob?.jc_contractor_costs ?? null,
    directPassthroughCosts: updatedJob?.jc_external_costs ?? null,
    externalSheetLinks: links,
  };
}

/**
 * Syncs all externally linked job Revenue & Direct Cost cells across active clients
 * (or scoped to one client / job). Designed for hourly cron execution and manual Sync Now.
 *
 * Groups ranges by external spreadsheetId, preserves last synced amounts on error,
 * updates `lastStatus` / `lastError` on `_externalLinks`, and triggers recalculation + cache invalidation
 * for any client whose job amounts changed.
 */
export async function syncAllExternalSheetLinks({
  clientName = null,
  jobUuid = null,
  fieldType = "all",
  sheets = null,
  forceWrite = false,
} = {}) {
  const sb = getSupabaseAdmin();
  if (!sb) return { success: true, checked: 0, updated: 0, errors: 0, details: [] };

  const v10Schema = await checkDirectCostsV2SchemaStatus({ supabase: sb }).catch(() => ({ jobsReady: false }));
  const syncSelectCols = `id, client_id, client_name, tab_type, sheet_row_num, customer_name, job_name, project_code, uneven_split, is_job_costing, revenue, direct_costs, extra_fields${v10Schema?.jobsReady ? ", jc_contractor_costs, jc_external_costs, job_costing_opt_out" : ""}`;
  const linkedJobs = [];
  const PAGE_SIZE = 1000;
  for (let from = 0; ; from += PAGE_SIZE) {
    let query = sb
      .from("pulse_jobs")
      .select(syncSelectCols)
      .not("extra_fields->_externalLinks", "is", null);
    if (clientName) query = query.eq("client_name", clientName);
    if (jobUuid) query = query.eq("id", jobUuid);
    const { data: page, error: jobsErr } = await query
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (jobsErr) throw new Error(`Failed loading externally linked jobs: ${jobsErr.message}`);
    if (Array.isArray(page) && page.length > 0) linkedJobs.push(...page);
    if (!Array.isArray(page) || page.length < PAGE_SIZE) break;
  }
  if (!Array.isArray(linkedJobs) || linkedJobs.length === 0) {
    if (!jobUuid) {
      const { syncAllExternalSheetPeriodLinks } = await import("./externalSheetPeriodLinksService.js");
      return syncAllExternalSheetPeriodLinks({ clientName, fieldType, sheets, forceWrite });
    }
    return { success: true, checked: 0, updated: 0, errors: 0, details: [] };
  }

  const clientIds = Array.from(new Set(linkedJobs.map((j) => j.client_id).filter(Boolean)));
  const { data: clientRows } = await sb
    .from("clients")
    .select("id, client_name, status, client_sheet_id, master_sheet_id, recon_sheet_id, normalized_key")
    .in("id", clientIds);

  const clientById = new Map((clientRows || []).map((c) => [c.id, c]));
  const sheetsApi = sheets || (await getSheetsClient());
  const rawSheets = await getExternalRawSheets_();

  const enabledCache = new Map();
  const dcCfgCache = new Map();
  const getDcCfgForClient_ = async (cId) => {
    if (!cId) return { wave10Active: false, jobCostingPct: 0 };
    if (!dcCfgCache.has(cId)) dcCfgCache.set(cId, resolveDirectCostsSettings(await loadTenantKeyInfo(cId).catch(() => null)));
    return dcCfgCache.get(cId);
  };
  const isEnabledForClient_ = async (cl) => {
    if (!cl) return false;
    const statusLower = String(cl.status || "").trim().toLowerCase();
    if (["archived", "retired", "setup"].includes(statusLower)) return false;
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

  // Build fetch tasks grouped by external spreadsheetId
  const byExternalSpreadsheet = new Map();
  const skipped = [];
  const resolvedValues = new Map(); // `${job.id}:${fieldType}` -> { ok, value, error }

  for (const job of linkedJobs) {
    const cl = clientById.get(job.client_id);
    if (!(await isEnabledForClient_(cl))) {
      skipped.push(job.id);
      continue;
    }
    const links = job.extra_fields?._externalLinks;
    if (!links || typeof links !== "object") continue;

    const isJobCosting = Boolean(job.is_job_costing);
    const hasSplitSchedule = /^\[split\]/i.test(String(job.uneven_split || "").trim());

    for (const fType of ["revenue", "directCosts", "directContractorCosts", "directPassthroughCosts"]) {
      if (fieldType !== "all" && fieldType !== fType) continue;
      const cfg = links[fType];
      if (!cfg || !cfg.spreadsheetId || !cfg.sheetName || !cfg.cellRef) continue;
      if (!GOOGLE_SPREADSHEET_ID_RE.test(String(cfg.spreadsheetId)) || !CELL_REF_RE.test(String(cfg.cellRef).toUpperCase())) {
        continue;
      }
      if (isJobCosting) {
        resolvedValues.set(`${job.id}:${fType}`, {
          ok: false,
          error: "Skipped: Job is using Job Costing; external link updates are disabled.",
        });
        continue;
      }
      if (hasSplitSchedule) {
        resolvedValues.set(`${job.id}:${fType}`, {
          ok: false,
          error: "Skipped: Job has an uneven/closed-month split schedule; external link updates are disabled.",
        });
        continue;
      }
      const isCrmLocked = await checkJobFieldIsCrmLocked_(
        {
          clientId: cl.id,
          clientName: cl.client_name,
          clientSheetId: cl.client_sheet_id,
          masterSheetId: cl.master_sheet_id,
        },
        job,
        fType
      ).catch(() => false);
      if (isCrmLocked) {
        resolvedValues.set(`${job.id}:${fType}`, {
          ok: false,
          error: "Skipped: Field is managed by CRM sync.",
        });
        continue;
      }
      const range = buildQuotedA1Range(cfg.sheetName, String(cfg.cellRef).toUpperCase());
      if (!byExternalSpreadsheet.has(cfg.spreadsheetId)) {
        byExternalSpreadsheet.set(cfg.spreadsheetId, []);
      }
      byExternalSpreadsheet.get(cfg.spreadsheetId).push({
        job,
        client: cl,
        fieldType: fType,
        cfg,
        range,
      });
    }
  }

  // Batch fetch each external spreadsheet (with per-range fallback on error)

  for (const [extId, tasks] of byExternalSpreadsheet.entries()) {
    await yieldIfInteractiveTrafficActive_();
    const uniqueRanges = Array.from(new Set(tasks.map((t) => t.range)));
    const rangeData = new Map();
    let batchFailed = false;

    try {
      await assertExternalCrmSpreadsheet(sheetsApi, extId);
      const wbMeta = await withRetry(() =>
        rawSheets.spreadsheets.get({
          spreadsheetId: extId,
          fields: "sheets.properties(title)",
        })
      );
      const wbTabs = (wbMeta?.data?.sheets || []).map((s) => s?.properties?.title || "").filter(Boolean);
      if (hasForbiddenInternalPulseTabs(wbTabs)) {
        throw new Error("Access denied: Cannot inspect or link an internal Pulse resource.");
      }
    } catch (_) {
      for (const t of tasks) {
        resolvedValues.set(`${t.job.id}:${t.fieldType}`, {
          ok: false,
          error: "Access denied: This resource cannot be linked as an external source.",
        });
      }
      continue;
    }

    try {
      const [unfmtBatch, fmtBatch] = await Promise.all([
        withRetry(() =>
          rawSheets.spreadsheets.values.batchGet({
            spreadsheetId: extId,
            ranges: uniqueRanges,
            valueRenderOption: "UNFORMATTED_VALUE",
          })
        ),
        withRetry(() =>
          rawSheets.spreadsheets.values.batchGet({
            spreadsheetId: extId,
            ranges: uniqueRanges,
            valueRenderOption: "FORMATTED_VALUE",
          })
        ),
      ]);
      const uList = unfmtBatch?.data?.valueRanges || [];
      const fList = fmtBatch?.data?.valueRanges || [];
      for (let i = 0; i < uniqueRanges.length; i++) {
        rangeData.set(uniqueRanges[i], {
          ok: true,
          unfmt: uList[i]?.values?.[0]?.[0],
          fmt: fList[i]?.values?.[0]?.[0],
        });
      }
    } catch (batchErr) {
      batchFailed = true;
      const status = Number(batchErr?.code || batchErr?.status || batchErr?.response?.status || 0);
      if (status === 403 || status === 404) {
        const msg = formatGoogleSheetAccessError_(batchErr, extId);
        for (const r of uniqueRanges) {
          rangeData.set(r, { ok: false, error: msg });
        }
      } else {
        // Fallback per-range so a single renamed tab doesn't break other tabs in the same sheet
        for (const r of uniqueRanges) {
          try {
            const [uResp, fResp] = await Promise.all([
              withRetry(() =>
                rawSheets.spreadsheets.values.get({
                  spreadsheetId: extId,
                  range: r,
                  valueRenderOption: "UNFORMATTED_VALUE",
                })
              ),
              withRetry(() =>
                rawSheets.spreadsheets.values.get({
                  spreadsheetId: extId,
                  range: r,
                  valueRenderOption: "FORMATTED_VALUE",
                })
              ),
            ]);
            rangeData.set(r, {
              ok: true,
              unfmt: uResp?.data?.values?.[0]?.[0],
              fmt: fResp?.data?.values?.[0]?.[0],
            });
          } catch (singleErr) {
            rangeData.set(r, {
              ok: false,
              error: formatGoogleSheetAccessError_(singleErr, extId),
            });
          }
        }
      }
    }

    for (const t of tasks) {
      const cellRes = rangeData.get(t.range);
      const key = `${t.job.id}:${t.fieldType}`;
      if (!cellRes?.ok) {
        resolvedValues.set(key, { ok: false, error: cellRes?.error || "Failed to read external sheet." });
      } else {
        const parsed = parseExternalNumericValue(cellRes.unfmt, cellRes.fmt);
        resolvedValues.set(key, parsed.ok ? { ok: true, value: parsed.value } : { ok: false, error: parsed.error });
      }
    }
    void batchFailed;
  }

  // Persist link statuses + apply value updates per job
  let checked = 0;
  let updated = 0;
  let errors = 0;
  const details = [];
  const dirtyValueClients = new Map();
  const dirtyMetaClients = new Map();
  const pendingValueUpdatesByClient = new Map();
  const nowIso = new Date().toISOString();

  for (const job of linkedJobs) {
    if (skipped.includes(job.id)) continue;
    const cl = clientById.get(job.client_id);
    if (!cl) continue;

    const prevExtra = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};
    const prevLinks = prevExtra._externalLinks && typeof prevExtra._externalLinks === "object"
      ? { ...prevExtra._externalLinks }
      : {};
    const nextLinks = { ...prevLinks };
    let metaChanged = false;
    const cellUpdates = [];
    const directJobPatch = { jobId: job.id };
    let hasDirectPatch = false;
    const resolvedTab = String(job.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";

    for (const fType of ["revenue", "directCosts", "directContractorCosts", "directPassthroughCosts"]) {
      const key = `${job.id}:${fType}`;
      if (!resolvedValues.has(key)) continue;
      checked++;
      const res = resolvedValues.get(key);
      const prevCfg = prevLinks[fType];

      if (!res.ok) {
        errors++;
        nextLinks[fType] = {
          ...prevCfg,
          lastStatus: "error",
          lastError: res.error,
          lastCheckedAt: nowIso,
        };
        metaChanged = true;
        details.push({
          clientName: cl.client_name,
          jobUuid: job.id,
          fieldType: fType,
          status: "error",
          error: res.error,
        });
        continue;
      }

      const prevJobRaw =
        fType === "revenue" ? job.revenue
          : fType === "directContractorCosts" ? job.jc_contractor_costs
            : fType === "directPassthroughCosts" ? job.jc_external_costs
              : job.direct_costs;
      const prevJobVal = Number(prevJobRaw) || 0;
      const valChanged =
        prevJobRaw === null ||
        prevJobRaw === undefined ||
        Math.abs(res.value - Number(prevJobRaw)) > 0.005;
      const wasErrored = prevCfg.lastStatus === "error" || Boolean(prevCfg.lastError);
      const lastValChanged = prevCfg.lastValue === undefined || prevCfg.lastValue === null || Math.abs(Number(prevCfg.lastValue) - res.value) > 0.005;

      nextLinks[fType] = {
        ...prevCfg,
        lastValue: res.value,
        lastSyncedAt: nowIso,
        lastCheckedAt: nowIso,
        lastStatus: "ok",
        lastError: null,
      };
      metaChanged = metaChanged || valChanged || wasErrored || lastValChanged;

      if (valChanged || forceWrite) {
        const cDcForDirect = fType === "directCosts" ? await getDcCfgForClient_(cl.id) : null;
        const isSingleContr = Boolean(cDcForDirect?.wave10Active && cDcForDirect.useDirectContractorCosts && !cDcForDirect.useDirectPassthroughCosts);
        const isSinglePt = Boolean(cDcForDirect?.wave10Active && !cDcForDirect.useDirectContractorCosts && cDcForDirect.useDirectPassthroughCosts);
        const colLetter = fType === "revenue" ? "AG"
          : (fType === "directContractorCosts" || isSingleContr) ? "K"
            : (fType === "directPassthroughCosts" || isSinglePt) ? "Q"
              : "AH";
        if (Number.isInteger(Number(job.sheet_row_num)) && Number(job.sheet_row_num) >= 2) {
          cellUpdates.push({
            range: `${resolvedTab}!${colLetter}${job.sheet_row_num}`,
            values: [[res.value]],
          });
        }
        if (fType === "directContractorCosts") {
          directJobPatch.jc_contractor_costs = res.value;
          directJobPatch.jcContractorCosts = res.value;
          const siblingPt = directJobPatch.jc_external_costs !== undefined ? directJobPatch.jc_external_costs : Number(job.jc_external_costs) || 0;
          directJobPatch.directCosts = Math.round((res.value + siblingPt) * 100) / 100;
        } else if (fType === "directPassthroughCosts") {
          directJobPatch.jc_external_costs = res.value;
          directJobPatch.jcExternalCosts = res.value;
          let siblingContr = directJobPatch.jc_contractor_costs !== undefined ? directJobPatch.jc_contractor_costs : (job.jc_contractor_costs !== null && job.jc_contractor_costs !== undefined ? Number(job.jc_contractor_costs) || 0 : 0);
          if (directJobPatch.jc_contractor_costs === undefined && (job.jc_contractor_costs === null || job.jc_contractor_costs === undefined)) {
            const cDc = await getDcCfgForClient_(cl.id);
            if (cDc.wave10Active && cDc.useDirectContractorCosts && cDc.jobCostingPct > 0 && !readJobCostingOptOut(job)) {
              const effRev = directJobPatch.revenue !== undefined ? directJobPatch.revenue : Number(job.revenue) || 0;
              siblingContr = Math.round(Math.max(0, effRev - Math.max(0, Number(res.value) || 0)) * cDc.jobCostingPct * 100) / 100;
            }
          }
          directJobPatch.directCosts = Math.round((siblingContr + res.value) * 100) / 100;
        } else if (fType === "directCosts") {
          directJobPatch.directCosts = res.value;
          if (isSingleContr) {
            directJobPatch.jc_contractor_costs = res.value;
            directJobPatch.jcContractorCosts = res.value;
          } else if (isSinglePt) {
            directJobPatch.jc_external_costs = res.value;
            directJobPatch.jcExternalCosts = res.value;
          }
        } else {
          directJobPatch[fType] = res.value;
          if (fType === "revenue" && directJobPatch.jc_contractor_costs === undefined && (job.jc_contractor_costs === null || job.jc_contractor_costs === undefined)) {
            const cDc = await getDcCfgForClient_(cl.id);
            if (cDc.wave10Active && cDc.useDirectContractorCosts && cDc.jobCostingPct > 0 && !readJobCostingOptOut(job)) {
              const siblingPt = directJobPatch.jc_external_costs !== undefined ? directJobPatch.jc_external_costs : Number(job.jc_external_costs) || 0;
              directJobPatch.directCosts = Math.round((Math.round(Math.max(0, (Number(res.value) || 0) - Math.max(0, siblingPt)) * cDc.jobCostingPct * 100) / 100 + siblingPt) * 100) / 100;
            }
          }
        }
        hasDirectPatch = true;
        updated++;
        details.push({ clientName: cl.client_name, jobUuid: job.id, fieldType: fType, status: "updated", previousValue: prevJobVal, value: res.value });
      } else if (wasErrored) {
        details.push({ clientName: cl.client_name, jobUuid: job.id, fieldType: fType, status: "recovered", value: res.value });
      }
    }

    const hasWave10BucketPatch = Boolean(
      v10Schema?.jobsReady &&
      (directJobPatch.jc_contractor_costs !== undefined || directJobPatch.jc_external_costs !== undefined)
    );
    if (metaChanged || hasWave10BucketPatch) {
      const jobUpdatePayload = {};
      if (metaChanged) jobUpdatePayload.extra_fields = { ...prevExtra, _externalLinks: nextLinks };
      if (v10Schema?.jobsReady && directJobPatch.jc_contractor_costs !== undefined) {
        jobUpdatePayload.jc_contractor_costs = directJobPatch.jc_contractor_costs;
      }
      if (v10Schema?.jobsReady && directJobPatch.jc_external_costs !== undefined) {
        jobUpdatePayload.jc_external_costs = directJobPatch.jc_external_costs;
      }
      const { error: jobMetaErr } = await sb
        .from("pulse_jobs")
        .update(jobUpdatePayload)
        .eq("id", job.id)
        .eq("client_id", cl.id);
      if (jobMetaErr) {
        throw new Error(`Failed updating external link metadata on job ${job.id}: ${jobMetaErr.message}`);
      }
      if (metaChanged) dirtyMetaClients.set(cl.id, cl);
    }

    const effectiveClientSheetId =
      cl.client_sheet_id ||
      (cl.normalized_key
        ? `sb-client-${cl.normalized_key}`
        : `sb-client-${cl.id}`);
    if (hasDirectPatch || (cellUpdates.length > 0 && cl.client_sheet_id)) {
      if (!pendingValueUpdatesByClient.has(cl.id)) {
        pendingValueUpdatesByClient.set(cl.id, { cl, effectiveClientSheetId, jobUpdates: [], cellUpdates: [] });
      }
      const bucket = pendingValueUpdatesByClient.get(cl.id);
      if (hasDirectPatch) bucket.jobUpdates.push(directJobPatch);
      if (cellUpdates.length > 0) bucket.cellUpdates.push(...cellUpdates);
    }
  }

  for (const bucket of pendingValueUpdatesByClient.values()) {
    const { cl, effectiveClientSheetId, jobUpdates, cellUpdates } = bucket;
    const directRes = jobUpdates.length > 0 && effectiveClientSheetId
      ? await applyExternalSheetJobUpdatesDirect({
        clientSheetId: effectiveClientSheetId,
        clientName: cl.client_name,
        jobUpdates,
      })
      : { handled: false };

    if (directRes?.handled) {
      invalidateMasterEngineCache(
        cl.client_name,
        "client",
        ["Confirmed", "Pipeline", "ConfCalcs", "PipeCalcs", "Calcs", "Dashboard", "VAT", "Cash"],
        { invalidateSheetContext: false }
      );
      invalidateClientRelationalFinancialsCache(cl.client_name);
      await invalidatePmaClientCache(
        effectiveClientSheetId,
        cl.master_sheet_id || null,
        ["jobs", "invoices", "outgoings", "retainers", "cash", "views"]
      ).catch(() => { });
      dirtyMetaClients.delete(cl.id);
    } else if (cellUpdates.length > 0 && cl.client_sheet_id && !String(cl.client_sheet_id).startsWith("sb-")) {
      await withRetry(() =>
        sheetsApi.spreadsheets.values.batchUpdate({
          spreadsheetId: cl.client_sheet_id,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: cellUpdates,
          },
        })
      );
      dirtyValueClients.set(cl.id, cl);
    }
  }

  for (const cl of dirtyValueClients.values()) {
    await yieldIfInteractiveTrafficActive_();
    const ctx = await resolveSupabaseSheetContext({ spreadsheetId: cl.client_sheet_id, clientName: cl.client_name }).catch(() => ({
      clientId: cl.id,
      clientName: cl.client_name,
      clientSheetId: cl.client_sheet_id,
      masterSheetId: cl.master_sheet_id,
    }));
    await invalidateClientAfterExternalSync_(sheetsApi, ctx);
  }

  for (const [cid, cl] of dirtyMetaClients.entries()) {
    if (dirtyValueClients.has(cid)) continue;
    await invalidatePmaClientCache(cl.client_sheet_id, cl.master_sheet_id || null, ["jobs", "views"]).catch(() => { });
    invalidateMasterEngineCache(cl.client_name, "client", ["Confirmed", "Pipeline"], { invalidateSheetContext: false });
  }

  if (!jobUuid) {
    try {
      const { syncAllExternalSheetPeriodLinks } = await import("./externalSheetPeriodLinksService.js");
      const perRes = await syncAllExternalSheetPeriodLinks({ clientName, fieldType, sheets: sheetsApi, forceWrite });
      return {
        success: true,
        checked: checked + (perRes.checked || 0),
        updated: updated + (perRes.updated || 0),
        errors: errors + (perRes.errors || 0),
        details: [...details, ...(perRes.details || [])],
      };
    } catch (perErr) {
      console.warn("[externalSheetLinks] Retainer period sync error:", perErr?.message || perErr);
    }
  }
  return { success: true, checked, updated, errors, details };
}

/**
 * Returns errored external sheet link entries for a client so PMA proactive sweeps can raise alerts.
 */
export async function getExternalSheetLinkErrorsForClient(clientId) {
  if (!clientId) return [];
  const sb = getSupabaseAdmin();
  if (!sb) return [];

  const wave10Cols = await getPulseJobWave10Cols_(sb);
  const errSelectCols = `id, tab_type, sheet_row_num, customer_name, job_name, revenue, direct_costs, extra_fields${wave10Cols}`;
  const data = [];
  const PAGE_SIZE = 1000;
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data: page, error } = await sb
      .from("pulse_jobs")
      .select(errSelectCols)
      .eq("client_id", clientId)
      .not("extra_fields->_externalLinks", "is", null)
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error || !Array.isArray(page)) {
      throw new Error(`external_sheet_sync_error query failed: ${error?.message || "invalid response"}`);
    }
    data.push(...page);
    if (page.length < PAGE_SIZE) break;
  }

  const out = [];
  for (const job of data) {
    const links = job?.extra_fields?._externalLinks;
    if (!links || typeof links !== "object") continue;
    const tabTitle = String(job.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";

    for (const fType of ["revenue", "directCosts", "directContractorCosts", "directPassthroughCosts"]) {
      const cfg = links[fType];
      if (cfg && cfg.lastStatus === "error" && cfg.lastError) {
        out.push({
          jobId: job.id,
          tabName: tabTitle,
          rowNum: job.sheet_row_num,
          customerName: job.customer_name || "",
          jobName: job.job_name || "",
          fieldType: fType,
          fieldLabel:
            fType === "revenue" ? "Revenue"
              : fType === "directContractorCosts" ? "Direct contractor costs"
                : fType === "directPassthroughCosts" ? "Direct pass-through costs"
                  : "Direct costs",
          sheetName: cfg.sheetName || "",
          cellRef: cfg.cellRef || "",
          spreadsheetUrl: cfg.spreadsheetUrl || "",
          lastError: cfg.lastError,
          lastValue:
            cfg.lastValue ??
            (fType === "revenue" ? job.revenue
              : fType === "directContractorCosts" ? job.jc_contractor_costs
                : fType === "directPassthroughCosts" ? job.jc_external_costs
                  : job.direct_costs) ??
            0,
          lastSyncedAt: cfg.lastSyncedAt || null,
          lastCheckedAt: cfg.lastCheckedAt || null,
        });
      }
    }
  }
  const { getExternalSheetPeriodLinkErrorsForClient } = await import("./externalSheetPeriodLinksService.js");
  const periodErrors = await getExternalSheetPeriodLinkErrorsForClient(clientId);
  return [...out, ...periodErrors];
}
