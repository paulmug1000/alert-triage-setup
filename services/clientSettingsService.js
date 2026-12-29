/**
 * ============================================================================
 * CLIENT SETTINGS SERVICE
 * ============================================================================
 * 
 * Manages full multi-section client settings across:
 * - Master Sheet: KeyInfo (Main, Customisation, Accounting, CRM, Jobs, Pulse portal features)
 * - Master Sheet: DataChgAlert (Automation frequencies & discrepancy rules)
 * 
 * Features:
 * - Redis-backed caching with automatic stale-while-revalidate TTL
 * - Instant reads (~10ms) and optimistic write-through updates
 * - Parallel batchGet & batchUpdate across Master and Client Google Sheets
 * - Formula preservation & safe 2D array expansion for KPI Colouring rules
 */

import { waitUntil } from "@vercel/functions";
import { getSheetsClient, withRetry } from "./sheetsClient.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { sanitizeFormulaInput, unwrapSheetId } from "./userPermissions.js";
import {
  DEFAULT_STALE_PUSH_DAYS,
  parseStalePushDays,
  DEFAULT_POST_MONTH_END_ALERT_DAYS,
  parsePostMonthEndAlertDays,
  DEFAULT_AUTO_MATCH_DRAFTS,
  parseAutoMatchDrafts,
  DEFAULT_DIRECT_COST_VAT,
  parseDefaultDirectCostVat,
} from "../utils/helpers.js";
import { assertExternalCrmSpreadsheet } from "./googleSheetService.js";
import { clearAllClientsMemoryCache } from "./workspaces.js";
import { clearSsrClientsMemoryCache } from "./ssrSession.js";
import { readEffectiveCacheKeyInvalidationTs } from "./cacheService.js";
import {
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
  flushImmediateAndScheduleBackgroundClientRecomputes,
} from "./masterEngineService.js";
import {
  loadTenantConnectorConfig,
  patchTenantConnectorConfig,
} from "./stage6SchemaStatus.js";
import { memoryCache, del2TierCache, invalidatePmaClientCache, invalidateAllClientsRedisKeys } from "./cacheService.js";
import { invalidateIntegrationsCache } from "./vaultService.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveExpectedPaymentDateMode } from "../utils/invoicePaymentDateEngine.js";
import { checkInvoiceTimingSchemaStatus } from "./invoiceTimingSchemaStatus.js";
import { normalizeApPaymentRunConfig } from "../utils/expensePaymentDateEngine.js";
import { checkApPhase1SchemaStatus, extractApPaymentRunConfig } from "./apTimingAndAllocationsSchemaStatus.js";
import { clearPortalFeatureFlagsMemoryCache } from "./portalDataService.js";
import { formatCellForDisplay, formatGridForDisplay } from "./utils/sheetValueUtils.js";
import { resolveEffectiveCrmRuleList } from "../utils/crmSyncPermissions.js";
import {
  buildDepreciationFyList,
  normalizeDepreciationTreatmentConfig,
} from "../utils/depreciationTreatmentHelpers.js";
import { DEFAULT_MATERNITY_POLICY, normalizeMaternityPolicy } from "../utils/salaryAdjustmentCore.js";
import {
  refreshNativeChartOfAccounts,
  pullLivePLToSupabaseNative,
  runNativeMasterAmdAction,
  mirrorAutomationFrequenciesToSyncSchedules,
} from "./masterSyncEngine.js";
import {
  CRM_LIST_FIELD_KEYS_ORDER,
  DEFAULT_KPI_COLOUR_RULES,
  computeDerivedKeyInfoFields,
  computeRemainingPlCategories,
  extractTypedKeyInfoFromGrids,
  invalidateTenantKeyInfoCache,
  kpiColourRulesTo18SlotArray,
  loadTenantKeyInfo,
  parseNumberLoose,
  parsePercentOrDecimal,
  upsertTenantKeyInfo,
  computeDualFyCalendars,
} from "./tenantKeyInfoService.js";
import { recalculateClientPureRelational } from "./calcEngine/pureRelationalCalcEngine.js";
import { normalizeClientCommissionsConfig } from "./commissionsScheduleEngine.js";
import { invalidateClientYmLookupsCache } from "./relationalWorkspaceInputsService.js";
import { reprojectTenantBridgeInputsForCalendarChange } from "./sheetBridge/sheetBridgeWindowService.js";
import { invalidateClientRelationalFinancialsCache } from "./relationalFinancialsService.js";
import {
  invalidateClientRelationalMasterCache,
  preloadClientRelationalMasterBundle,
  reconstructRelationalMasterTabFromBundle,
} from "./relationalMasterService.js";
import {
  invalidateClientRelationalReconCache,
  syncBankAccountsToReconKeyInfoGrid,
} from "./relationalReconService.js";
import { computeAndPersistNativeMasterComparisons } from "./nativeMasterComparisonService.js";
import { syncEomCachedBankAccountsForClient } from "./eomToolsCore.js";

const REDIS_SETTINGS_PREFIX = "pulse:client_settings:";
const REDIS_CRM_PREVIEW_PREFIX = "pulse:client_settings_crm:";
const REDIS_SETTINGS_TTL = 1800; // 30 minutes cache
const L1_SETTINGS_TTL = 60; // 60 seconds in-memory L1 cache

function normalizeBankMatchKey_(s) {
  return String(s || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function normalizeTaxReserveDetailsList_(list) {
  if (!Array.isArray(list)) return [];
  const seenIds = new Set();
  const seenNames = new Set();
  const out = [];
  for (const d of list) {
    if (out.length >= 6) break;
    const name = String(d?.name || "").trim();
    if (!name || name.endsWith(":")) continue;
    const id = String(d?.id || "").trim();
    const idKey = id.toLowerCase();
    const nameKey = normalizeBankMatchKey_(name);
    if ((idKey && seenIds.has(idKey)) || (nameKey && seenNames.has(nameKey))) continue;
    if (idKey) seenIds.add(idKey);
    if (nameKey) seenNames.add(nameKey);
    out.push({ name, id, accountRole: "tax_reserve" });
  }
  return out;
}

function sanitizeTaxReserveAccounts_(names = [], details = [], ids = [], fallbackExisting = []) {
  if (!Array.isArray(names)) return [];
  const detailArr = Array.isArray(details) ? details : [];
  const idArr = Array.isArray(ids) ? ids : [];
  const fallbackArr = Array.isArray(fallbackExisting) ? fallbackExisting : [];
  const seenIds = new Set();
  const seenNames = new Set();
  const out = [];
  for (let i = 0; i < names.length && out.length < 6; i++) {
    const rawName = names[i];
    const name = rawName !== undefined && rawName !== null ? String(sanitizeFormulaInput(String(rawName))).trim() : "";
    if (!name || name.endsWith(":")) continue;
    const nameKey = normalizeBankMatchKey_(name);
    const matchDetail =
      detailArr.find((d) => String(d?.name || "").trim() === name) ||
      detailArr.find((d) => normalizeBankMatchKey_(d?.name) === nameKey);
    const matchFallback =
      fallbackArr.find((d) => String(d?.name || "").trim() === name) ||
      fallbackArr.find((d) => normalizeBankMatchKey_(d?.name) === nameKey);
    const rawId = matchDetail?.id || (idArr[i] !== undefined ? idArr[i] : "") || matchFallback?.id || "";
    const id = String(sanitizeFormulaInput(String(rawId || ""))).trim();
    const idKey = id.toLowerCase();
    if ((idKey && seenIds.has(idKey)) || (nameKey && seenNames.has(nameKey))) continue;
    if (idKey) seenIds.add(idKey);
    if (nameKey) seenNames.add(nameKey);
    out.push({ name, id, accountRole: "tax_reserve" });
  }
  return out;
}

function extractCrmCommissionDefaults_(commCfg) {
  return {
    defaultPaymentTrigger:
      commCfg.defaultPaymentTrigger === "custom_split" ? "on_client_payment" : commCfg.defaultPaymentTrigger,
    defaultSpreadMonths: commCfg.defaultSpreadMonths,
    defaultSpreadAnchor: commCfg.defaultSpreadAnchor,
    defaultRetainerDurationMode: commCfg.defaultRetainerDurationMode,
    defaultRetainerDurationMonths: commCfg.defaultRetainerDurationMonths,
  };
}

/**
 * Pulse required CRM fields mapping configuration
 */
export const CRM_PULSE_FIELDS = [
  { key: "client", label: "Client", colLetter: "A", crmColLetter: "AB", defaultFormat: "Other", formatOptions: ["Other", "String"] },
  { key: "job", label: "Job", colLetter: "B", crmColLetter: "AC", defaultFormat: "", formatOptions: [] },
  { key: "projectCode", label: "Project code", colLetter: "C", crmColLetter: "AD", defaultFormat: "", formatOptions: [] },
  { key: "revenue", label: "Revenue", colLetter: "D", crmColLetter: "AE", defaultFormat: "Actual", formatOptions: ["Actual", "Strip value"] },
  { key: "directCosts", label: "Direct costs", colLetter: "E", crmColLetter: "AF", defaultFormat: "", formatOptions: [] },
  { key: "startDate", label: "Start date", colLetter: "F", crmColLetter: "AG", defaultFormat: "Actual", formatOptions: ["Actual", "Convert US", "Actual OR by Status"] },
  {
    key: "endDate",
    label: "End date",
    colLetter: "G",
    crmColLetter: "AH",
    defaultFormat: "Actual",
    formatOptions: [
      "Actual",
      "Months",
      "AddRetEnd",
      "2MonthsForAll",
      "3MonthsForAll",
      "4MonthsForAll",
      "ActualOr2MonthsForAll",
      "ActualOr3MonthsForAll",
      "ActualOr4MonthsForAll",
      "MonthsOr2MonthsForAll",
      "MonthsOr3MonthsForAll",
      "MonthsOr4MonthsForAll",
      "2MonthsProj6MonthsRet",
      "ActualOrAddRetEndOr2MonthsProj",
      "ActualOrAddRetEndOr3MonthsProj",
      "ActualOrAddRetEndOr4MonthsProj"
    ]
  },
  { key: "likelihood", label: "Likelihood", colLetter: "H", crmColLetter: "AI", defaultFormat: "Actual", formatOptions: ["Actual", "Divide by 100", "Mapped", "ActualOrMappedByStatus"] },
  { key: "status", label: "Status", colLetter: "I", crmColLetter: "AJ", defaultFormat: "", formatOptions: [] },
  {
    key: "projectRetainer",
    label: "Project / retainer",
    colLetter: "J",
    crmColLetter: "AK",
    defaultFormat: "From CRM",
    formatOptions: [
      "From CRM",
      "All project",
      "All retainer",
      "FromCRMOrAllProject",
      "FromCRMOrAllRetainer",
      "FromCRMConvertOrAllProject",
      "FromCRMConvertOrAllRetainer"
    ]
  },
  { key: "leadSource", label: "Lead source", colLetter: "K", crmColLetter: "AL", defaultFormat: "Mapped", formatOptions: ["Mapped", "Actual"] },
  { key: "dateAddedToPipeline", label: "Date added to pipeline", colLetter: "L", crmColLetter: "AM", defaultFormat: "", formatOptions: [] },
  { key: "productLine", label: "Product line", colLetter: "M", crmColLetter: "AN", defaultFormat: "Mapped", formatOptions: ["Mapped", "Actual"] }
];

export const CRM_COMMISSION_OPTIONAL_FIELDS = [
  { key: "commissionPayee", label: "Commission payee" },
  { key: "commissionRateOrAmount", label: "Commission rate / amount" },
  { key: "commissionTerms", label: "Commission terms" },
];

export function resolveCrmPulseFieldLabel_(field, isJobCosting = false) {
  if (!field) return "";
  if (isJobCosting && field.key === "directCosts") return "External costs";
  return field.label;
}

/**
 * Normalizes a client key for Redis storage.
 */
export function getSettingsRedisKey(clientName) {
  const clean = String(clientName || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_");
  return `${REDIS_SETTINGS_PREFIX}${clean}`;
}

export function getCrmPreviewRedisKey(clientName) {
  const clean = String(clientName || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_");
  return `${REDIS_CRM_PREVIEW_PREFIX}${clean}`;
}

function runBackgroundTask_(promise) {
  if (!promise || typeof promise.catch !== "function") return;
  const safePromise = promise.catch((err) => {
    console.warn("⚠️ Background clientSettings task error:", err?.message || err);
  });
  try {
    waitUntil(safePromise);
  } catch {
    // Outside Vercel runtime, allow promise to settle in background
  }
}

function clearClientSettingsMemoryCache_(clientName, { includeCrmPreview = true } = {}) {
  if (!clientName) return;
  memoryCache.del(getSettingsRedisKey(clientName));
  if (includeCrmPreview) {
    memoryCache.del(getCrmPreviewRedisKey(clientName));
  }
}

export async function invalidateClientSettingsOnlyCache(clientName, { includeCrmPreview = false } = {}) {
  if (!clientName) return;
  clearClientSettingsMemoryCache_(clientName, { includeCrmPreview });
  if (redisClient?.isOpen) {
    const keys = [getSettingsRedisKey(clientName)];
    if (includeCrmPreview) keys.push(getCrmPreviewRedisKey(clientName));
    await redisClient.del(keys).catch(() => { });
  }
}

function extractCrmHeaderLists_(headerRow) {
  const rawCrmHeaders = Array.isArray(headerRow)
    ? headerRow.map((h) => String(h ?? "").trim())
    : [];
  const availableCrmHeaders = rawCrmHeaders.filter(Boolean);
  return { rawCrmHeaders, availableCrmHeaders };
}

function sanitizeCachedSettings_(parsed) {
  if (!parsed || typeof parsed !== "object") return parsed;
  const clone = { ...parsed };
  if (clone.crm && typeof clone.crm === "object") {
    clone.crm = {
      ...clone.crm,
      googleSheetUrl: sanitizeCrmGoogleSheetUrl_(clone.crm.googleSheetUrl),
      ...(clone.crm.excel && typeof clone.crm.excel === "object"
        ? {
          excel: {
            ...clone.crm.excel,
            ...(clone.crm.excel.azureClientSecret ? { azureClientSecret: "••••••••" } : {}),
          },
        }
        : {}),
    };
  }
  if (clone.customisation && typeof clone.customisation === "object") {
    const rf = String(clone.customisation.revenueFocus || "Revenue").trim();
    const dcm = String(clone.customisation.directCostsMode || "Contractors").trim();
    clone.customisation = {
      ...clone.customisation,
      directCostsMode: rf === "Income" ? "Pass-through" : (dcm === "Pass-through" ? "Pass-through" : "Contractors"),
    };
  }
  if (clone.pulse && typeof clone.pulse === "object") {
    const fallbackLeadSource =
      clone.pulse.showLeadSourceAnalysis !== undefined
        ? clone.pulse.showLeadSourceAnalysis
        : clone.main?.showLeadSourceAnalysis;
    const fallbackShowTaxes =
      clone.pulse.showTaxes !== undefined
        ? clone.pulse.showTaxes
        : clone.main?.showTaxes;
    clone.pulse = {
      ...clone.pulse,
      showLeadSourceAnalysis:
        String(fallbackLeadSource || "No").trim().toLowerCase() === "yes" ? "Yes" : "No",
      showTaxes:
        String(fallbackShowTaxes || "No").trim().toLowerCase() === "yes" ? "Yes" : "No",
      showExpansionBreakdowns:
        String(clone.pulse.showExpansionBreakdowns ?? "").trim().toLowerCase() === "no" ? "No" : "Yes",
    };
  }
  if (clone.main && typeof clone.main === "object" && ("showLeadSourceAnalysis" in clone.main || "showTaxes" in clone.main)) {
    const nextMain = { ...clone.main };
    delete nextMain.showLeadSourceAnalysis;
    delete nextMain.showTaxes;
    clone.main = nextMain;
  }
  return clone;
}

/**
 * Reads sparse scalar/single-row cells from large Supabase virtual tabs
 * (InvAppList, JnlAppList, CRMList row 2, DataFromCRM row 1, Outgoings!A112)
 * using PostgREST JSONB path selection so megabyte grids are not transferred.
 */
async function readSparseTabsFromSupabase_({ clientName, masterSheetId, clientSheetId }) {
  const result = {
    invAppList: null,
    jnlAppList: null,
    crmListRow2: null,
    dataFromCrmRow1: null,
    outgoingsA112: null,
  };

  const sb = getSupabaseAdmin();
  if (!sb) return result;

  const [supaCtx, clientSupaCtx] = await Promise.all([
    resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId }).catch(() => null),
    clientSheetId
      ? resolveSupabaseSheetContext({ clientName, spreadsheetId: clientSheetId }).catch(() => null)
      : Promise.resolve(null),
  ]);

  const tasks = [];

  if (supaCtx?.masterMode === "supabase") {
    const dbClientName = supaCtx.clientName || clientName;
    const useNativeOrRelMaster =
      supaCtx.masterComputeMode === "native" || supaCtx.masterReadMode === "relational";

    if (useNativeOrRelMaster) {
      tasks.push(
        (async () => {
          try {
            const syncCfg = await loadTenantConnectorConfig(supaCtx, { supabase: sb }).catch(() => null);
            if (syncCfg) {
              const invMeta = syncCfg.inv_app_list_meta;
              if (invMeta && Array.isArray(invMeta.headerRows) && invMeta.headerRows.length > 0) {
                const invF1 = String(formatCellForDisplay("master", "InvAppList", 0, 5, invMeta.headerRows?.[0]?.[5]) || "StripPre").trim();
                const extraMap = new Map();
                for (const cell of invMeta.extraCells || []) {
                  if (cell && Number(cell.c) === 13 && Number(cell.r) >= 3 && Number(cell.r) <= 19) {
                    extraMap.set(Number(cell.r), cell.v);
                  }
                }
                const rawInvRows = [];
                for (let r = 3; r <= 19; r++) {
                  rawInvRows.push([formatCellForDisplay("master", "InvAppList", r, 13, extraMap.get(r))]);
                }
                result.invAppList = { invF1, rawInvRows };
              }
              const jnlMeta = syncCfg.jnl_app_list_meta;
              if (jnlMeta && Array.isArray(jnlMeta.headerRows) && jnlMeta.headerRows.length > 0) {
                result.jnlAppList = String(formatCellForDisplay("master", "JnlAppList", 1, 5, jnlMeta.headerRows?.[1]?.[5]) || "Actual").trim() || "Actual";
              }
              const crmRow2 = syncCfg.crm_list_config?.headerRows?.[1];
              if (Array.isArray(crmRow2)) {
                const crmFormatRules = [];
                for (let c = 0; c <= 12; c++) {
                  crmFormatRules.push(String(formatCellForDisplay("master", "CRMList", 1, c, crmRow2[c]) || "").trim());
                }
                const crmMappedCols = [];
                for (let c = 27; c <= 39; c++) {
                  crmMappedCols.push(String(formatCellForDisplay("master", "CRMList", 1, c, crmRow2[c]) || "").trim());
                }
                result.crmListRow2 = {
                  crmFormatRules,
                  crmMappedCols,
                  confirmedLikelihood: String(formatCellForDisplay("master", "CRMList", 1, 107, crmRow2[107]) || "").trim(),
                  confirmedStatus: String(formatCellForDisplay("master", "CRMList", 1, 109, crmRow2[109]) || "").trim(),
                  confirmedOperator: String(formatCellForDisplay("master", "CRMList", 1, 111, crmRow2[111]) || "Or").trim(),
                  pipelineExcludedStatuses: String(formatCellForDisplay("master", "CRMList", 1, 134, crmRow2[134]) || "").trim(),
                };
              }
              if (Array.isArray(syncCfg.crm_raw_headers)) {
                result.dataFromCrmRow1 = syncCfg.crm_raw_headers.map((h) => String(h ?? "").trim());
              }
            }
          } catch { }

          if (!result.invAppList) {
            result.invAppList = {
              invF1: "StripPre",
              rawInvRows: Array.from({ length: 17 }, () => [""]),
            };
          }
          if (!result.jnlAppList) {
            result.jnlAppList = "Actual";
          }
        })()
      );
    }
  }

  if (clientSheetId && clientSupaCtx?.clientMode === "supabase") {
    tasks.push(
      (async () => {
        try {
          const { data: row112 } = await sb
            .from("pulse_outgoing_items")
            .select("name, raw_scalars")
            .eq("client_id", clientSupaCtx.clientId)
            .eq("sheet_row_num", 112)
            .maybeSingle();
          const relRawA112 = row112?.raw_scalars?.["0"] ?? (row112?.name !== undefined ? row112.name : undefined);
          if (row112 && relRawA112 !== undefined && String(relRawA112).trim() !== "") {
            const formatted = formatCellForDisplay("client", "Outgoings", 111, 0, relRawA112);
            result.outgoingsA112 = String(formatted ?? "0%").trim() || "0%";
            return;
          }
          result.outgoingsA112 = "0%";
        } catch { }
      })()
    );
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }

  return result;
}

function sanitizeCrmGoogleSheetUrl_(val) {
  const trimmed = String(val || "").trim();
  if (!trimmed || /^\d{1,4}$/.test(trimmed)) return "";
  return trimmed;
}

function normalizeContractorsHandling_(val, fallback = "Notes metadata") {
  const raw = String(val ?? "").trim();
  if (!raw) return fallback;
  const lower = raw.toLowerCase();
  if (lower.includes("notes")) return "Notes metadata";
  if (lower.includes("cell")) return "Cell values";
  return fallback;
}

function normalizeYesNo_(val, fallback = "Yes") {
  const raw = String(val ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "no" || raw === "false" || raw === "0") return "No";
  if (raw === "yes" || raw === "true" || raw === "1") return "Yes";
  return fallback;
}

function normalizeRevenueSpreadMethod_(val, fallback = "EvenByMonth") {
  const raw = String(val ?? "").trim();
  if (!raw) return fallback;
  const lower = raw.toLowerCase().replace(/\s+/g, "");
  if (lower === "evenbymonth") return "EvenByMonth";
  if (lower === "evenbyday") return "EvenByDay";
  if (lower === "evenbydayflatmonths") return "EvenByDayFlatMonths";
  return fallback;
}

function normalizeQbTaxRegion_(val) {
  const raw = String(sanitizeFormulaInput(String(val ?? ""))).trim().toUpperCase();
  if (!raw) return "";
  return /^[A-Z]{2,5}$/.test(raw) ? raw : "";
}

function normalizeHoursPerWorkday_(val, fallback = 7.5) {
  const n = typeof val === "number" ? val : parseNumberLoose(String(val ?? "").trim(), NaN);
  if (Number.isFinite(n) && n > 0 && n <= 24) return n;
  return fallback;
}

/**
 * Reads all client settings for a given client from Redis or Google Sheets.
 */
function mergeCrmSpreadsheetIntoSetup(existingSetup, settings, clientName, masterSheetId, syncedAt) {
  const revFocus = String(settings.customisation?.revenueFocus || existingSetup.revenueFocus || "Revenue").trim();
  const dcMode = revFocus === "Income"
    ? "Pass-through"
    : (settings.customisation?.directCostsMode === "Pass-through"
      ? "Pass-through"
      : (settings.customisation?.directCostsMode === "Contractors"
        ? "Contractors"
        : (existingSetup.directCostsMode || "Contractors")));

  const nextSetup = {
    ...existingSetup,
    clientName,
    masterSheetId,
    revenueFocus: revFocus,
    directCostsMode: dcMode,
    sheetSyncedAt: syncedAt
  };

  if (settings.accounting?.toolInUse) {
    nextSetup.accountingTool = String(settings.accounting.toolInUse).trim();
  }
  if (settings.crm?.toolInUse) {
    nextSetup.crmTool = String(settings.crm.toolInUse).trim();
  }
  if (settings.crm?.crmDrives) {
    nextSetup.crmDrives = String(settings.crm.crmDrives).trim();
  }
  if (settings.crm?.googleSheetUrl !== undefined) {
    nextSetup.googleSheetUrl = sanitizeCrmGoogleSheetUrl_(settings.crm.googleSheetUrl);
  }
  if (settings.crm?.googleSheetTab !== undefined) {
    nextSetup.googleSheetTab = String(settings.crm.googleSheetTab || "").trim();
  }
  if (settings.crm?.excel) {
    const ex = settings.crm.excel;
    nextSetup.excel = {
      ...(existingSetup.excel || {}),
      driveId: String(ex.driveId || "").trim(),
      fileId: String(ex.fileId || "").trim(),
      sheetName: String(ex.worksheetName || ex.sheetName || "").trim(),
      range: String(ex.range || "").trim(),
      columnRow: String(ex.columnRow || "").trim(),
      keyHeaders: String(ex.keyHeaders || "").trim()
    };
  }

  return { nextSetup, revFocus, dcMode };
}

function normalizeCosPercentDisplay_(val) {
  if (val === undefined || val === null || val === "") return "0%";
  if (typeof val === "number" && Number.isFinite(val)) {
    const pct = val <= 1 && val > 0 ? val * 100 : val === 1 ? 100 : val;
    return `${Math.round(pct * 100) / 100}%`;
  }
  const s = String(val).trim();
  if (!s) return "0%";
  const formatted = formatCellForDisplay("client", "Outgoings", 111, 0, s);
  if (formatted) return String(formatted).trim();
  return s.includes("%") ? s : `${s}%`;
}

function fmtPushDaysSetting_(raw) {
  return String(parseStalePushDays(raw, DEFAULT_STALE_PUSH_DAYS));
}

function fmtPostMonthEndAlertDays_(raw) {
  return String(parsePostMonthEndAlertDays(raw, DEFAULT_POST_MONTH_END_ALERT_DAYS));
}

function fmtAutoMatchDrafts_(raw) {
  return parseAutoMatchDrafts(raw, DEFAULT_AUTO_MATCH_DRAFTS);
}

function fmtDefaultDirectCostVat_(raw) {
  return parseDefaultDirectCostVat(raw, DEFAULT_DIRECT_COST_VAT);
}

function buildSettingsObjectFromRelational_({
  clientName,
  masterSheetId,
  clientSheetId,
  tki,
  syncCfg,
  outgRow112,
  nowIso,
}) {
  const fmtKi = (r1, c0, rawVal) => {
    if (rawVal === undefined || rawVal === null || rawVal === "") return "";
    const f = formatCellForDisplay("master", "KeyInfo", r1 - 1, c0, rawVal);
    return f !== undefined && f !== null ? String(f).trim() : String(rawVal).trim();
  };

  const effectiveTki = tki;

  const revFocus = String(effectiveTki?.revenue_or_income_mode || "Revenue").trim();
  const dcMode =
    revFocus === "Income"
      ? "Pass-through"
      : String(effectiveTki?.direct_costs_mode || "Contractors").trim() === "Pass-through"
        ? "Pass-through"
        : "Contractors";

  const kpiVec = kpiColourRulesTo18SlotArray(effectiveTki?.kpi_colour_rules);
  const fmtKpiSlot = (slotIdx, row0) => fmtKi(row0 + 1, 1, kpiVec[slotIdx]);

  const invMeta = syncCfg?.inv_app_list_meta || {};
  const invF1 =
    String(effectiveTki?.automation_config?.invoiceNumberFormatting || "").trim() ||
    (Array.isArray(invMeta.headerRows) && invMeta.headerRows.length > 0
      ? String(formatCellForDisplay("master", "InvAppList", 0, 5, invMeta.headerRows?.[0]?.[5]) || "StripPre").trim()
      : "StripPre");

  const extraInvVals = [];
  for (const cell of invMeta.extraCells || []) {
    if (cell && Number(cell.c) === 13 && Number(cell.r) >= 3 && Number(cell.r) <= 19) {
      const f = String(formatCellForDisplay("master", "InvAppList", Number(cell.r), 13, cell.v) || "").trim();
      if (f && !f.startsWith("#")) extraInvVals.push(f);
    }
  }
  const sampleInvoiceNumbers = Array.from(new Set(extraInvVals)).slice(0, 5);

  const jnlMeta = syncCfg?.jnl_app_list_meta || {};
  const expStatusMapping =
    String(effectiveTki?.automation_config?.expenseStatusMapping || "").trim() ||
    (Array.isArray(jnlMeta.headerRows) && jnlMeta.headerRows.length > 0
      ? String(formatCellForDisplay("master", "JnlAppList", 1, 5, jnlMeta.headerRows?.[1]?.[5]) || "Actual").trim() || "Actual"
      : "Actual");

  const bankDetails = (Array.isArray(effectiveTki?.bank_account_details) ? effectiveTki.bank_account_details : [])
    .map((d) => ({
      name: String(d?.name || "").trim(),
      id: String(d?.id || "").trim(),
      ...(d?.accountRole === "savings" ? { accountRole: "savings" } : {}),
    }))
    .filter((d) => d.name && !d.name.toLowerCase().includes("non-cash") && !d.name.endsWith(":"));

  const taxReserveDetails = normalizeTaxReserveDetailsList_(effectiveTki?.key_info_extra?.trackedTaxReserveAccounts);

  const nonCashDetails = (Array.isArray(effectiveTki?.tracked_non_cash_accounts) ? effectiveTki.tracked_non_cash_accounts : [])
    .map((d) => ({ name: String(d?.name || "").trim(), id: String(d?.id || "").trim() }))
    .filter((d) => d.name && !d.name.toLowerCase().includes("non-cash bank accounts") && !d.name.endsWith(":"));

  const accMappingsRaw = effectiveTki?.accounting_category_mappings || {};
  const accountingMappings = {
    revenue: Array.isArray(accMappingsRaw.revenue) ? accMappingsRaw.revenue : [],
    cosStaffCosts: Array.isArray(accMappingsRaw.cosStaffCosts) ? accMappingsRaw.cosStaffCosts : [],
    nonCosStaffCosts: Array.isArray(accMappingsRaw.nonCosStaffCosts) ? accMappingsRaw.nonCosStaffCosts : [],
    corporationTax: Array.isArray(accMappingsRaw.corporationTax) ? accMappingsRaw.corporationTax : [],
    depreciation: Array.isArray(accMappingsRaw.depreciation) ? accMappingsRaw.depreciation : [],
    otherCostOfSale: Array.isArray(accMappingsRaw.otherCostOfSale) ? accMappingsRaw.otherCostOfSale : [],
    nonOperatingIncome: Array.isArray(accMappingsRaw.nonOperatingIncome) ? accMappingsRaw.nonOperatingIncome : [],
    nonOperatingExpenses: Array.isArray(accMappingsRaw.nonOperatingExpenses) ? accMappingsRaw.nonOperatingExpenses : [],
    ignore: Array.isArray(accMappingsRaw.ignore) ? accMappingsRaw.ignore : [],
  };

  const chartOfAccounts =
    Array.isArray(effectiveTki?.chart_of_accounts) && effectiveTki.chart_of_accounts.length > 0
      ? effectiveTki.chart_of_accounts
      : Array.isArray(syncCfg?.accounting_coa_categories)
        ? syncCfg.accounting_coa_categories
        : [];
  const plCategories = Array.isArray(effectiveTki?.pl_categories) ? effectiveTki.pl_categories : [];
  const sheetRemainingCategories = computeRemainingPlCategories(plCategories, accountingMappings);

  const crmRow2 = Array.isArray(syncCfg?.crm_list_config?.headerRows?.[1])
    ? syncCfg.crm_list_config.headerRows[1]
    : null;
  const typedCrmFields =
    effectiveTki?.crm_field_mappings && typeof effectiveTki.crm_field_mappings === "object"
      ? effectiveTki.crm_field_mappings
      : {};
  const isJobCosting =
    String(effectiveTki?.job_costing_style || "").trim().toLowerCase() === "jobcosting";
  const fieldMappings = CRM_PULSE_FIELDS.map((f, idx) => {
    const typed = typedCrmFields[f.key];
    const crmField =
      typed?.crmField !== undefined
        ? String(typed.crmField || "").trim()
        : crmRow2
          ? String(formatCellForDisplay("master", "CRMList", 1, 27 + idx, crmRow2[27 + idx]) || "").trim()
          : "";
    const rawFmt =
      typed?.formatRule !== undefined
        ? String(typed.formatRule || "").trim()
        : crmRow2
          ? String(formatCellForDisplay("master", "CRMList", 1, idx, crmRow2[idx]) || "").trim()
          : "";
    return {
      key: f.key,
      label: resolveCrmPulseFieldLabel_(f, isJobCosting),
      crmField,
      formatRule: rawFmt !== "" ? rawFmt : f.defaultFormat,
    };
  });

  const typedJobDefs = effectiveTki?.automation_config?.crmJobDefinitions || null;
  const jobDefinitions = {
    confirmedLikelihood:
      typedJobDefs?.confirmedLikelihood !== undefined
        ? String(typedJobDefs.confirmedLikelihood || "").trim()
        : crmRow2
          ? String(formatCellForDisplay("master", "CRMList", 1, 107, crmRow2[107]) || "").trim()
          : "",
    confirmedStatus:
      typedJobDefs?.confirmedStatus !== undefined
        ? String(typedJobDefs.confirmedStatus || "").trim()
        : crmRow2
          ? String(formatCellForDisplay("master", "CRMList", 1, 109, crmRow2[109]) || "").trim()
          : "",
    confirmedOperator:
      (typedJobDefs?.confirmedOperator !== undefined
        ? String(typedJobDefs.confirmedOperator || "").trim()
        : crmRow2
          ? String(formatCellForDisplay("master", "CRMList", 1, 111, crmRow2[111]) || "").trim()
          : "") || "Or",
    pipelineExcludedStatuses:
      typedJobDefs?.pipelineExcludedStatuses !== undefined
        ? String(typedJobDefs.pipelineExcludedStatuses || "").trim()
        : crmRow2
          ? String(formatCellForDisplay("master", "CRMList", 1, 134, crmRow2[134]) || "").trim()
          : "",
  };

  const crmConn = effectiveTki?.crm_connection_config || {};
  const excelConn = crmConn.excel || {};
  const { rawCrmHeaders, availableCrmHeaders } = extractCrmHeaderLists_(syncCfg?.crm_raw_headers);

  const stdLeadSources = Array.isArray(effectiveTki?.standard_lead_sources)
    ? effectiveTki.standard_lead_sources
    : [];
  const clientLeadSources = Array.isArray(effectiveTki?.key_info_extra?.clientLeadSources)
    ? effectiveTki.key_info_extra.clientLeadSources
    : Array.isArray(effectiveTki?.lead_sources)
      ? effectiveTki.lead_sources.slice(stdLeadSources.length)
      : [];

  const da = effectiveTki?.date_adjustment_rules || {};
  const auto = effectiveTki?.automation_config || {};
  const pFlags = effectiveTki?.portal_feature_flags || {};

  const out112Raw = outgRow112?.raw_scalars?.["0"] ?? outgRow112?.name;
  const makingUpCos =
    out112Raw !== undefined && out112Raw !== null && String(out112Raw).trim() !== ""
      ? normalizeCosPercentDisplay_(out112Raw)
      : normalizeCosPercentDisplay_(effectiveTki?.making_up_cos_pct);

  const formatPctFromDecimal_ = (rawGridVal, decVal, fallback = "") => {
    if (rawGridVal !== undefined && rawGridVal !== null && String(rawGridVal).includes("%")) {
      return String(rawGridVal);
    }
    if (decVal === undefined || decVal === null) return fallback;
    const n = Number(decVal);
    if (!Number.isFinite(n)) return String(decVal);
    const pct = Math.round(n * 10000) / 100;
    return `${pct}%`;
  };
  const vatRateDisplay = formatPctFromDecimal_(null, effectiveTki?.vat_rate, "");
  const psPctDisplay = formatPctFromDecimal_(null, effectiveTki?.profit_share_pct, "0%");

  const stdRateVal = effectiveTki?.standard_charge_out_rate;
  const conRateVal = effectiveTki?.contractor_day_rate;
  const stdRateStr =
    stdRateVal === undefined || stdRateVal === null
      ? "2750"
      : String(stdRateVal);
  const conRateStr =
    conRateVal === undefined || conRateVal === null
      ? "2000"
      : String(conRateVal);

  return {
    clientName,
    masterSheetId,
    clientSheetId: clientSheetId || "",
    lastSyncedAt: nowIso,
    main: {
      pulseStartDate: String(effectiveTki?.fy_start_date || "").trim(),
      vatQuarters: String(effectiveTki?.vat_quarters || "").trim(),
      vatPaymentScheme: String(effectiveTki?.vat_payment_scheme || "").trim(),
      vatRate: vatRateDisplay,
      payeCycle: String(effectiveTki?.paye_cycle || "").trim(),
      employmentAllowanceEligible: String(effectiveTki?.employment_allowance_eligible || "").trim(),
      employmentAllowanceAmount:
        effectiveTki?.employment_allowance_amount !== undefined && effectiveTki?.employment_allowance_amount !== null
          ? String(effectiveTki.employment_allowance_amount)
          : "",
      employmentAllowanceOpeningBalance:
        effectiveTki?.key_info_extra?.employmentAllowanceOpeningBalance !== undefined &&
        effectiveTki?.key_info_extra?.employmentAllowanceOpeningBalance !== null
          ? String(effectiveTki.key_info_extra.employmentAllowanceOpeningBalance)
          : "",
      smallEmployersReliefEligible:
        String(effectiveTki?.key_info_extra?.smallEmployersReliefEligible || "No").trim().toLowerCase() === "yes"
          ? "Yes"
          : "No",
      defaultMaternityPolicy: normalizeMaternityPolicy(
        effectiveTki?.key_info_extra?.defaultMaternityPolicy || DEFAULT_MATERNITY_POLICY
      ),
      contractorsHandling: normalizeContractorsHandling_(effectiveTki?.cashflow_contractors_method, "Notes metadata"),
      useGrossProfitMethod: normalizeYesNo_(effectiveTki?.use_gross_profit_method, "Yes"),
      revenueSpreadMethod: normalizeRevenueSpreadMethod_(effectiveTki?.revenue_spread_method, "EvenByMonth"),
      unevenSplit: normalizeYesNo_(effectiveTki?.uneven_split, "Yes"),
      qbTaxRegion: normalizeQbTaxRegion_(effectiveTki?.key_info_extra?.qbTaxRegion),
      hoursPerWorkday: String(normalizeHoursPerWorkday_(effectiveTki?.hours_per_workday, 7.5)),
      primaryCurrency: String(effectiveTki?.primary_currency || "").trim(),
      externalSheetLinking:
        String(effectiveTki?.external_sheet_linking || "No").trim().toLowerCase() === "yes" ? "Yes" : "No",
    },
    customisation: {
      revenueFocus: revFocus,
      directCostsMode: dcMode,
      taxPaymentMethod: String(effectiveTki?.tax_payment_method || "Standard").trim(),
      currencySymbol: String(effectiveTki?.currency_symbol || "£").trim(),
      thousandsSeparator: String(effectiveTki?.thousands_separator || ",").trim(),
      invoiceMethod: "Whole",
      profitSharePercent: psPctDisplay,
      profitShareAccrual: String(effectiveTki?.profit_share_accrual || "Monthly").trim(),
      profitSharePayment: String(effectiveTki?.profit_share_payment || "YearlyM13").trim(),
      makingUpCostOfSalePercent: makingUpCos,
      kpiColouring: {
        isParentFormula: Boolean(effectiveTki?.key_info_extra?.kpiParentFormula),
        parentTemplateUrl: String(effectiveTki?.key_info_extra?.parentTemplateUrl || "").trim(),
        grossProfit: { greenAbove: fmtKpiSlot(0, 122), orangeAbove: fmtKpiSlot(1, 123) },
        overheads: { redAbove: fmtKpiSlot(5, 127), greenAbove: fmtKpiSlot(6, 128) },
        operatingProfit: { greenAbove: fmtKpiSlot(10, 132), orangeAbove: fmtKpiSlot(11, 133) },
        staffCostsRatio: {
          redAbove: fmtKpiSlot(15, 137),
          orangeAbove: fmtKpiSlot(16, 138),
          greenAbove: fmtKpiSlot(17, 139),
        },
      },
    },
    accounting: {
      toolInUse: String(effectiveTki?.accounting_tool || "None").trim(),
      invoiceNumberFormatting: invF1,
      sampleInvoiceNumbers,
      expenseStatusMapping: expStatusMapping,
      bankAccounts: bankDetails.map((d) => d.name),
      bankAccountIds: bankDetails.map((d) => d.id),
      bankAccountDetails: bankDetails,
      taxReserveBankAccounts: taxReserveDetails.map((d) => d.name),
      taxReserveBankAccountIds: taxReserveDetails.map((d) => d.id),
      taxReserveBankAccountDetails: taxReserveDetails,
      nonCashBankAccounts: nonCashDetails.map((d) => d.name),
      nonCashBankAccountIds: nonCashDetails.map((d) => d.id),
      nonCashBankAccountDetails: nonCashDetails,
      contractorsManual: Array.isArray(effectiveTki?.contractor_categories) ? effectiveTki.contractor_categories : [],
      passThroughManual: Array.isArray(effectiveTki?.passthrough_categories) ? effectiveTki.passthrough_categories : [],
      rechargedExpensesDeliveryPct:
        Number(effectiveTki?.recharged_expenses_delivery_pct ?? 1) === 0 ? "0%" : "100%",
      chartOfAccounts,
      plCategories,
      sheetRemainingCategories,
      mappings: accountingMappings,
      depreciationTreatment: normalizeDepreciationTreatmentConfig(
        syncCfg?.depreciation_treatment,
        { plCompSeedColsAtoE: syncCfg?.pl_comp_meta?.seedColsAtoE }
      ),
      fyList: buildDepreciationFyList(effectiveTki?.fy_start_date, {
        fyCount: effectiveTki?.fy_count || 3,
      }),
    },
    crm: {
      toolInUse: String(effectiveTki?.crm_tool || "None").trim(),
      crmDrives: String(effectiveTki?.crm_drives || "Pipeline").trim(),
      googleSheetUrl: sanitizeCrmGoogleSheetUrl_(crmConn.googleSheetUrl),
      googleSheetTab: String(crmConn.googleSheetTab || "").trim(),
      googleSheetKeyHeaders: String(crmConn.googleSheetKeyHeaders || "").trim(),
      googleSheetHeaderRow: String(crmConn.googleSheetHeaderRow || "1").trim() || "1",
      clickUpListId: String(crmConn.clickUpListId || "").trim(),
      clickUpViewId: String(crmConn.clickUpViewId || "").trim(),
      mondayBoardId: String(crmConn.mondayBoardId || "").trim(),
      attioListId: String(crmConn.attioListId || "").trim(),
      notionDatabaseId: String(crmConn.notionDatabaseId || "").trim(),
      airtableBaseId: String(crmConn.airtableBaseId || "").trim(),
      airtableTableId: String(crmConn.airtableTableId || "").trim(),
      asanaProjectGid: String(crmConn.asanaProjectGid || "").trim(),
      hubspotPipelineId: String(crmConn.hubspotPipelineId || "").trim(),
      pipedrivePipelineId: String(crmConn.pipedrivePipelineId || "").trim(),
      closePipelineId: String(crmConn.closePipelineId || "").trim(),
      capsulePipelineId: String(crmConn.capsulePipelineId || "").trim(),
      zohoPipelineName: String(crmConn.zohoPipelineName || "").trim(),
      excel: {
        azureTenantId: String(excelConn.azureTenantId || "").trim(),
        azureClientId: String(excelConn.azureClientId || "").trim(),
        azureClientSecret: excelConn.hasAzureClientSecret ? "••••••••" : "",
        driveId: String(excelConn.driveId || "").trim(),
        fileId: String(excelConn.fileId || "").trim(),
        worksheetName: String(excelConn.worksheetName || "").trim(),
        range: String(excelConn.range || "").trim(),
        columnRow: String(excelConn.columnRow || "").trim(),
        keyHeaders: String(excelConn.keyHeaders || "").trim(),
      },
      fieldMappings,
      ...(() => {
        const normCommCfg = normalizeClientCommissionsConfig(effectiveTki?.key_info_extra?.commissions);
        return {
          commissionFieldMappings: normCommCfg.crmFieldMappings,
          commissionDefaults: extractCrmCommissionDefaults_(normCommCfg),
        };
      })(),
      rawCrmHeaders,
      availableCrmHeaders,
      rawCrmRows: [],
      jobDefinitions,
      previewMappedJobs: [],
      previewConfirmedJobs: [],
      previewPipelineJobs: [],
      crmPreviewLoaded: false,
    },
    crmStatusMapping: Array.isArray(effectiveTki?.crm_status_mappings) ? effectiveTki.crm_status_mappings : [],
    jobs: {
      jobCostingStyle: String(effectiveTki?.job_costing_style || "Standard").trim() || "Standard",
      standardChargeOutRate: stdRateStr,
      contractorDayRate: conRateStr,
      dateAdjustment: {
        projectStartDate: String(da.projectStartDate || "").trim(),
        projectEndDate: String(da.projectEndDate || "").trim(),
        retainerDates: String(da.retainerDates || "").trim(),
        retainerDur: String(da.retainerDur || "").trim(),
        moveCrmDatesIfPast: String(da.moveCrmDatesIfPast || "").trim(),
        noEndDateRetainerMonths: String(da.noEndDateRetainerMonths ?? effectiveTki?.no_end_date_retainer_months ?? "18").trim(),
      },
      productLines: Array.isArray(effectiveTki?.product_lines) ? effectiveTki.product_lines : [],
      productLineMappings: Array.isArray(effectiveTki?.product_line_mappings) ? effectiveTki.product_line_mappings : [],
      leadSources: clientLeadSources,
      standardLeadSources: stdLeadSources,
      leadSourceMappings: Array.isArray(effectiveTki?.lead_source_mappings) ? effectiveTki.lead_source_mappings : [],
    },
    automation: {
      postMonthEndAlertDays: fmtPostMonthEndAlertDays_(auto.postMonthEndAlertDays),
      frequencies: {
        invoices: String(auto.frequencies?.invoices || "").trim(),
        crm: String(auto.frequencies?.crm || "").trim(),
        expenses: String(auto.frequencies?.expenses || "").trim(),
      },
      invoices: {
        monthsToCompare: String(auto.invoices?.monthsToCompare || "6").trim(),
        monthsForOthers: String(auto.invoices?.monthsForOthers || "6").trim(),
        handlingMethod: String(auto.invoices?.handlingMethod || "Look for slot").trim(),
        monthTolerance: String(auto.invoices?.monthTolerance || "0").trim(),
        includeHalfThird: String(auto.invoices?.includeHalfThird || "Yes").trim(),
        defaultProjectInvoiceDetails: String(auto.invoices?.defaultProjectInvoiceDetails || "50-50").trim(),
        defaultRetainerInvoiceDate: String(auto.invoices?.defaultRetainerInvoiceDate || "28").trim(),
        defaultDaysToPay: String(auto.invoices?.defaultDaysToPay || "30").trim(),
        updateDaysToPayNewMonth: String(auto.invoices?.updateDaysToPayNewMonth || "Yes").trim(),
        createInvoiceRowsRetainers: String(auto.invoices?.createInvoiceRowsRetainers || "Yes").trim(),
        stalePushDays: fmtPushDaysSetting_(auto.invoices?.stalePushDays),
        autoMatchDrafts: fmtAutoMatchDrafts_(auto.invoices?.autoMatchDrafts),
        expectedPaymentDateMode: resolveExpectedPaymentDateMode(auto.invoices || {}),
        discrepancies: {
          missingInvoice: String(auto.invoices?.discrepancies?.missingInvoice || "Include").trim(),
          clientMismatch: String(auto.invoices?.discrepancies?.clientMismatch || "Include").trim(),
          invAmtMismatch: String(auto.invoices?.discrepancies?.invAmtMismatch || "Include").trim(),
          sentDateMismatch: String(auto.invoices?.discrepancies?.sentDateMismatch || "Include").trim(),
          duplicateInvNo: String(auto.invoices?.discrepancies?.duplicateInvNo || "Ignore").trim(),
          fullyPaidMismatch: String(auto.invoices?.discrepancies?.fullyPaidMismatch || "Include").trim(),
          statusMismatch: String(auto.invoices?.discrepancies?.statusMismatch || "Include").trim(),
          selectDuplicateOverride: String(auto.invoices?.discrepancies?.selectDuplicateOverride || "Yes").trim(),
        },
      },
      expenses: {
        monthsToCompare: String(auto.expenses?.monthsToCompare || "6").trim(),
        monthsForOthers: String(auto.expenses?.monthsForOthers || "6").trim(),
        defaultDirectCostDetails: String(auto.expenses?.defaultDirectCostDetails || "50-50").trim(),
        defaultRetainerExpenseDate: String(auto.expenses?.defaultRetainerExpenseDate || "28").trim(),
        handlingMethod: String(auto.expenses?.handlingMethod || "Look for slot").trim(),
        monthTolerance: String(auto.expenses?.monthTolerance || "0").trim(),
        stalePushDays: fmtPushDaysSetting_(auto.expenses?.stalePushDays),
        defaultDirectCostVat: fmtDefaultDirectCostVat_(auto.expenses?.defaultDirectCostVat),
        apPaymentRunConfig: extractApPaymentRunConfig(effectiveTki),
        discrepancies: {
          missingCost: String(auto.expenses?.discrepancies?.missingCost || "Include").trim(),
          duplicateAppId: String(auto.expenses?.discrepancies?.duplicateAppId || "Ignore").trim(),
          descrMismatch: String(auto.expenses?.discrepancies?.descrMismatch || "Include").trim(),
          amountMismatch: String(auto.expenses?.discrepancies?.amountMismatch || "Include").trim(),
          vatMismatch: String(auto.expenses?.discrepancies?.vatMismatch || "Include").trim(),
          recDateMismatch: String(auto.expenses?.discrepancies?.recDateMismatch || "Include").trim(),
          payDateMismatch: String(auto.expenses?.discrepancies?.payDateMismatch || "Include").trim(),
          statusMismatch: String(auto.expenses?.discrepancies?.statusMismatch || "Include").trim(),
        },
      },
      crm: {
        monthsToCompare: String(auto.crm?.monthsToCompare || "6").trim(),
        monthsForOthers: String(auto.crm?.monthsToCompare || "6").trim(),
        pipelineAddJobsToConf: String(auto.crm?.pipelineAddJobsToConf || "Yes").trim(),
        rules: {
          dashPipe: resolveEffectiveCrmRuleList("dashPipe", auto.crm?.rules?.dashPipe, { crmDrives: effectiveTki?.crm_drives }),
          dashConf: resolveEffectiveCrmRuleList("dashConf", auto.crm?.rules?.dashConf, { crmDrives: effectiveTki?.crm_drives }),
          crmPipe: resolveEffectiveCrmRuleList("crmPipe", auto.crm?.rules?.crmPipe, { crmDrives: effectiveTki?.crm_drives }),
          crmConf: resolveEffectiveCrmRuleList("crmConf", auto.crm?.rules?.crmConf, { crmDrives: effectiveTki?.crm_drives }),
        },
      },
    },
    pulse: {
      showStaffCostsRatio: String(pFlags.showStaffCostsRatio || "Yes").trim(),
      showCashMenu: String(pFlags.showCashMenu || "Yes").trim(),
      showBudget: String(pFlags.showBudget || "Yes").trim(),
      showCashflowChart: String(pFlags.showCashflowChart || "Yes").trim(),
      showLast12MonthsChart: String(pFlags.showLast12MonthsChart || "Yes").trim(),
      showTrendlines: String(pFlags.showTrendlines || "Yes").trim(),
      showLeadSourceAnalysis:
        String(pFlags.showLeadSourceAnalysis || "No").trim().toLowerCase() === "yes" ? "Yes" : "No",
      showTaxes:
        String(pFlags.showTaxes || "No").trim().toLowerCase() === "yes" ? "Yes" : "No",
      showExpansionBreakdowns:
        String(pFlags.showExpansionBreakdowns ?? "").trim().toLowerCase() === "no" ? "No" : "Yes",
    },
  };
}

function storeClientSettingsInCacheAndSetup_({
  settings,
  redisKey,
  clientName,
  masterSheetId,
  includeCrmPreview = false,
}) {
  if (includeCrmPreview) return;
  const cachedPayload =
    settings && typeof settings === "object"
      ? { ...settings, _cachedAt: new Date().toISOString() }
      : settings;
  memoryCache.set(redisKey, cachedPayload, L1_SETTINGS_TTL);

  runBackgroundTask_((async () => {
    try {
      if (!redisClient?.isOpen) {
        await ensureRedisConnected(500);
      }
      if (!redisClient?.isOpen) return;

      await redisClient.set(redisKey, JSON.stringify(cachedPayload), { EX: REDIS_SETTINGS_TTL });
      if (settings.customisation || settings.accounting || settings.crm) {
        const cleanKey = String(clientName || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
        const setupKey = `pulse:setup:${cleanKey}`;
        let existingSetup = {};
        try {
          const rawSetup = await redisClient.get(setupKey);
          if (rawSetup) existingSetup = JSON.parse(rawSetup);
        } catch { }
        const { nextSetup, revFocus, dcMode } = mergeCrmSpreadsheetIntoSetup(
          existingSetup,
          settings,
          clientName,
          masterSheetId,
          new Date().toISOString()
        );
        const excelChanged =
          String(existingSetup.excel?.driveId || "") !== String(nextSetup.excel?.driveId || "") ||
          String(existingSetup.excel?.fileId || "") !== String(nextSetup.excel?.fileId || "");
        const gsheetChanged =
          String(existingSetup.googleSheetUrl || "") !== String(nextSetup.googleSheetUrl || "");
        const toolsChanged =
          String(existingSetup.accountingTool || "") !== String(nextSetup.accountingTool || "") ||
          String(existingSetup.crmTool || "") !== String(nextSetup.crmTool || "") ||
          String(existingSetup.crmDrives || "") !== String(nextSetup.crmDrives || "");
        if (
          existingSetup.revenueFocus !== revFocus ||
          existingSetup.directCostsMode !== dcMode ||
          excelChanged ||
          gsheetChanged ||
          toolsChanged
        ) {
          await redisClient.set(setupKey, JSON.stringify(nextSetup));
          await invalidateAllClientsRedisKeys();
          if (toolsChanged) {
            await invalidateIntegrationsCache();
          }
          clearAllClientsMemoryCache();
          clearSsrClientsMemoryCache();
        }
      }
    } catch (err) {
      console.warn("⚠️ Failed to store client settings in Redis:", err.message);
    }
  })());
}

export async function getClientSettings({
  clientName,
  masterSheetId,
  clientSheetId,
  bypassCache = false,
  includeCrmPreview = false,
  forceMode = null,
}) {
  if (!clientName || !masterSheetId) {
    throw new Error("Missing required clientName or masterSheetId parameter.");
  }

  const redisKey = getSettingsRedisKey(clientName);

  // 1. Try 2-tier cache (L1 Memory -> L2 Redis) if not bypassing and not requesting full inline CRM preview
  if (!bypassCache && !includeCrmPreview && forceMode !== "grid") {
    const cleanMasterIdForInv = unwrapSheetId(masterSheetId);
    const memEntry = typeof memoryCache.getWithMeta === "function" ? memoryCache.getWithMeta(redisKey) : null;
    if (memEntry?.value && typeof memEntry.value === "object") {
      let l1Valid = true;
      const invTs = await readEffectiveCacheKeyInvalidationTs(cleanMasterIdForInv, redisKey).catch(() => 0);
      if (invTs > 0 && (memEntry.storedAt || 0) <= invTs) {
        memoryCache.del(redisKey);
        l1Valid = false;
      }
      if (l1Valid) {
        return { ...sanitizeCachedSettings_(memEntry.value), fromCache: true };
      }
    } else {
      const memCached = memoryCache.get(redisKey);
      if (memCached && typeof memCached === "object") {
        return { ...sanitizeCachedSettings_(memCached), fromCache: true };
      }
    }

    try {
      if (!redisClient?.isOpen) {
        await ensureRedisConnected(500);
      }
      if (redisClient?.isOpen) {
        const cached = await redisClient.get(redisKey);
        if (cached) {
          const parsed = JSON.parse(cached);
          memoryCache.set(redisKey, parsed, L1_SETTINGS_TTL);
          return { ...sanitizeCachedSettings_(parsed), fromCache: true };
        }
      }
    } catch (err) {
      console.warn("⚠️ Redis read error in getClientSettings:", err.message);
    }
  }

  // 1b. Relational primary path (zero Google Sheets / Virtual Proxy calls)
  const sbCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId }).catch(() => null);
  const useRelational =
    forceMode !== "grid" &&
    (forceMode === "relational" ||
      Boolean(
        sbCtx?.clientId &&
        sbCtx.masterMode === "supabase" &&
        (sbCtx.financialsReadMode === "relational" ||
          sbCtx.phase9CalcMode === "pure_relational" ||
          sbCtx.gridStorageRetired)
      ));

  if (useRelational && sbCtx?.clientId) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const [tki, syncCfg, outgRes, crmPrevGrids] = await Promise.all([
        loadTenantKeyInfo(sbCtx.clientId, { bypassCache: true, supabase: sb }).catch(() => null),
        loadTenantConnectorConfig(sbCtx, { supabase: sb }).catch(() => null),
        sb
          .from("pulse_outgoing_items")
          .select("name, raw_scalars")
          .eq("client_id", sbCtx.clientId)
          .eq("sheet_row_num", 112)
          .maybeSingle(),
        includeCrmPreview
          ? loadRelationalCrmPreviewGrids_(sbCtx).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (tki) {
        let settings = buildSettingsObjectFromRelational_({
          clientName,
          masterSheetId,
          clientSheetId: clientSheetId || sbCtx.clientSheetId || "",
          tki,
          syncCfg: syncCfg || null,
          outgRow112: outgRes?.data || null,
          nowIso: new Date().toISOString(),
        });
        if (includeCrmPreview) {
          const dfcGrid = crmPrevGrids?.dfcGrid || [];
          const crmListGrid = crmPrevGrids?.crmListGrid || [];
          const { rawCrmHeaders: prevRawHeaders, availableCrmHeaders: prevAvailHeaders } = extractCrmHeaderLists_(dfcGrid[0]);
          settings = {
            ...settings,
            crm: {
              ...settings.crm,
              rawCrmHeaders: prevRawHeaders,
              availableCrmHeaders: prevAvailHeaders,
              rawCrmRows: dfcGrid.slice(1),
              previewMappedJobs: sliceNonEmptyCrmColumns_(crmListGrid, 3, 0, 12),
              previewConfirmedJobs: sliceNonEmptyCrmColumns_(crmListGrid, 3, 103, 115),
              previewPipelineJobs: sliceNonEmptyCrmColumns_(crmListGrid, 3, 124, 136),
              crmPreviewLoaded: Boolean(crmPrevGrids),
            },
          };
        }
        if (!forceMode && !includeCrmPreview) {
          storeClientSettingsInCacheAndSetup_({
            settings,
            redisKey,
            clientName,
            masterSheetId,
            includeCrmPreview: false,
          });
        }
        return { ...settings, fromCache: false };
      }
    }
  }

  // 2. Legacy Sheets / Virtual Proxy path
  const sheets = await getSheetsClient();

  // Indices 0..24 correspond to KeyInfo and DataChgAlert ranges only (fast & lightweight)
  const coreMasterRanges = [
    "KeyInfo!A1:I22",         // [0] Main (incl. external sheet linking H3:I3 & hours per workday B22), Customisation, Date Adjust, Recharged expenses delivery % (C21:D21)
    "KeyInfo!Q1:Q10",         // [1] Q4 tool, Q8 CRM, Q9 drives
    "KeyInfo!X11:X41",        // [2] CRM connection parameters
    "KeyInfo!A120:B148",      // [3] KPI Colouring rules (120..140) & Pulse portal settings (142..148)
    "KeyInfo!AT4:AT22",       // [4] Contractors manual track
    "KeyInfo!AT24:AT40",      // [5] Other pass-through manual track
    "KeyInfo!BA2:BA180",      // [6] Accounting category mappings
    "KeyInfo!L32:N75",        // [7] CRM status mappings (Status, %, Date rule)
    "KeyInfo!B23:B37",        // [8] Product lines 1-15
    "KeyInfo!E23:F62",        // [9] Product line mappings (CRM -> PL)
    "KeyInfo!G63:G72",        // [10] Client-specific lead sources
    "KeyInfo!I32:J75",        // [11] Lead sources mappings (CRM -> Mapped)
    "KeyInfo!E1",             // [12] Template Sheet Reference URL
    "DataChgAlert!Y1:Y5",     // [13] Frequencies (Y2: Invoices, Y3: CRM, Y4: Expenses)
    "DataChgAlert!A31:J56",   // [14] Invoice & CRM monthsToCompare settings (incl. B55:B56)
    "DataChgAlert!A58:F80",   // [15] CRM discrepancy rules (Pipeline & Confirmed)
    "DataChgAlert!A100:J120", // [16] Expense settings & tolerances
    "DataChgAlert!B82",       // [17] Pipeline mode - add jobs to Conf?
    "KeyInfo!H12:I21",        // [18] Bank accounts (H: Names, I: Tool IDs, max 10, rows 12-21)
    "KeyInfo!H23:I28",        // [19] Non-cash bank accounts (H: Names, I: Tool IDs, max 6, rows 23-28)
    "KeyInfo!AW2:AW",         // [20] Chart of Accounts from accounting tool
    "KeyInfo!BE2:BE",         // [21] Full list of P&L categories
    "KeyInfo!G32:G60",        // [22] Standard lead sources
    "KeyInfo!BG2:BG",         // [23] Remaining unmapped P&L categories
    "KeyInfo!X5"              // [24] QuickBooks tax region
  ];

  const [masterResp, masterFormulaResp, sparse] = await Promise.all([
    withRetry(() => sheets.spreadsheets.values.batchGet({
      spreadsheetId: masterSheetId,
      ranges: coreMasterRanges,
      valueRenderOption: "FORMATTED_VALUE"
    })),
    withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: masterSheetId,
      range: "KeyInfo!A120",
      valueRenderOption: "FORMULA"
    })).catch(() => ({ data: { values: [[""]] } })),
    readSparseTabsFromSupabase_({ clientName, masterSheetId, clientSheetId })
  ]);

  // Build fallback batchGet only for any sparse tabs not satisfied by Supabase JSONB path reads
  const fallbackMasterRanges = [];
  const fallbackIndexMap = {};
  const addFallbackMaster = (key, range) => {
    fallbackIndexMap[key] = fallbackMasterRanges.length;
    fallbackMasterRanges.push(range);
  };

  if (!sparse.invAppList) {
    addFallbackMaster("invF1", "InvAppList!F1");
    addFallbackMaster("invSample", "InvAppList!N4:N20");
  }
  if (sparse.jnlAppList === null) {
    addFallbackMaster("expStatus", "JnlAppList!F2");
  }
  if (!sparse.crmListRow2) {
    addFallbackMaster("crmFields", "CRMList!AB2:AN2");
    addFallbackMaster("crmFormats", "CRMList!A2:M2");
    addFallbackMaster("crmConfDef", "CRMList!DD2:DH2");
    addFallbackMaster("crmPipeExcl", "CRMList!EE2");
  }
  if (includeCrmPreview) {
    addFallbackMaster("crmDataAll", "DataFromCRM!A1:ZZ");
    addFallbackMaster("crmPreviewMapped", "CRMList!A4:M");
    addFallbackMaster("crmPreviewConf", "CRMList!CZ4:DL");
    addFallbackMaster("crmPreviewPipe", "CRMList!DU4:EG");
  } else if (!sparse.dataFromCrmRow1) {
    addFallbackMaster("crmHeadersOnly", "DataFromCRM!A1:ZZ1");
  }

  const needClientFallback = Boolean(clientSheetId && sparse.outgoingsA112 === null);
  const [fallbackMasterResp, fallbackClientResp] = await Promise.all([
    fallbackMasterRanges.length > 0
      ? withRetry(() => sheets.spreadsheets.values.batchGet({
        spreadsheetId: masterSheetId,
        ranges: fallbackMasterRanges,
        valueRenderOption: "FORMATTED_VALUE"
      }))
      : Promise.resolve({ data: { valueRanges: [] } }),
    needClientFallback
      ? withRetry(() => sheets.spreadsheets.values.batchGet({
        spreadsheetId: clientSheetId,
        ranges: ["Outgoings!A112"],
        valueRenderOption: "FORMATTED_VALUE"
      })).catch(() => ({ data: { valueRanges: [] } }))
      : Promise.resolve({ data: { valueRanges: [] } })
  ]);

  const mVals = masterResp.data.valueRanges || [];
  const fmVals = fallbackMasterResp.data?.valueRanges || [];
  const cVals = fallbackClientResp.data?.valueRanges || [];
  const getFb = (key) => (fallbackIndexMap[key] !== undefined ? fmVals[fallbackIndexMap[key]]?.values : undefined);

  const keyA1F20 = mVals[0]?.values || [];
  const keyQ1Q10 = mVals[1]?.values || [];
  const keyX11X41 = mVals[2]?.values || [];
  const keyA120B141 = mVals[3]?.values || [];
  const keyATContr = mVals[4]?.values || [];
  const keyATPass = mVals[5]?.values || [];
  const keyBA = mVals[6]?.values || [];
  const keyL32N75 = mVals[7]?.values || [];
  const keyB23B37 = mVals[8]?.values || [];
  const keyE23F62 = mVals[9]?.values || [];
  const keyG63G72 = mVals[10]?.values || [];
  const keyI32J75 = mVals[11]?.values || [];
  const keyE1 = mVals[12]?.values?.[0]?.[0] || "";

  const dcaY1Y5 = mVals[13]?.values || [];
  const dcaInv = mVals[14]?.values || [];
  const dcaCrmRules = mVals[15]?.values || [];
  const dcaExp = mVals[16]?.values || [];
  const dcaB82 = mVals[17]?.values?.[0]?.[0] || "";
  const keyH12I21 = mVals[18]?.values || [];
  const keyH23I28 = mVals[19]?.values || [];
  const keyX5 = String(mVals[24]?.values?.[0]?.[0] || "").trim();

  const invF1 = sparse.invAppList
    ? sparse.invAppList.invF1
    : String(getFb("invF1")?.[0]?.[0] || "StripPre").trim();
  const rawInvRows = sparse.invAppList
    ? sparse.invAppList.rawInvRows
    : (getFb("invSample") || []);
  const sampleInvoiceNumbers = Array.from(new Set(
    rawInvRows.map(r => String(r[0] || "").trim()).filter(v => v && !v.startsWith("#"))
  )).slice(0, 5);

  const expStatusMapping = sparse.jnlAppList !== null
    ? sparse.jnlAppList
    : (String(getFb("expStatus")?.[0]?.[0] || "Actual").trim() || "Actual");

  const crmMappedCols = sparse.crmListRow2
    ? sparse.crmListRow2.crmMappedCols
    : (getFb("crmFields")?.[0] || []).map(c => String(c || "").trim());
  const crmFormatRules = sparse.crmListRow2
    ? sparse.crmListRow2.crmFormatRules
    : (getFb("crmFormats")?.[0] || []).map(c => String(c || "").trim());

  const isJobCostingSheet =
    String(keyA1F20[10]?.[3] || "").trim().toLowerCase() === "jobcosting";
  const fieldMappings = CRM_PULSE_FIELDS.map((f, idx) => ({
    key: f.key,
    label: resolveCrmPulseFieldLabel_(f, isJobCostingSheet),
    crmField: crmMappedCols[idx] || "",
    formatRule: crmFormatRules[idx] !== undefined && crmFormatRules[idx] !== "" ? crmFormatRules[idx] : f.defaultFormat
  }));

  const dd2dh2 = getFb("crmConfDef")?.[0] || [];
  const confirmedLikelihood = sparse.crmListRow2
    ? sparse.crmListRow2.confirmedLikelihood
    : String(dd2dh2[0] || "").trim(); // DD2
  const confirmedStatus = sparse.crmListRow2
    ? sparse.crmListRow2.confirmedStatus
    : String(dd2dh2[2] || "").trim(); // DF2
  const confirmedOperator = sparse.crmListRow2
    ? sparse.crmListRow2.confirmedOperator
    : String(dd2dh2[4] || "Or").trim(); // DH2
  const pipelineExcludedStatuses = sparse.crmListRow2
    ? sparse.crmListRow2.pipelineExcludedStatuses
    : String(getFb("crmPipeExcl")?.[0]?.[0] || "").trim(); // EE2

  let rawCrmHeaders = [];
  let availableCrmHeaders = [];
  let rawCrmRows = [];
  let previewMappedJobs = [];
  let previewConfirmedJobs = [];
  let previewPipelineJobs = [];
  let crmPreviewLoaded = false;

  if (includeCrmPreview) {
    const rawCrmData = getFb("crmDataAll") || [];
    ({ rawCrmHeaders, availableCrmHeaders } = extractCrmHeaderLists_(rawCrmData[0]));
    rawCrmRows = rawCrmData.slice(1);
    previewMappedJobs = (getFb("crmPreviewMapped") || []).filter(r => r && r.some(cell => String(cell).trim() !== ""));
    previewConfirmedJobs = (getFb("crmPreviewConf") || []).filter(r => r && r.some(cell => String(cell).trim() !== ""));
    previewPipelineJobs = (getFb("crmPreviewPipe") || []).filter(r => r && r.some(cell => String(cell).trim() !== ""));
    crmPreviewLoaded = true;
  } else {
    ({ rawCrmHeaders, availableCrmHeaders } = extractCrmHeaderLists_(sparse.dataFromCrmRow1 || getFb("crmHeadersOnly")?.[0]));
  }

  // Check if A120 is an IMPORTRANGE formula
  const formulaA120 = String(masterFormulaResp.data?.values?.[0]?.[0] || "");
  const isKpiParentFormula = formulaA120.toLowerCase().includes("importrange");

  // Client Outgoings range
  const outgoingsA112 = sparse.outgoingsA112 !== null
    ? sparse.outgoingsA112
    : (String(cVals[0]?.values?.[0]?.[0] ?? "0%").trim() || "0%");

  // Pulse portal settings from KeyInfo!B143:B148 (rows 23..28 of KeyInfo!A120:B148) with Supabase lookup
  let pulseDbFlags = null;
  const sheetPulseVals = [23, 24, 25, 26, 27, 28].map((idx) => String(keyA120B141[idx]?.[1] || "").trim());
  try {
    const sb = getSupabaseAdmin();
    if (sb && clientName) {
      const { data: tkiRows } = await sb
        .from("tenant_key_info")
        .select("portal_feature_flags")
        .eq("client_name", clientName)
        .limit(1);
      pulseDbFlags = tkiRows?.[0]?.portal_feature_flags || null;
    }
  } catch (_) { }

  // --------------------------------------------------------------------------
  // Parse Accounting Categories Mapping (BA2:BA180)
  // --------------------------------------------------------------------------
  const getSliceValues = (startRow, endRow) => {
    const out = [];
    for (let r = startRow; r <= endRow; r++) {
      const idx = r - 2; // BA2 is index 0
      const val = String(keyBA[idx]?.[0] || "").trim();
      if (val) out.push(val);
    }
    return out;
  };

  const accountingMappings = {
    revenue: getSliceValues(2, 17),
    cosStaffCosts: getSliceValues(19, 28),
    nonCosStaffCosts: getSliceValues(35, 43),
    corporationTax: getSliceValues(50, 52),
    depreciation: getSliceValues(54, 56),
    otherCostOfSale: getSliceValues(59, 78),
    nonOperatingIncome: getSliceValues(81, 93),
    nonOperatingExpenses: getSliceValues(101, 110),
    ignore: getSliceValues(128, 180)
  };

  const chartOfAccounts = (mVals[20]?.values || [])
    .map(r => String(r[0] || "").trim())
    .filter(Boolean);

  const plCategories = (mVals[21]?.values || [])
    .map(r => String(r[0] || "").trim())
    .filter(Boolean);

  const standardLeadSources = (mVals[22]?.values || [])
    .map(r => String(r[0] || "").trim())
    .filter(Boolean);

  const sheetRemainingCategories = (mVals[23]?.values || [])
    .map(r => String(r[0] || "").trim())
    .filter(Boolean);

  // --------------------------------------------------------------------------
  // Parse CRM Status Mappings (KeyInfo!L32:N75)
  // --------------------------------------------------------------------------
  const crmStatusMappings = [];
  (keyL32N75 || []).forEach(row => {
    const status = String(row[0] || "").trim();
    if (status) {
      crmStatusMappings.push({
        status,
        likelihood: String(row[1] || "").trim(),
        startDateRule: String(row[2] || "").trim()
      });
    }
  });

  // --------------------------------------------------------------------------
  // Parse Product Lines & Mappings (B23:B37, E23:F62)
  // --------------------------------------------------------------------------
  const productLines = (keyB23B37 || []).map(r => String(r[0] || "").trim()).filter(Boolean);
  const productLineMappings = [];
  (keyE23F62 || []).forEach(row => {
    const crmProductLine = String(row[0] || "").trim();
    const mappedTo = String(row[1] || "").trim();
    if (crmProductLine || mappedTo) {
      productLineMappings.push({ crmProductLine, mappedTo });
    }
  });

  // --------------------------------------------------------------------------
  // Parse Lead Sources & Mappings (G63:G72, I32:J75)
  // --------------------------------------------------------------------------
  const leadSources = (keyG63G72 || []).map(r => String(r[0] || "").trim()).filter(Boolean);
  const leadSourceMappings = [];
  (keyI32J75 || []).forEach(row => {
    const crmSource = String(row[0] || "").trim();
    const mappedTo = String(row[1] || "").trim();
    if (crmSource || mappedTo) {
      leadSourceMappings.push({ crmSource, mappedTo });
    }
  });

  // --------------------------------------------------------------------------
  // Parse CRM Discrepancy Rules (DataChgAlert!A58:F80)
  // --------------------------------------------------------------------------
  // dcaCrmRules row indices:
  // row 0: headers
  // row 1..8: Dashboard compare (A59:C66 for Pipeline, D59:F66 for Confirmed)
  // row 14: CRM compare headers
  // row 15..22: CRM compare (A72:C79 for Pipeline, D72:F79 for Confirmed)
  const parseRuleRows = (startIdx, count, colOffset) => {
    const list = [];
    for (let i = startIdx; i < startIdx + count; i++) {
      const row = dcaCrmRules[i] || [];
      const label = String(row[colOffset] || "").trim();
      const gasAction = String(row[colOffset + 1] || "Include").trim();
      const pmaAction = String(row[colOffset + 2] || "Include").trim();
      if (label) {
        list.push({ label, gasAction, pmaAction });
      }
    }
    return list;
  };

  const crmDiscrepancyRules = {
    dashPipe: parseRuleRows(1, 8, 0),
    dashConf: parseRuleRows(1, 8, 3),
    crmPipe: parseRuleRows(14, 8, 0),
    crmConf: parseRuleRows(14, 8, 3)
  };

  const legacyTki = sbCtx?.clientId
    ? await loadTenantKeyInfo(sbCtx.clientId, { bypassCache: true }).catch(() => null)
    : null;
  const legacyAuto = legacyTki?.automation_config || {};
  const legacyTaxReserveDetails = normalizeTaxReserveDetailsList_(legacyTki?.key_info_extra?.trackedTaxReserveAccounts);

  // --------------------------------------------------------------------------
  // Build Normalized Settings Payload
  // --------------------------------------------------------------------------
  const settings = {
    clientName,
    masterSheetId,
    clientSheetId: clientSheetId || "",
    lastSyncedAt: new Date().toISOString(),

    // 1. MAIN (Admin Only)
    main: {
      pulseStartDate: String(keyA1F20[1]?.[1] || "").trim(), // B2
      vatQuarters: String(keyA1F20[5]?.[1] || "").trim(),    // B6
      vatPaymentScheme: String(keyA1F20[7]?.[1] || "").trim(), // B8
      vatRate: String(keyA1F20[8]?.[1] || "").trim(),        // B9
      payeCycle: String(keyA1F20[11]?.[1] || "").trim(),     // B12
      employmentAllowanceEligible: String(keyA1F20[17]?.[1] || "").trim(), // B18
      employmentAllowanceAmount: String(keyA1F20[18]?.[1] || "").trim(),   // B19
      contractorsHandling: normalizeContractorsHandling_(keyA1F20[19]?.[1], "Notes metadata"), // B20
      useGrossProfitMethod: normalizeYesNo_(keyA1F20[15]?.[1], "Yes"),     // B16
      revenueSpreadMethod: normalizeRevenueSpreadMethod_(keyA1F20[14]?.[3], "EvenByMonth"), // D15
      unevenSplit: normalizeYesNo_(keyA1F20[15]?.[3], "Yes"),              // D16
      qbTaxRegion: normalizeQbTaxRegion_(keyX5),                           // X5
      hoursPerWorkday: String(normalizeHoursPerWorkday_(keyA1F20[21]?.[1], 7.5)), // B22
      primaryCurrency: String(keyA1F20[16]?.[1] || "").trim(), // B17
      externalSheetLinking: String(keyA1F20[2]?.[8] || "No").trim().toLowerCase() === "yes" ? "Yes" : "No", // I3
    },

    // 2. CUSTOMISATION
    customisation: {
      revenueFocus: String(keyA1F20[14]?.[1] || "Revenue").trim(), // B15
      directCostsMode: String(keyA1F20[14]?.[1] || "Revenue").trim() === "Income"
        ? "Pass-through"
        : (String(keyA1F20[7]?.[3] || "Contractors").trim() === "Pass-through" ? "Pass-through" : "Contractors"), // D8
      taxPaymentMethod: String(keyA1F20[9]?.[1] || "Standard").trim(), // B10
      currencySymbol: String(keyA1F20[3]?.[3] || "£").trim(),      // D4
      thousandsSeparator: String(keyA1F20[4]?.[3] || ",").trim(),  // D5
      invoiceMethod: "Whole",   // F8
      profitSharePercent: String(keyA1F20[10]?.[5] || "0%").trim(), // F11
      profitShareAccrual: String(keyA1F20[11]?.[5] || "Monthly").trim(), // F12
      profitSharePayment: String(keyA1F20[12]?.[5] || "YearlyM13").trim(), // F13
      makingUpCostOfSalePercent: outgoingsA112, // Client Outgoings!A112
      kpiColouring: {
        isParentFormula: isKpiParentFormula,
        parentTemplateUrl: keyE1,
        grossProfit: {
          greenAbove: String(keyA120B141[3]?.[1] || "").trim(),   // B123
          orangeAbove: String(keyA120B141[4]?.[1] || "").trim()   // B124
        },
        overheads: {
          redAbove: String(keyA120B141[8]?.[1] || "").trim(),     // B128
          greenAbove: String(keyA120B141[9]?.[1] || "").trim()    // B129
        },
        operatingProfit: {
          greenAbove: String(keyA120B141[13]?.[1] || "").trim(),  // B133
          orangeAbove: String(keyA120B141[14]?.[1] || "").trim()  // B134
        },
        staffCostsRatio: {
          redAbove: String(keyA120B141[18]?.[1] || "").trim(),    // B138
          orangeAbove: String(keyA120B141[19]?.[1] || "").trim(), // B139
          greenAbove: String(keyA120B141[20]?.[1] || "").trim()   // B140
        }
      }
    },

    // 3. ACCOUNTING
    accounting: {
      toolInUse: String(keyQ1Q10[3]?.[0] || "None").trim(), // Q4
      invoiceNumberFormatting: invF1 || "StripPre",
      sampleInvoiceNumbers: sampleInvoiceNumbers,
      expenseStatusMapping: expStatusMapping,
      bankAccounts: (keyH12I21 || [])
        .map(r => String(r[0] || "").trim())
        .filter(n => n && !n.toLowerCase().includes("non-cash") && !n.endsWith(":")),
      bankAccountIds: (keyH12I21 || []).map(r => String(r[1] || "").trim()),
      bankAccountDetails: (keyH12I21 || [])
        .map(r => ({
          name: String(r[0] || "").trim(),
          id: String(r[1] || "").trim()
        }))
        .filter(d => d.name && !d.name.toLowerCase().includes("non-cash") && !d.name.endsWith(":")),
      taxReserveBankAccounts: legacyTaxReserveDetails.map((d) => d.name),
      taxReserveBankAccountIds: legacyTaxReserveDetails.map((d) => d.id),
      taxReserveBankAccountDetails: legacyTaxReserveDetails,
      nonCashBankAccounts: (keyH23I28 || [])
        .map(r => String(r[0] || "").trim())
        .filter(n => n && !n.toLowerCase().includes("non-cash bank accounts") && !n.endsWith(":")),
      nonCashBankAccountIds: (keyH23I28 || []).map(r => String(r[1] || "").trim()),
      nonCashBankAccountDetails: (keyH23I28 || [])
        .map(r => ({
          name: String(r[0] || "").trim(),
          id: String(r[1] || "").trim()
        }))
        .filter(d => d.name && !d.name.toLowerCase().includes("non-cash bank accounts") && !d.name.endsWith(":")),
      contractorsManual: (keyATContr || []).map(r => String(r[0] || "").trim()).filter(Boolean),
      passThroughManual: (keyATPass || []).map(r => String(r[0] || "").trim()).filter(Boolean),
      rechargedExpensesDeliveryPct: (() => {
        const raw = String(keyA1F20[20]?.[3] ?? "").trim();
        return raw === "0" || raw === "0%" || raw === "0.0%" ? "0%" : "100%";
      })(),
      chartOfAccounts,
      plCategories,
      sheetRemainingCategories,
      mappings: accountingMappings
    },

    // 4. CRM
    crm: (() => {
      const rawX11 = sanitizeCrmGoogleSheetUrl_(keyX11X41[0]?.[0]);
      const rawX14 = String(keyX11X41[3]?.[0] || "").trim();
      const isX14LegacyUrl =
        Boolean(rawX14) &&
        !/^\d{1,4}$/.test(rawX14) &&
        (rawX14.includes("docs.google.com") || /^[A-Za-z0-9_-]{15,120}$/.test(rawX14));
      return {
        toolInUse: String(keyQ1Q10[7]?.[0] || "None").trim(), // Q8
        crmDrives: String(keyQ1Q10[8]?.[0] || "Pipeline").trim(), // Q9
        googleSheetUrl: rawX11 || (isX14LegacyUrl ? rawX14 : ""), // X11 (safe fallback only when legacy X14 holds a Sheet URL/ID)
        googleSheetTab: String(keyX11X41[1]?.[0] || keyX11X41[4]?.[0] || "").trim(),   // X12 (fallback to legacy X15)
        googleSheetKeyHeaders: String(keyX11X41[2]?.[0] || "").trim(),                 // X13
        googleSheetHeaderRow: /^\d{1,4}$/.test(rawX14) ? rawX14 : "1",                 // X14
        clickUpListId: String(keyX11X41[5]?.[0] || "").trim(),    // X16
        clickUpViewId: String(keyX11X41[6]?.[0] || "").trim(),    // X17
        mondayBoardId: String(keyX11X41[13]?.[0] || "").trim(),   // X24
        attioListId: String(legacyTki?.crm_connection_config?.attioListId || "").trim(),
        notionDatabaseId: String(legacyTki?.crm_connection_config?.notionDatabaseId || "").trim(),
        airtableBaseId: String(legacyTki?.crm_connection_config?.airtableBaseId || "").trim(),
        airtableTableId: String(legacyTki?.crm_connection_config?.airtableTableId || "").trim(),
        asanaProjectGid: String(legacyTki?.crm_connection_config?.asanaProjectGid || "").trim(),
        hubspotPipelineId: String(legacyTki?.crm_connection_config?.hubspotPipelineId || "").trim(),
        pipedrivePipelineId: String(legacyTki?.crm_connection_config?.pipedrivePipelineId || "").trim(),
        closePipelineId: String(legacyTki?.crm_connection_config?.closePipelineId || "").trim(),
        capsulePipelineId: String(legacyTki?.crm_connection_config?.capsulePipelineId || "").trim(),
        zohoPipelineName: String(legacyTki?.crm_connection_config?.zohoPipelineName || "").trim(),
        excel: {
          azureTenantId: String(keyX11X41[22]?.[0] || "").trim(), // X33
          azureClientId: String(keyX11X41[23]?.[0] || "").trim(), // X34
          azureClientSecret: String(keyX11X41[24]?.[0] || "").trim() ? "••••••••" : "", // X35 (masked)
          driveId: String(keyX11X41[25]?.[0] || "").trim(),       // X36
          fileId: String(keyX11X41[26]?.[0] || "").trim(),        // X37
          worksheetName: String(keyX11X41[27]?.[0] || "").trim(), // X38
          range: String(keyX11X41[28]?.[0] || "").trim(),         // X39
          columnRow: String(keyX11X41[29]?.[0] || "").trim(),     // X40
          keyHeaders: String(keyX11X41[30]?.[0] || "").trim()     // X41
        },
        fieldMappings,
        ...(() => {
          const normCommCfg = normalizeClientCommissionsConfig(legacyTki?.key_info_extra?.commissions);
          return {
            commissionFieldMappings: normCommCfg.crmFieldMappings,
            commissionDefaults: extractCrmCommissionDefaults_(normCommCfg),
          };
        })(),
        rawCrmHeaders,
        availableCrmHeaders,
        rawCrmRows,
        jobDefinitions: {
          confirmedLikelihood,
          confirmedStatus,
          confirmedOperator: confirmedOperator || "Or",
          pipelineExcludedStatuses
        },
        previewMappedJobs,
        previewConfirmedJobs,
        previewPipelineJobs,
        crmPreviewLoaded
      };
    })(),

    // 5. CRM STATUS MAPPING
    crmStatusMapping: crmStatusMappings,

    // 6. JOBS (Date Adjustment, Product Lines, Lead Sources, Job Costing Style)
    jobs: {
      jobCostingStyle: String(keyA1F20[10]?.[3] || "Standard").trim() || "Standard", // D11
      standardChargeOutRate: String(keyA1F20[11]?.[3] || "2750").trim(),            // D12
      contractorDayRate: String(keyA1F20[12]?.[3] || "2000").trim(),                // D13
      dateAdjustment: {
        projectStartDate: String(keyA1F20[14]?.[5] || "").trim(), // F15
        projectEndDate: String(keyA1F20[15]?.[5] || "").trim(),   // F16
        retainerDates: String(keyA1F20[16]?.[5] || "").trim(),    // F17
        retainerDur: String(keyA1F20[17]?.[5] || "").trim(),      // F18
        moveCrmDatesIfPast: String(keyA1F20[18]?.[5] || "").trim(), // F19
        noEndDateRetainerMonths: String(keyA1F20[17]?.[3] || "18").trim() // D18
      },
      productLines: productLines,
      productLineMappings: productLineMappings,
      leadSources: leadSources,
      standardLeadSources: standardLeadSources,
      leadSourceMappings: leadSourceMappings
    },

    // 7. AUTOMATION (Admin Only)
    automation: {
      postMonthEndAlertDays: fmtPostMonthEndAlertDays_(legacyAuto.postMonthEndAlertDays),
      frequencies: {
        invoices: String(dcaY1Y5[1]?.[0] || "").trim(), // Y2
        crm: String(dcaY1Y5[2]?.[0] || "").trim(),      // Y3
        expenses: String(dcaY1Y5[3]?.[0] || "").trim()  // Y4
      },
      invoices: {
        monthsToCompare: String(dcaInv[1]?.[1] || "6").trim(),     // B32
        monthsForOthers: String(dcaInv[2]?.[1] || "6").trim(),     // B33
        handlingMethod: String(dcaInv[8]?.[3] || "Look for slot").trim(), // D39
        monthTolerance: String(dcaInv[8]?.[5] || "0").trim(),      // F39
        includeHalfThird: String(dcaInv[8]?.[7] || "Yes").trim(),  // H39
        defaultProjectInvoiceDetails: String(dcaInv[19]?.[1] || "50-50").trim(), // B50
        defaultRetainerInvoiceDate: String(dcaInv[20]?.[1] || "28").trim(),      // B51
        defaultDaysToPay: String(dcaInv[21]?.[1] || "30").trim(),                // B52
        updateDaysToPayNewMonth: String(dcaInv[16]?.[1] || "Yes").trim(),        // B47
        createInvoiceRowsRetainers: String(dcaInv[17]?.[1] || "Yes").trim(),     // B48
        stalePushDays: fmtPushDaysSetting_(legacyAuto.invoices?.stalePushDays),
        autoMatchDrafts: fmtAutoMatchDrafts_(legacyAuto.invoices?.autoMatchDrafts),
        expectedPaymentDateMode: resolveExpectedPaymentDateMode(legacyAuto.invoices || {}),
        discrepancies: {
          missingInvoice: String(dcaInv[8]?.[1] || "Include").trim(),  // B39
          clientMismatch: String(dcaInv[9]?.[1] || "Include").trim(),  // B40
          invAmtMismatch: String(dcaInv[10]?.[1] || "Include").trim(), // B41
          sentDateMismatch: String(dcaInv[11]?.[1] || "Include").trim(), // B42
          duplicateInvNo: String(dcaInv[12]?.[1] || "Ignore").trim(),  // B43
          fullyPaidMismatch: String(dcaInv[13]?.[1] || "Include").trim(), // B44
          statusMismatch: String(dcaInv[14]?.[1] || "Include").trim(), // B45
          selectDuplicateOverride: String(dcaInv[15]?.[1] || "Yes").trim() // B46
        }
      },
      expenses: {
        monthsToCompare: String(dcaExp[1]?.[1] || "6").trim(),      // B101
        monthsForOthers: String(dcaExp[2]?.[1] || "6").trim(),      // B102
        defaultDirectCostDetails: String(dcaExp[5]?.[1] || "50-50").trim(), // B105
        defaultRetainerExpenseDate: String(dcaExp[6]?.[1] || "28").trim(),   // B106
        handlingMethod: String(dcaExp[11]?.[7] || "Look for slot").trim(),   // H111
        monthTolerance: String(dcaExp[11]?.[9] || "0").trim(),      // J111
        stalePushDays: fmtPushDaysSetting_(legacyAuto.expenses?.stalePushDays),
        defaultDirectCostVat: fmtDefaultDirectCostVat_(legacyAuto.expenses?.defaultDirectCostVat),
        apPaymentRunConfig: normalizeApPaymentRunConfig(legacyAuto.expenses?.apPaymentRunConfig),
        discrepancies: {
          missingCost: String(dcaExp[11]?.[1] || "Include").trim(),     // B111
          duplicateAppId: String(dcaExp[12]?.[1] || "Ignore").trim(),   // B112
          descrMismatch: String(dcaExp[13]?.[1] || "Include").trim(),   // B113
          amountMismatch: String(dcaExp[14]?.[1] || "Include").trim(),  // B114
          vatMismatch: String(dcaExp[15]?.[1] || "Include").trim(),     // B115
          recDateMismatch: String(dcaExp[16]?.[1] || "Include").trim(), // B116
          payDateMismatch: String(dcaExp[17]?.[1] || "Include").trim(), // B117
          statusMismatch: String(dcaExp[18]?.[1] || "Include").trim()   // B118
        }
      },
      crm: {
        monthsToCompare: String(dcaInv[24]?.[1] || "6").trim(), // B55
        monthsForOthers: String(dcaInv[24]?.[1] || "6").trim(), // Automatically matches B55
        pipelineAddJobsToConf: String(dcaB82 || "Yes").trim(),  // B82
        rules: crmDiscrepancyRules
      }
    },

    // 8. PULSE (KeyInfo!B143:B148 & tenant_key_info.portal_feature_flags)
    pulse: {
      showStaffCostsRatio: String(sheetPulseVals[0] || pulseDbFlags?.showStaffCostsRatio || "Yes").trim(), // B143
      showCashMenu: String(sheetPulseVals[1] || pulseDbFlags?.showCashMenu || "Yes").trim(),               // B144
      showBudget: String(sheetPulseVals[2] || pulseDbFlags?.showBudget || "Yes").trim(),                   // B145
      showCashflowChart: String(sheetPulseVals[3] || pulseDbFlags?.showCashflowChart || "Yes").trim(),     // B146
      showLast12MonthsChart: String(sheetPulseVals[4] || pulseDbFlags?.showLast12MonthsChart || "Yes").trim(), // B147
      showTrendlines: String(sheetPulseVals[5] || pulseDbFlags?.showTrendlines || "Yes").trim(),           // B148
      showLeadSourceAnalysis:
        String(pulseDbFlags?.showLeadSourceAnalysis || "No").trim().toLowerCase() === "yes" ? "Yes" : "No",
      showTaxes:
        String(pulseDbFlags?.showTaxes || "No").trim().toLowerCase() === "yes" ? "Yes" : "No",
      showExpansionBreakdowns:
        String(pulseDbFlags?.showExpansionBreakdowns ?? "").trim().toLowerCase() === "no" ? "No" : "Yes"
    }
  };

  // 3. Save to L1 Memory immediately & defer L2 Redis + setup reconciliation in background
  if (!forceMode) {
    storeClientSettingsInCacheAndSetup_({
      settings,
      redisKey,
      clientName,
      masterSheetId,
      includeCrmPreview,
    });
  }

  return { ...settings, fromCache: false };
}

async function loadRelationalCrmPreviewGrids_(supaCtx) {
  const bundle = await preloadClientRelationalMasterBundle(supaCtx, {
    source: "db",
    tabs: ["DataFromCRM", "CRMList"],
  });
  const [rawDfc, rawCrmList] = await Promise.all([
    reconstructRelationalMasterTabFromBundle(bundle, "DataFromCRM", supaCtx),
    reconstructRelationalMasterTabFromBundle(bundle, "CRMList", supaCtx),
  ]);
  const dfcGrid = Array.isArray(rawDfc) ? formatGridForDisplay("master", "DataFromCRM", rawDfc, 0, 0, rawDfc) : [];
  const crmListGrid = Array.isArray(rawCrmList) ? formatGridForDisplay("master", "CRMList", rawCrmList, 0, 0, rawCrmList) : [];
  return { dfcGrid, crmListGrid, bundle };
}

function sliceNonEmptyCrmColumns_(grid, startRow0, startCol0, endCol0) {
  const out = [];
  for (let r = startRow0; r < (grid?.length || 0); r++) {
    const row = Array.isArray(grid[r]) ? grid[r] : [];
    const sliced = [];
    let lastNonEmpty = -1;
    for (let c = startCol0; c <= endCol0; c++) {
      const val = row[c] ?? "";
      sliced.push(val);
      if (String(val).trim() !== "") lastNonEmpty = sliced.length - 1;
    }
    if (lastNonEmpty >= 0) {
      out.push(sliced.slice(0, lastNonEmpty + 1));
    }
  }
  return out;
}

function isPureRelationalMasterCtx_(supaCtx) {
  return Boolean(
    supaCtx?.clientId &&
    (supaCtx.masterMode === "supabase" ||
      supaCtx.masterReadMode === "relational" ||
      supaCtx.gridStorageRetired ||
      supaCtx.phase9CalcMode === "pure_relational")
  );
}

/**
 * Lazily loads heavy CRM raw rows and preview job tables (DataFromCRM + CRMList)
 * on demand when the user navigates to the CRM or Jobs settings sections.
 */
export async function getClientCrmPreview({ clientName, masterSheetId, bypassCache = false }) {
  if (!clientName || !masterSheetId) {
    throw new Error("Missing required clientName or masterSheetId parameter.");
  }

  const crmPreviewKey = getCrmPreviewRedisKey(clientName);

  if (!bypassCache) {
    const memCached = memoryCache.get(crmPreviewKey);
    if (memCached && typeof memCached === "object" && Array.isArray(memCached.rawCrmHeaders)) {
      return { ...memCached, fromCache: true };
    }

    try {
      if (!redisClient?.isOpen) {
        await ensureRedisConnected(500);
      }
      if (redisClient?.isOpen) {
        const cached = await redisClient.get(crmPreviewKey);
        if (cached) {
          const parsed = JSON.parse(cached);
          if (parsed && typeof parsed === "object" && Array.isArray(parsed.rawCrmHeaders)) {
            memoryCache.set(crmPreviewKey, parsed, L1_SETTINGS_TTL);
            return { ...parsed, fromCache: true };
          }
        }
      }
    } catch (err) {
      console.warn("⚠️ Redis read error in getClientCrmPreview:", err.message);
    }
  }

  const cleanMasterId = unwrapSheetId(masterSheetId);
  const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: cleanMasterId }).catch(() => null);

  let rawCrmHeaders = [];
  let availableCrmHeaders = [];
  let rawCrmRows = [];
  let previewMappedJobs = [];
  let previewConfirmedJobs = [];
  let previewPipelineJobs = [];

  if (isPureRelationalMasterCtx_(supaCtx)) {
    const { dfcGrid, crmListGrid } = await loadRelationalCrmPreviewGrids_(supaCtx);
    ({ rawCrmHeaders, availableCrmHeaders } = extractCrmHeaderLists_(dfcGrid[0]));
    rawCrmRows = dfcGrid.slice(1);
    previewMappedJobs = sliceNonEmptyCrmColumns_(crmListGrid, 3, 0, 12);
    previewConfirmedJobs = sliceNonEmptyCrmColumns_(crmListGrid, 3, 103, 115);
    previewPipelineJobs = sliceNonEmptyCrmColumns_(crmListGrid, 3, 124, 136);
  } else {
    const sheets = await getSheetsClient();
    const crmResp = await withRetry(() => sheets.spreadsheets.values.batchGet({
      spreadsheetId: cleanMasterId,
      ranges: [
        "DataFromCRM!A1:ZZ",
        "CRMList!A4:M",
        "CRMList!CZ4:DL",
        "CRMList!DU4:EG"
      ],
      valueRenderOption: "FORMATTED_VALUE"
    }));

    const cVals = crmResp.data.valueRanges || [];
    const rawCrmData = cVals[0]?.values || [];
    ({ rawCrmHeaders, availableCrmHeaders } = extractCrmHeaderLists_(rawCrmData[0]));
    rawCrmRows = rawCrmData.slice(1);
    previewMappedJobs = (cVals[1]?.values || []).filter(r => r && r.some(cell => String(cell).trim() !== ""));
    previewConfirmedJobs = (cVals[2]?.values || []).filter(r => r && r.some(cell => String(cell).trim() !== ""));
    previewPipelineJobs = (cVals[3]?.values || []).filter(r => r && r.some(cell => String(cell).trim() !== ""));
  }

  const payload = {
    rawCrmHeaders,
    availableCrmHeaders,
    rawCrmRows,
    previewMappedJobs,
    previewConfirmedJobs,
    previewPipelineJobs,
    loadedAt: new Date().toISOString()
  };

  memoryCache.set(crmPreviewKey, payload, L1_SETTINGS_TTL);

  runBackgroundTask_((async () => {
    try {
      if (!redisClient?.isOpen) {
        await ensureRedisConnected(500);
      }
      if (redisClient?.isOpen) {
        await redisClient.set(crmPreviewKey, JSON.stringify(payload), { EX: REDIS_SETTINGS_TTL });
      }
    } catch (err) {
      console.warn("⚠️ Failed to store CRM preview in Redis:", err.message);
    }
  })());

  return { ...payload, fromCache: false };
}

async function mirrorIntegrationToolsToClientMetadataAndSetupState_({
  sb,
  clientId = null,
  clientName,
  normalizedKey = "",
  accountingTool = undefined,
  crmTool = undefined,
  crmDrives = undefined,
  nowIso = new Date().toISOString(),
}) {
  if (!sb || (accountingTool === undefined && crmTool === undefined && crmDrives === undefined)) {
    return;
  }
  const normKey =
    normalizedKey ||
    String(clientName || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "_");
  if (!normKey && !clientId) return;

  let resolvedNormKey = normKey;
  const clientQuery = clientId
    ? sb.from("clients").select("id, normalized_key, metadata").eq("id", clientId).maybeSingle()
    : sb.from("clients").select("id, normalized_key, metadata").eq("normalized_key", normKey).maybeSingle();
  const { data: existingClient, error: clientReadErr } = await clientQuery;
  if (clientReadErr) {
    console.warn("⚠️ Failed reading clients metadata for tool mirror:", clientReadErr.message);
  } else if (existingClient?.id) {
    resolvedNormKey = existingClient.normalized_key || resolvedNormKey;
    const prevMeta =
      existingClient.metadata && typeof existingClient.metadata === "object"
        ? existingClient.metadata
        : {};
    const nextMeta = { ...prevMeta };
    let metaChanged = false;
    if (accountingTool !== undefined && prevMeta.accountingTool !== accountingTool) {
      nextMeta.accountingTool = accountingTool;
      metaChanged = true;
    }
    if (crmTool !== undefined && prevMeta.crmTool !== crmTool) {
      nextMeta.crmTool = crmTool;
      metaChanged = true;
    }
    if (crmDrives !== undefined && prevMeta.crmDrives !== crmDrives) {
      nextMeta.crmDrives = crmDrives;
      metaChanged = true;
    }
    if (metaChanged) {
      const { error: clientUpdErr } = await sb
        .from("clients")
        .update({ metadata: nextMeta, updated_at: nowIso })
        .eq("id", existingClient.id);
      if (clientUpdErr) {
        console.warn("⚠️ Failed mirroring integration tools to clients.metadata:", clientUpdErr.message);
      }
    }
  }

  if (!resolvedNormKey) return;
  const { data: existingSetup, error: setupReadErr } = await sb
    .from("client_setup_state")
    .select("normalized_key, accounting_tool, crm_tool, crm_drives, overview_data")
    .eq("normalized_key", resolvedNormKey)
    .maybeSingle();
  if (setupReadErr) {
    console.warn("⚠️ Failed reading client_setup_state for tool mirror:", setupReadErr.message);
    return;
  }
  if (!existingSetup) return;

  const prevOverview =
    existingSetup.overview_data && typeof existingSetup.overview_data === "object"
      ? existingSetup.overview_data
      : {};
  const nextOverview = { ...prevOverview };
  const setupPatch = {};
  let setupChanged = false;

  if (accountingTool !== undefined && existingSetup.accounting_tool !== accountingTool) {
    setupPatch.accounting_tool = accountingTool;
    setupChanged = true;
  }
  if (crmTool !== undefined && existingSetup.crm_tool !== crmTool) {
    setupPatch.crm_tool = crmTool;
    setupChanged = true;
  }
  if (crmDrives !== undefined) {
    if (existingSetup.crm_drives !== crmDrives) {
      setupPatch.crm_drives = crmDrives;
      setupChanged = true;
    }
    if (prevOverview.crmDrives !== crmDrives) {
      nextOverview.crmDrives = crmDrives;
      setupPatch.overview_data = nextOverview;
      setupChanged = true;
    }
  }
  if (setupChanged) {
    setupPatch.updated_at = nowIso;
    const { error: setupUpdErr } = await sb
      .from("client_setup_state")
      .update(setupPatch)
      .eq("normalized_key", resolvedNormKey);
    if (setupUpdErr) {
      console.warn("⚠️ Failed mirroring integration tools to client_setup_state:", setupUpdErr.message);
    }
  }
}

export async function invalidateClientSettingsCaches_({
  clientName,
  clientId = null,
  masterSheetId,
  clientSheetId = "",
  settings = /** @type {Record<string, any>} */ ({}),
  savedAt = new Date().toISOString(),
}) {
  const redisKey = getSettingsRedisKey(clientName);
  const crmPreviewKey = getCrmPreviewRedisKey(clientName);
  const shouldInvalidateCrmPreview = Boolean(settings?.crm || settings?.crmStatusMapping || settings?.jobs);
  const shouldRefreshDirectory = Boolean(
    settings?.customisation || settings?.crm || settings?.accounting || settings?.main
  );
  const shouldInvalidateIntegrations = Boolean(
    settings?.accounting || settings?.crm || settings?.main
  );
  clearClientSettingsMemoryCache_(clientName, { includeCrmPreview: shouldInvalidateCrmPreview });
  invalidateTenantKeyInfoCache(clientName, clientId || null);
  invalidateMasterEngineCache(clientName, "master");
  invalidateMasterEngineCache(clientName, "client");
  invalidateClientRelationalFinancialsCache(clientName);
  invalidateClientRelationalMasterCache(clientName);

  const cleanClientId = clientSheetId ? unwrapSheetId(clientSheetId) : "";
  const portalTargetIds = Array.from(new Set([clientSheetId, cleanClientId].filter(Boolean)));
  const portalCacheKeys = portalTargetIds.flatMap((id) => [
    `pulse:portal:payload:${id}`,
    `pulse:portal:performance:${id}`,
    `pulse:portal:cash:${id}`,
    `pulse:portal:leadsource:${id}`,
    `pulse:portal:keydata:${id}:all`,
  ]);
  for (const key of portalCacheKeys) {
    memoryCache.del(key);
  }
  if (!redisClient?.isOpen) {
    await ensureRedisConnected(500).catch(() => { });
  }
  const invalidationOps = [];
  if (redisClient?.isOpen) {
    const keysToDelete = [redisKey, ...portalCacheKeys];
    if (shouldInvalidateCrmPreview) {
      keysToDelete.push(crmPreviewKey);
    }
    invalidationOps.push(redisClient.del(keysToDelete).catch(() => { }));
  }
  if (shouldInvalidateIntegrations) {
    invalidationOps.push(invalidateIntegrationsCache().catch(() => { }));
  }
  for (const id of portalTargetIds) {
    clearPortalFeatureFlagsMemoryCache(id);
  }
  const cacheTargetId = cleanClientId || clientSheetId || "";
  if (cacheTargetId || masterSheetId) {
    if (cacheTargetId) {
      invalidationOps.push(del2TierCache(`pma_expenses_${cacheTargetId}`).catch(() => { }));
    }
    invalidationOps.push(
      invalidatePmaClientCache(cacheTargetId || null, masterSheetId, ["outgoings", "views", "cash", "jobs", "setup", "commissions", "salaries", "settings"]).catch(() => { })
    );
  }
  if (shouldRefreshDirectory) {
    clearAllClientsMemoryCache();
    clearSsrClientsMemoryCache();
    if (redisClient?.isOpen && (settings?.customisation || settings?.crm || settings?.accounting)) {
      invalidationOps.push((async () => {
        try {
          const cleanKey = String(clientName || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
          const setupKey = `pulse:setup:${cleanKey}`;
          let existingSetup = {};
          try {
            const rawSetup = await redisClient.get(setupKey);
            if (rawSetup) existingSetup = JSON.parse(rawSetup);
          } catch { }
          const { nextSetup } = mergeCrmSpreadsheetIntoSetup(
            existingSetup,
            settings,
            clientName,
            masterSheetId,
            savedAt
          );
          if (settings?.accounting?.toolInUse || settings?.crm?.toolInUse || settings?.crm?.crmDrives) {
            nextSetup.updatedAt = savedAt;
          }
          await Promise.all([
            redisClient.set(setupKey, JSON.stringify(nextSetup)),
            invalidateAllClientsRedisKeys(),
          ]);
        } catch (err) {
          console.warn("⚠️ Failed to invalidate Redis settings cache after save:", err.message);
        }
      })());
    }
  }
  if (invalidationOps.length > 0) {
    await Promise.all(invalidationOps);
  }
}

async function saveClientSettingsRelational_({
  sbCtx,
  clientName,
  masterSheetId,
  clientSheetId,
  settings,
  resetKpiToParent = false,
  deferMasterRecompute = true,
}) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is not configured.");

  const resolvedName = sbCtx.clientName || clientName;
  const resolvedClientSheetId = clientSheetId || sbCtx.clientSheetId || "";
  const sTrim = (v) => String(sanitizeFormulaInput(String(v ?? ""))).trim();
  const normToggle = (v) => (String(v ?? "").trim().toLowerCase() === "no" ? "No" : "Yes");

  const [tkiExisting, syncCfgLoaded, outgRes] = await Promise.all([
    loadTenantKeyInfo(sbCtx.clientId, { bypassCache: true, supabase: sb }),
    loadTenantConnectorConfig(sbCtx, { supabase: sb, throwOnError: true }),
    sb
      .from("pulse_outgoing_items")
      .select("id, client_id, client_name, section, sort_order, sheet_row_num, name, vat_applicable, invoice_timing, payment_timing, delivery_pct, is_hidden, is_system_row, monthly_amounts, monthly_ym_amounts, fy_totals, raw_scalars, custom_formulas, cell_notes, field_formulas, field_notes")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", 112)
      .maybeSingle(),
  ]);

  if (outgRes?.error) {
    throw new Error(`Failed loading pulse_outgoing_items row 112: ${outgRes.error.message}`);
  }

  const tki = tkiExisting || {};
  const syncCfg = syncCfgLoaded || {};
  const outgRow112 = outgRes?.data || null;

  // Validate external CRM spreadsheet URL ONLY if newly set or changed
  const candidateSheetUrl = settings.crm
    ? sanitizeCrmGoogleSheetUrl_(settings.crm.googleSheetUrl)
    : undefined;
  const prevSheetUrl = String(tki.crm_connection_config?.googleSheetUrl || "").trim();
  if (candidateSheetUrl && candidateSheetUrl !== prevSheetUrl) {
    const sheets = await getSheetsClient();
    await assertExternalCrmSpreadsheet(sheets, candidateSheetUrl);
  }

  // Merge Section 1: MAIN
  const fyStartDate = settings.main?.pulseStartDate !== undefined
    ? sTrim(settings.main.pulseStartDate)
    : String(tki.fy_start_date || "").trim();
  const vatQuarters = settings.main?.vatQuarters !== undefined
    ? sTrim(settings.main.vatQuarters)
    : String(tki.vat_quarters || "").trim();
  const vatPaymentScheme = settings.main?.vatPaymentScheme !== undefined
    ? sTrim(settings.main.vatPaymentScheme)
    : String(tki.vat_payment_scheme || "Accrual").trim();
  const vatRate =
    settings.main?.vatRate !== undefined && settings.main?.vatRate !== null && String(settings.main.vatRate).trim() !== ""
      ? parsePercentOrDecimal(settings.main.vatRate, tki.vat_rate ?? 0.2)
      : (tki.vat_rate ?? 0.2);
  const payeCycle = settings.main?.payeCycle !== undefined
    ? sTrim(settings.main.payeCycle)
    : String(tki.paye_cycle || "Monthly").trim();
  const primaryCurrency = settings.main?.primaryCurrency !== undefined
    ? sTrim(settings.main.primaryCurrency)
    : String(tki.primary_currency || "GBP").trim();
  const employmentAllowanceEligible = settings.main?.employmentAllowanceEligible !== undefined
    ? sTrim(settings.main.employmentAllowanceEligible)
    : String(tki.employment_allowance_eligible || "No").trim();
  const employmentAllowanceAmount =
    settings.main?.employmentAllowanceAmount !== undefined
      ? (sTrim(settings.main.employmentAllowanceAmount) === "" ? 0 : parseNumberLoose(settings.main.employmentAllowanceAmount, 0))
      : (tki.employment_allowance_amount ?? 0);
  const existingOpeningEa = tki.key_info_extra?.employmentAllowanceOpeningBalance ?? null;
  let employmentAllowanceOpeningBalance = existingOpeningEa;
  if (settings.main?.employmentAllowanceOpeningBalance !== undefined) {
    const rawOpeningStr = sTrim(settings.main.employmentAllowanceOpeningBalance);
    if (rawOpeningStr === "") {
      employmentAllowanceOpeningBalance = null;
    } else {
      const parsedOpening = parseNumberLoose(rawOpeningStr, NaN);
      employmentAllowanceOpeningBalance =
        Number.isFinite(parsedOpening) && parsedOpening >= 0
          ? Math.round(parsedOpening * 100) / 100
          : existingOpeningEa;
    }
  }
  const cashflowContractorsMethod = settings.main?.contractorsHandling !== undefined
    ? normalizeContractorsHandling_(settings.main.contractorsHandling, "Notes metadata")
    : normalizeContractorsHandling_(tki.cashflow_contractors_method, "Notes metadata");
  const useGrossProfitMethod = settings.main?.useGrossProfitMethod !== undefined
    ? normalizeYesNo_(settings.main.useGrossProfitMethod, "Yes")
    : normalizeYesNo_(tki.use_gross_profit_method, "Yes");
  const revenueSpreadMethod = settings.main?.revenueSpreadMethod !== undefined
    ? normalizeRevenueSpreadMethod_(settings.main.revenueSpreadMethod, "EvenByMonth")
    : normalizeRevenueSpreadMethod_(tki.revenue_spread_method, "EvenByMonth");
  const unevenSplit = settings.main?.unevenSplit !== undefined
    ? normalizeYesNo_(settings.main.unevenSplit, "Yes")
    : normalizeYesNo_(tki.uneven_split, "Yes");
  const hoursPerWorkday = settings.main?.hoursPerWorkday !== undefined
    ? normalizeHoursPerWorkday_(settings.main.hoursPerWorkday, 7.5)
    : normalizeHoursPerWorkday_(tki.hours_per_workday, 7.5);
  const qbTaxRegion = settings.main?.qbTaxRegion !== undefined
    ? normalizeQbTaxRegion_(settings.main.qbTaxRegion)
    : normalizeQbTaxRegion_(tki.key_info_extra?.qbTaxRegion);
  const externalSheetLinking = settings.main?.externalSheetLinking !== undefined
    ? (String(settings.main.externalSheetLinking || "No").trim().toLowerCase() === "yes" ? "Yes" : "No")
    : (String(tki.external_sheet_linking || "No").trim().toLowerCase() === "yes" ? "Yes" : "No");
  const smallEmployersReliefEligible = settings.main?.smallEmployersReliefEligible !== undefined
    ? (String(settings.main.smallEmployersReliefEligible || "No").trim().toLowerCase() === "yes" ? "Yes" : "No")
    : (String(tki.key_info_extra?.smallEmployersReliefEligible || "No").trim().toLowerCase() === "yes" ? "Yes" : "No");
  const defaultMaternityPolicy = settings.main?.defaultMaternityPolicy !== undefined
    ? normalizeMaternityPolicy(settings.main.defaultMaternityPolicy)
    : normalizeMaternityPolicy(tki.key_info_extra?.defaultMaternityPolicy || DEFAULT_MATERNITY_POLICY);

  // Merge Section 2: CUSTOMISATION
  const revFocus = settings.customisation
    ? (sTrim(settings.customisation.revenueFocus) || "Revenue")
    : (String(tki.revenue_or_income_mode || "Revenue").trim() || "Revenue");
  const dcMode = settings.customisation
    ? (revFocus === "Income"
      ? "Pass-through"
      : settings.customisation.directCostsMode === "Pass-through"
        ? "Pass-through"
        : "Contractors")
    : (String(tki.direct_costs_mode || "Contractors").trim() === "Pass-through" ? "Pass-through" : "Contractors");
  const taxPaymentMethod = settings.customisation?.taxPaymentMethod !== undefined
    ? sTrim(settings.customisation.taxPaymentMethod)
    : String(tki.tax_payment_method || "Standard").trim();
  const currencySymbol = settings.customisation?.currencySymbol !== undefined
    ? sTrim(settings.customisation.currencySymbol)
    : String(tki.currency_symbol || "£").trim();
  const thousandsSeparator = settings.customisation?.thousandsSeparator !== undefined
    ? sTrim(settings.customisation.thousandsSeparator)
    : String(tki.thousands_separator || ",").trim();
  const invoiceMethod = "Whole";
  const profitSharePct = settings.customisation?.profitSharePercent !== undefined
    ? parsePercentOrDecimal(settings.customisation.profitSharePercent, tki.profit_share_pct ?? 0)
    : (tki.profit_share_pct ?? 0);
  const profitShareAccrual = settings.customisation?.profitShareAccrual !== undefined
    ? sTrim(settings.customisation.profitShareAccrual)
    : String(tki.profit_share_accrual || "Monthly").trim();
  const profitSharePayment = settings.customisation?.profitSharePayment !== undefined
    ? sTrim(settings.customisation.profitSharePayment)
    : String(tki.profit_share_payment || "YearlyM13").trim();

  let makingUpCosDisplay = null;
  let makingUpCosPct = tki.making_up_cos_pct ?? 0;
  const hasMakingUpCos =
    settings.customisation?.makingUpCostOfSalePercent !== undefined &&
    settings.customisation?.makingUpCostOfSalePercent !== null;
  if (hasMakingUpCos) {
    let rawCosPct = String(settings.customisation.makingUpCostOfSalePercent).trim();
    if (rawCosPct !== "" && !rawCosPct.includes("%") && /^-?\d+(\.\d+)?$/.test(rawCosPct)) {
      const numVal = parseFloat(rawCosPct);
      if (numVal >= 1 || numVal === 0) {
        rawCosPct = `${rawCosPct}%`;
      }
    }
    const cleanCosRaw = sanitizeFormulaInput(rawCosPct);
    makingUpCosPct = parsePercentOrDecimal(cleanCosRaw, 0);
    makingUpCosDisplay = normalizeCosPercentDisplay_(cleanCosRaw);
  }

  let kpiColourRules = tki.kpi_colour_rules || {
    grossProfit: { ...DEFAULT_KPI_COLOUR_RULES.grossProfit },
    overheads: { ...DEFAULT_KPI_COLOUR_RULES.overheads },
    operatingProfit: { ...DEFAULT_KPI_COLOUR_RULES.operatingProfit },
    staffCostsRatio: { ...DEFAULT_KPI_COLOUR_RULES.staffCostsRatio },
  };
  let kpiParentFormula = Boolean(tki.key_info_extra?.kpiParentFormula);
  if (resetKpiToParent) {
    const { getGlobalDefaultKpiColourRules } = await import("./globalSettingsService.js");
    kpiColourRules = await getGlobalDefaultKpiColourRules(sb);
    kpiParentFormula = true;
  } else if (settings.customisation?.kpiColouring) {
    const k = settings.customisation.kpiColouring;
    const prevRules = Array.isArray(kpiColourRules) ? {} : (kpiColourRules || {});
    const nextKpiColourRules = {
      grossProfit: {
        greenAbove: parsePercentOrDecimal(sTrim(k.grossProfit?.greenAbove), prevRules.grossProfit?.greenAbove ?? DEFAULT_KPI_COLOUR_RULES.grossProfit.greenAbove),
        orangeAbove: parsePercentOrDecimal(sTrim(k.grossProfit?.orangeAbove), prevRules.grossProfit?.orangeAbove ?? DEFAULT_KPI_COLOUR_RULES.grossProfit.orangeAbove),
      },
      overheads: {
        redAbove: parsePercentOrDecimal(sTrim(k.overheads?.redAbove), prevRules.overheads?.redAbove ?? DEFAULT_KPI_COLOUR_RULES.overheads.redAbove),
        greenAbove: parsePercentOrDecimal(sTrim(k.overheads?.greenAbove), prevRules.overheads?.greenAbove ?? DEFAULT_KPI_COLOUR_RULES.overheads.greenAbove),
      },
      operatingProfit: {
        greenAbove: parsePercentOrDecimal(sTrim(k.operatingProfit?.greenAbove), prevRules.operatingProfit?.greenAbove ?? DEFAULT_KPI_COLOUR_RULES.operatingProfit.greenAbove),
        orangeAbove: parsePercentOrDecimal(sTrim(k.operatingProfit?.orangeAbove), prevRules.operatingProfit?.orangeAbove ?? DEFAULT_KPI_COLOUR_RULES.operatingProfit.orangeAbove),
      },
      staffCostsRatio: {
        redAbove: parsePercentOrDecimal(sTrim(k.staffCostsRatio?.redAbove), prevRules.staffCostsRatio?.redAbove ?? DEFAULT_KPI_COLOUR_RULES.staffCostsRatio.redAbove),
        orangeAbove: parsePercentOrDecimal(sTrim(k.staffCostsRatio?.orangeAbove), prevRules.staffCostsRatio?.orangeAbove ?? DEFAULT_KPI_COLOUR_RULES.staffCostsRatio.orangeAbove),
        greenAbove: parsePercentOrDecimal(sTrim(k.staffCostsRatio?.greenAbove), prevRules.staffCostsRatio?.greenAbove ?? DEFAULT_KPI_COLOUR_RULES.staffCostsRatio.greenAbove),
      },
    };
    const kpiChanged =
      !kpiParentFormula ||
      ["grossProfit", "overheads", "operatingProfit", "staffCostsRatio"].some((grp) =>
        Object.keys(nextKpiColourRules[grp]).some((field) => {
          const prevV = Number(prevRules?.[grp]?.[field] ?? DEFAULT_KPI_COLOUR_RULES[grp][field]);
          const nextV = Number(nextKpiColourRules[grp][field]);
          return Math.abs(nextV - prevV) > 1e-6;
        })
      );
    kpiColourRules = nextKpiColourRules;
    if (kpiChanged) kpiParentFormula = false;
  }

  // Merge Section 3: ACCOUNTING
  const existingTaxReserveAccounts = normalizeTaxReserveDetailsList_(tki.key_info_extra?.trackedTaxReserveAccounts);
  let hasTaxReserveUpdate = false;
  let nextTaxReserveAccounts = existingTaxReserveAccounts;
  let cashAccountsDeduped = false;
  let accountingTool = String(tki.accounting_tool || "None").trim();
  let trackedBankAccounts = Array.isArray(tki.tracked_bank_accounts) ? tki.tracked_bank_accounts : [];
  let bankAccountDetails = Array.isArray(tki.bank_account_details) ? tki.bank_account_details : [];
  let trackedNonCashAccounts = Array.isArray(tki.tracked_non_cash_accounts) ? tki.tracked_non_cash_accounts : [];
  let contractorCategories = Array.isArray(tki.contractor_categories) ? tki.contractor_categories : [];
  let passthroughCategories = Array.isArray(tki.passthrough_categories) ? tki.passthrough_categories : [];
  let accountingCategoryMappings = tki.accounting_category_mappings && typeof tki.accounting_category_mappings === "object"
    ? { ...tki.accounting_category_mappings }
    : {};
  let rechargedExpensesDeliveryPct = tki.recharged_expenses_delivery_pct ?? 1;
  let invNumFmt = tki.automation_config?.invoiceNumberFormatting;
  let expStatusMap = tki.automation_config?.expenseStatusMapping;
  let nextInvMeta = /** @type {any} */ (syncCfg).inv_app_list_meta ? { .../** @type {any} */ (syncCfg).inv_app_list_meta } : null;
  let invMetaChanged = false;
  let nextJnlMeta = /** @type {any} */ (syncCfg).jnl_app_list_meta ? { .../** @type {any} */ (syncCfg).jnl_app_list_meta } : null;
  let jnlMetaChanged = false;

  if (settings.accounting) {
    const acc = settings.accounting;
    if (acc.toolInUse) accountingTool = sTrim(acc.toolInUse);
    if (Array.isArray(acc.taxReserveBankAccounts)) {
      hasTaxReserveUpdate = true;
      nextTaxReserveAccounts = sanitizeTaxReserveAccounts_(
        acc.taxReserveBankAccounts,
        acc.taxReserveBankAccountDetails,
        acc.taxReserveBankAccountIds,
        existingTaxReserveAccounts
      );
    }
    if (Array.isArray(acc.bankAccounts)) {
      const existingBanks = Array.isArray(tki.bank_account_details) ? tki.bank_account_details : [];
      const details = Array.isArray(acc.bankAccountDetails) ? acc.bankAccountDetails : [];
      trackedBankAccounts = [];
      bankAccountDetails = [];
      for (let i = 0; i < 10; i++) {
        const name = acc.bankAccounts[i] !== undefined ? sTrim(acc.bankAccounts[i]) : "";
        if (!name) continue;
        const nameKey = normalizeBankMatchKey_(name);
        const match =
          details.find((d) => String(d?.name || "").trim() === name) ||
          details.find((d) => normalizeBankMatchKey_(d?.name) === nameKey);
        const existingMatch =
          existingBanks.find((d) => String(d?.name || "").trim() === name) ||
          existingBanks.find((d) => normalizeBankMatchKey_(d?.name) === nameKey);
        const id = sTrim(match?.id || (Array.isArray(acc.bankAccountIds) ? acc.bankAccountIds[i] || "" : "") || existingMatch?.id || "");
        const role =
          match?.accountRole === "savings" || existingMatch?.accountRole === "savings"
            ? "savings"
            : undefined;
        trackedBankAccounts.push(name);
        bankAccountDetails.push({
          name,
          id,
          ...(role ? { accountRole: role } : {}),
        });
      }
    }
    if (Array.isArray(acc.bankAccounts) || hasTaxReserveUpdate) {
      const effectiveTaxReserve = hasTaxReserveUpdate ? nextTaxReserveAccounts : existingTaxReserveAccounts;
      const taxReserveIdSet = new Set(effectiveTaxReserve.map((a) => String(a.id || "").trim().toLowerCase()).filter(Boolean));
      const taxReserveNameSet = new Set(effectiveTaxReserve.map((a) => normalizeBankMatchKey_(a.name)).filter(Boolean));
      const beforeLen = bankAccountDetails.length;
      const filteredDetails = bankAccountDetails.filter((a) => {
        const aid = String(a?.id || "").trim().toLowerCase();
        const an = normalizeBankMatchKey_(a?.name);
        return !((aid && taxReserveIdSet.has(aid)) || (an && taxReserveNameSet.has(an)));
      });
      if (filteredDetails.length !== beforeLen) {
        cashAccountsDeduped = true;
        bankAccountDetails = filteredDetails;
        trackedBankAccounts = filteredDetails.map((a) => a.name);
      }
    }
    if (Array.isArray(acc.nonCashBankAccounts)) {
      const details = Array.isArray(acc.nonCashBankAccountDetails) ? acc.nonCashBankAccountDetails : [];
      trackedNonCashAccounts = [];
      for (let i = 0; i < 6; i++) {
        const name = acc.nonCashBankAccounts[i] !== undefined ? sTrim(acc.nonCashBankAccounts[i]) : "";
        if (!name) continue;
        const match = details.find((d) => String(d?.name || "").trim() === name);
        const id = sTrim(match?.id || (Array.isArray(acc.nonCashBankAccountIds) ? acc.nonCashBankAccountIds[i] || "" : ""));
        trackedNonCashAccounts.push({ name, id });
      }
    }
    if (Array.isArray(acc.contractorsManual)) {
      contractorCategories = acc.contractorsManual.slice(0, 500).map((v) => sTrim(v)).filter(Boolean);
    }
    if (Array.isArray(acc.passThroughManual)) {
      passthroughCategories = acc.passThroughManual.slice(0, 500).map((v) => sTrim(v)).filter(Boolean);
    }
    if (acc.mappings) {
      const m = acc.mappings;
      const cleanSlice = (arr, max = 500) => (Array.isArray(arr) ? arr.slice(0, max).map((v) => sTrim(v)).filter(Boolean) : undefined);
      accountingCategoryMappings = {
        revenue: cleanSlice(m.revenue, 500) ?? (accountingCategoryMappings.revenue || []),
        cosStaffCosts: cleanSlice(m.cosStaffCosts, 500) ?? (accountingCategoryMappings.cosStaffCosts || []),
        nonCosStaffCosts: cleanSlice(m.nonCosStaffCosts, 500) ?? (accountingCategoryMappings.nonCosStaffCosts || []),
        corporationTax: cleanSlice(m.corporationTax, 500) ?? (accountingCategoryMappings.corporationTax || []),
        depreciation: cleanSlice(m.depreciation, 500) ?? (accountingCategoryMappings.depreciation || []),
        otherCostOfSale: cleanSlice(m.otherCostOfSale, 500) ?? (accountingCategoryMappings.otherCostOfSale || []),
        nonOperatingIncome: cleanSlice(m.nonOperatingIncome, 500) ?? (accountingCategoryMappings.nonOperatingIncome || []),
        nonOperatingExpenses: cleanSlice(m.nonOperatingExpenses, 500) ?? (accountingCategoryMappings.nonOperatingExpenses || []),
        ignore: cleanSlice(m.ignore, 500) ?? (accountingCategoryMappings.ignore || []),
      };
    }
    if (acc.invoiceNumberFormatting !== undefined) {
      invNumFmt = sTrim(acc.invoiceNumberFormatting);
      const headerRows = Array.isArray(nextInvMeta?.headerRows)
        ? nextInvMeta.headerRows.map((r) => (Array.isArray(r) ? [...r] : []))
        : [[]];
      if (!headerRows[0]) headerRows[0] = [];
      while (headerRows[0].length <= 5) headerRows[0].push("");
      headerRows[0][5] = "Full";
      nextInvMeta = { ...(nextInvMeta || {}), headerRows };
      invMetaChanged = true;
    }
    if (acc.expenseStatusMapping !== undefined) {
      expStatusMap = sTrim(acc.expenseStatusMapping);
      const headerRows = Array.isArray(nextJnlMeta?.headerRows)
        ? nextJnlMeta.headerRows.map((r) => (Array.isArray(r) ? [...r] : []))
        : [[], []];
      while (headerRows.length < 2) headerRows.push([]);
      if (!headerRows[1]) headerRows[1] = [];
      while (headerRows[1].length <= 5) headerRows[1].push("");
      headerRows[1][5] = expStatusMap;
      nextJnlMeta = { ...(nextJnlMeta || {}), headerRows };
      jnlMetaChanged = true;
    }
    if (acc.rechargedExpensesDeliveryPct !== undefined) {
      const rawPct = String(acc.rechargedExpensesDeliveryPct ?? "").trim();
      rechargedExpensesDeliveryPct = rawPct === "0" || rawPct === "0%" || rawPct === "0.0%" ? 0 : 1;
    }
  }

  // Merge Section 4: CRM (NEVER persist plaintext azureClientSecret in tenant_key_info)
  let crmTool = String(tki.crm_tool || "None").trim();
  let crmDrives = String(tki.crm_drives || "Pipeline").trim();
  let crmFieldMappings =
    tki.crm_field_mappings && typeof tki.crm_field_mappings === "object" && !Array.isArray(tki.crm_field_mappings)
      ? { ...tki.crm_field_mappings }
      : {};
  let crmJobDefinitions = tki.automation_config?.crmJobDefinitions
    ? { ...tki.automation_config.crmJobDefinitions }
    : undefined;
  let crmConnectionConfig = tki.crm_connection_config && typeof tki.crm_connection_config === "object"
    ? {
      ...tki.crm_connection_config,
      excel: tki.crm_connection_config.excel ? { ...tki.crm_connection_config.excel } : {},
    }
    : { excel: {} };
  let rawAzureSecret = null;
  let nextCrmListConfig = /** @type {any} */ (syncCfg).crm_list_config ? { .../** @type {any} */ (syncCfg).crm_list_config } : null;
  let crmListConfigChanged = false;
  let nextCommissionsConfig = null;

  if (settings.crm) {
    const crm = settings.crm;
    if (crm.toolInUse) crmTool = sTrim(crm.toolInUse);
    if (crm.crmDrives) crmDrives = sTrim(crm.crmDrives);

    const ensureCrmListRow2 = () => {
      const headerRows = Array.isArray(nextCrmListConfig?.headerRows)
        ? nextCrmListConfig.headerRows.map((r) => (Array.isArray(r) ? [...r] : []))
        : [[], []];
      while (headerRows.length < 2) headerRows.push([]);
      if (!Array.isArray(headerRows[1])) headerRows[1] = [];
      while (headerRows[1].length < 135) headerRows[1].push("");
      return headerRows;
    };

    if (Array.isArray(crm.fieldMappings) && crm.fieldMappings.length === 13) {
      const headerRows = ensureCrmListRow2();
      const nextMap = {};
      crm.fieldMappings.forEach((f, idx) => {
        const key = CRM_LIST_FIELD_KEYS_ORDER[idx] || f?.key || `field_${idx}`;
        const crmField = sTrim(f?.crmField);
        const formatRule = sTrim(f?.formatRule);
        nextMap[key] = { crmField, formatRule };
        headerRows[1][idx] = formatRule;
        headerRows[1][27 + idx] = crmField;
      });
      crmFieldMappings = nextMap;
      nextCrmListConfig = { ...(nextCrmListConfig || {}), headerRows };
      crmListConfigChanged = true;
    }

    if (crm.jobDefinitions) {
      const jd = crm.jobDefinitions;
      const headerRows = ensureCrmListRow2();
      crmJobDefinitions = {
        confirmedLikelihood: sTrim(jd.confirmedLikelihood),
        confirmedStatus: sTrim(jd.confirmedStatus),
        confirmedOperator: sTrim(jd.confirmedOperator) || "Or",
        pipelineExcludedStatuses: sTrim(jd.pipelineExcludedStatuses),
      };
      headerRows[1][107] = crmJobDefinitions.confirmedLikelihood;
      headerRows[1][109] = crmJobDefinitions.confirmedStatus;
      headerRows[1][111] = crmJobDefinitions.confirmedOperator;
      headerRows[1][134] = crmJobDefinitions.pipelineExcludedStatuses;
      nextCrmListConfig = { ...(nextCrmListConfig || {}), headerRows };
      crmListConfigChanged = true;
    }

    const hasCommMap = Boolean(crm.commissionFieldMappings && typeof crm.commissionFieldMappings === "object");
    const hasCommDefs = Boolean(crm.commissionDefaults && typeof crm.commissionDefaults === "object");
    if (hasCommMap || hasCommDefs) {
      nextCommissionsConfig = normalizeClientCommissionsConfig({
        ...(tki.key_info_extra?.commissions && typeof tki.key_info_extra.commissions === "object"
          ? tki.key_info_extra.commissions
          : {}),
        ...(hasCommMap ? { crmFieldMappings: crm.commissionFieldMappings } : {}),
        ...(hasCommDefs ? crm.commissionDefaults : {}),
      });
    }

    const existingExcel = crmConnectionConfig.excel || {};
    let hasSecret = Boolean(existingExcel.hasAzureClientSecret);
    let nextExcel = {
      azureTenantId: existingExcel.azureTenantId || "",
      azureClientId: existingExcel.azureClientId || "",
      hasAzureClientSecret: hasSecret,
      driveId: existingExcel.driveId || "",
      fileId: existingExcel.fileId || "",
      worksheetName: existingExcel.worksheetName || "",
      range: existingExcel.range || "",
      columnRow: existingExcel.columnRow || "",
      keyHeaders: existingExcel.keyHeaders || "",
    };

    if (crm.excel) {
      const ex = crm.excel;
      if (ex.azureTenantId !== undefined) nextExcel.azureTenantId = sTrim(ex.azureTenantId);
      if (ex.azureClientId !== undefined) nextExcel.azureClientId = sTrim(ex.azureClientId);
      if (ex.azureClientSecret !== undefined && ex.azureClientSecret !== "••••••••") {
        rawAzureSecret = String(ex.azureClientSecret || "");
        hasSecret = rawAzureSecret.length > 0;
        nextExcel.hasAzureClientSecret = hasSecret;
      }
      nextExcel.driveId = sTrim(ex.driveId);
      nextExcel.fileId = sTrim(ex.fileId);
      nextExcel.worksheetName = sTrim(ex.worksheetName);
      nextExcel.range = sTrim(ex.range);
      nextExcel.columnRow = sTrim(ex.columnRow);
      nextExcel.keyHeaders = sTrim(ex.keyHeaders);
    }

    crmConnectionConfig = {
      ...(tki.crm_connection_config && typeof tki.crm_connection_config === "object" ? tki.crm_connection_config : {}),
      googleSheetUrl: candidateSheetUrl || "",
      googleSheetTab: sTrim(crm.googleSheetTab),
      googleSheetKeyHeaders: sTrim(crm.googleSheetKeyHeaders),
      googleSheetHeaderRow: sTrim(crm.googleSheetHeaderRow),
      clickUpListId: sTrim(crm.clickUpListId),
      clickUpViewId: sTrim(crm.clickUpViewId),
      mondayBoardId: sTrim(crm.mondayBoardId),
      attioListId: crm.attioListId !== undefined ? sTrim(crm.attioListId) : String(tki.crm_connection_config?.attioListId || "").trim(),
      notionDatabaseId: crm.notionDatabaseId !== undefined ? sTrim(crm.notionDatabaseId) : String(tki.crm_connection_config?.notionDatabaseId || "").trim(),
      airtableBaseId: crm.airtableBaseId !== undefined ? sTrim(crm.airtableBaseId) : String(tki.crm_connection_config?.airtableBaseId || "").trim(),
      airtableTableId: crm.airtableTableId !== undefined ? sTrim(crm.airtableTableId) : String(tki.crm_connection_config?.airtableTableId || "").trim(),
      asanaProjectGid: crm.asanaProjectGid !== undefined ? sTrim(crm.asanaProjectGid) : String(tki.crm_connection_config?.asanaProjectGid || "").trim(),
      hubspotPipelineId: crm.hubspotPipelineId !== undefined ? sTrim(crm.hubspotPipelineId) : String(tki.crm_connection_config?.hubspotPipelineId || "").trim(),
      pipedrivePipelineId: crm.pipedrivePipelineId !== undefined ? sTrim(crm.pipedrivePipelineId) : String(tki.crm_connection_config?.pipedrivePipelineId || "").trim(),
      closePipelineId: crm.closePipelineId !== undefined ? sTrim(crm.closePipelineId) : String(tki.crm_connection_config?.closePipelineId || "").trim(),
      capsulePipelineId: crm.capsulePipelineId !== undefined ? sTrim(crm.capsulePipelineId) : String(tki.crm_connection_config?.capsulePipelineId || "").trim(),
      zohoPipelineName: crm.zohoPipelineName !== undefined ? sTrim(crm.zohoPipelineName) : String(tki.crm_connection_config?.zohoPipelineName || "").trim(),
      excel: nextExcel,
    };
  }

  // Merge Section 5: CRM STATUS MAPPING
  let crmStatusMappings = Array.isArray(tki.crm_status_mappings) ? tki.crm_status_mappings : [];
  if (Array.isArray(settings.crmStatusMapping)) {
    crmStatusMappings = settings.crmStatusMapping
      .slice(0, 500)
      .filter((item) => item && item.status)
      .map((item) => ({
        status: sTrim(item.status),
        likelihood: sTrim(item.likelihood),
        startDateRule: sTrim(item.startDateRule),
      }));
  }

  // Merge Section 6: JOBS
  let jobCostingStyle = String(tki.job_costing_style || "Standard").trim() || "Standard";
  let standardChargeOutRate = tki.standard_charge_out_rate ?? 2750;
  let contractorDayRate = tki.contractor_day_rate ?? 2000;
  let dateAdjustmentRules = tki.date_adjustment_rules && typeof tki.date_adjustment_rules === "object"
    ? { ...tki.date_adjustment_rules }
    : {};
  let noEndDateRetainerMonths = tki.no_end_date_retainer_months ?? dateAdjustmentRules.noEndDateRetainerMonths ?? 18;
  let productLines = Array.isArray(tki.product_lines) ? tki.product_lines : [];
  let productLineMappings = Array.isArray(tki.product_line_mappings) ? tki.product_line_mappings : [];
  const standardLeadSources = Array.isArray(tki.standard_lead_sources) ? tki.standard_lead_sources : [];
  let clientLeadSources = Array.isArray(tki.key_info_extra?.clientLeadSources)
    ? tki.key_info_extra.clientLeadSources
    : Array.isArray(tki.lead_sources)
      ? tki.lead_sources.slice(standardLeadSources.length)
      : [];
  let leadSourceMappings = Array.isArray(tki.lead_source_mappings) ? tki.lead_source_mappings : [];
  let nextCrmCompControls = /** @type {any} */ (syncCfg).crm_comp_controls ? { .../** @type {any} */ (syncCfg).crm_comp_controls } : null;
  let crmCompControlsChanged = false;

  if (settings.jobs) {
    const j = settings.jobs;
    if (
      j.jobCostingStyle !== undefined ||
      j.standardChargeOutRate !== undefined ||
      j.contractorDayRate !== undefined
    ) {
      if (j.jobCostingStyle !== undefined) {
        jobCostingStyle = String(j.jobCostingStyle).trim() === "JobCosting" ? "JobCosting" : "Standard";
      }
      if (j.standardChargeOutRate !== undefined) {
        const rawStd = sTrim(j.standardChargeOutRate);
        standardChargeOutRate = rawStd === "" ? 2750 : parseNumberLoose(rawStd, 2750);
      }
      if (j.contractorDayRate !== undefined) {
        const rawCon = sTrim(j.contractorDayRate);
        contractorDayRate = rawCon === "" ? 2000 : parseNumberLoose(rawCon, 2000);
      }

      if (jobCostingStyle === "JobCosting") {
        const headerRows = Array.isArray(nextCrmCompControls?.headerRows)
          ? nextCrmCompControls.headerRows.map((r) => (Array.isArray(r) ? [...r] : []))
          : [[], [], [], [], []];
        while (headerRows.length < 5) headerRows.push([]);
        const ensureLen = (r, c) => {
          while (headerRows[r].length <= c) headerRows[r].push("");
        };
        ensureLen(3, 210);
        ensureLen(4, 210);
        for (const c of [66, 67, 69, 175, 176, 178]) {
          headerRows[4][c] = "";
        }
        for (const c of [93, 98, 99, 202, 207, 208]) {
          headerRows[3][c] = "";
        }
        headerRows[3][94] = "Ignore";
        headerRows[3][203] = "Ignore";
        headerRows[4][209] = "% likel.";
        headerRows[4][210] = "Copied to confirmed tab?";
        nextCrmCompControls = { ...(nextCrmCompControls || {}), headerRows };
        crmCompControlsChanged = true;
      }
    }
    if (j.dateAdjustment) {
      const da = j.dateAdjustment;
      noEndDateRetainerMonths = da.noEndDateRetainerMonths !== undefined
        ? Math.max(0, Math.trunc(parseNumberLoose(da.noEndDateRetainerMonths, 18)))
        : noEndDateRetainerMonths;
      dateAdjustmentRules = {
        ...dateAdjustmentRules,
        ...(da.projectStartDate !== undefined ? { projectStartDate: sTrim(da.projectStartDate) } : {}),
        ...(da.projectEndDate !== undefined ? { projectEndDate: sTrim(da.projectEndDate) } : {}),
        ...(da.retainerDates !== undefined ? { retainerDates: sTrim(da.retainerDates) } : {}),
        ...(da.retainerDur !== undefined ? { retainerDur: sTrim(da.retainerDur) } : {}),
        ...(da.moveCrmDatesIfPast !== undefined ? { moveCrmDatesIfPast: sTrim(da.moveCrmDatesIfPast) } : {}),
        noEndDateRetainerMonths,
      };
    }
    if (Array.isArray(j.productLines)) {
      productLines = j.productLines.slice(0, 15).map((v) => sTrim(v)).filter(Boolean);
    }
    if (Array.isArray(j.productLineMappings)) {
      productLineMappings = j.productLineMappings
        .slice(0, 500)
        .filter((item) => item && (item.crmProductLine || item.mappedTo))
        .map((item) => ({
          crmProductLine: sTrim(item.crmProductLine),
          mappedTo: sTrim(item.mappedTo),
        }));
    }
    if (Array.isArray(j.leadSources)) {
      clientLeadSources = j.leadSources.slice(0, 500).map((v) => sTrim(v)).filter(Boolean);
    }
    if (Array.isArray(j.leadSourceMappings)) {
      leadSourceMappings = j.leadSourceMappings
        .slice(0, 500)
        .filter((item) => item && (item.crmSource || item.mappedTo))
        .map((item) => ({
          crmSource: sTrim(item.crmSource),
          mappedTo: sTrim(item.mappedTo),
        }));
    }
  }
  const leadSources = [...standardLeadSources, ...clientLeadSources];

  // Merge Section 7: AUTOMATION
  const prevAuto = tki.automation_config && typeof tki.automation_config === "object" ? tki.automation_config : {};
  let automationConfig = {
    ...prevAuto,
    ...(invNumFmt !== undefined ? { invoiceNumberFormatting: invNumFmt } : {}),
    ...(expStatusMap !== undefined ? { expenseStatusMapping: expStatusMap } : {}),
    ...(crmJobDefinitions !== undefined ? { crmJobDefinitions } : {}),
  };
  if (settings.automation) {
    const a = settings.automation;
    if (a.postMonthEndAlertDays !== undefined) {
      automationConfig.postMonthEndAlertDays = fmtPostMonthEndAlertDays_(a.postMonthEndAlertDays);
    }
    if (a.frequencies) {
      automationConfig.frequencies = {
        ...(prevAuto.frequencies || {}),
        ...(a.frequencies.invoices !== undefined ? { invoices: sTrim(a.frequencies.invoices) } : {}),
        ...(a.frequencies.crm !== undefined ? { crm: sTrim(a.frequencies.crm) } : {}),
        ...(a.frequencies.expenses !== undefined ? { expenses: sTrim(a.frequencies.expenses) } : {}),
      };
    }
    if (a.invoices) {
      const inv = a.invoices;
      const prevInv = prevAuto.invoices || {};
      const d = inv.discrepancies || {};
      const prevD = prevInv.discrepancies || {};
      const nextInvMtc = inv.monthsToCompare !== undefined ? sTrim(inv.monthsToCompare) : undefined;
      const nextInvMfo = inv.monthsForOthers !== undefined ? sTrim(inv.monthsForOthers) : nextInvMtc;
      automationConfig.invoices = {
        ...prevInv,
        ...(nextInvMtc !== undefined ? { monthsToCompare: nextInvMtc } : {}),
        ...(nextInvMfo !== undefined ? { monthsForOthers: nextInvMfo } : {}),
        ...(inv.handlingMethod !== undefined ? { handlingMethod: sTrim(inv.handlingMethod) } : {}),
        ...(inv.monthTolerance !== undefined ? { monthTolerance: sTrim(inv.monthTolerance) } : {}),
        ...(inv.includeHalfThird !== undefined ? { includeHalfThird: sTrim(inv.includeHalfThird) } : {}),
        ...(inv.defaultProjectInvoiceDetails !== undefined ? { defaultProjectInvoiceDetails: sTrim(inv.defaultProjectInvoiceDetails) } : {}),
        ...(inv.defaultRetainerInvoiceDate !== undefined ? { defaultRetainerInvoiceDate: sTrim(inv.defaultRetainerInvoiceDate) } : {}),
        ...(inv.defaultDaysToPay !== undefined ? { defaultDaysToPay: sTrim(inv.defaultDaysToPay) } : {}),
        ...(inv.updateDaysToPayNewMonth !== undefined ? { updateDaysToPayNewMonth: sTrim(inv.updateDaysToPayNewMonth) } : {}),
        ...(inv.createInvoiceRowsRetainers !== undefined ? { createInvoiceRowsRetainers: sTrim(inv.createInvoiceRowsRetainers) } : {}),
        ...(inv.stalePushDays !== undefined ? { stalePushDays: fmtPushDaysSetting_(inv.stalePushDays) } : {}),
        ...(inv.autoMatchDrafts !== undefined ? { autoMatchDrafts: fmtAutoMatchDrafts_(inv.autoMatchDrafts) } : {}),
        ...(inv.expectedPaymentDateMode !== undefined
          ? { expectedPaymentDateMode: String(inv.expectedPaymentDateMode).trim().toLowerCase() === "terms" ? "terms" : "predicted" }
          : {}),
        ...(inv.discrepancies ? {
          discrepancies: {
            ...prevD,
            ...(d.missingInvoice !== undefined ? { missingInvoice: sTrim(d.missingInvoice) } : {}),
            ...(d.clientMismatch !== undefined ? { clientMismatch: sTrim(d.clientMismatch) } : {}),
            ...(d.invAmtMismatch !== undefined ? { invAmtMismatch: sTrim(d.invAmtMismatch) } : {}),
            ...(d.sentDateMismatch !== undefined ? { sentDateMismatch: sTrim(d.sentDateMismatch) } : {}),
            ...(d.duplicateInvNo !== undefined ? { duplicateInvNo: sTrim(d.duplicateInvNo) } : {}),
            ...(d.fullyPaidMismatch !== undefined ? { fullyPaidMismatch: sTrim(d.fullyPaidMismatch) } : {}),
            ...(d.statusMismatch !== undefined ? { statusMismatch: sTrim(d.statusMismatch) } : {}),
            ...(d.selectDuplicateOverride !== undefined ? { selectDuplicateOverride: sTrim(d.selectDuplicateOverride) } : {}),
          },
        } : {}),
      };
    }
    if (a.expenses) {
      const exp = a.expenses;
      const prevExp = prevAuto.expenses || {};
      const d = exp.discrepancies || {};
      const prevD = prevExp.discrepancies || {};
      const nextExpMtc = exp.monthsToCompare !== undefined ? sTrim(exp.monthsToCompare) : undefined;
      const nextExpMfo = exp.monthsForOthers !== undefined ? sTrim(exp.monthsForOthers) : nextExpMtc;
      automationConfig.expenses = {
        ...prevExp,
        ...(nextExpMtc !== undefined ? { monthsToCompare: nextExpMtc } : {}),
        ...(nextExpMfo !== undefined ? { monthsForOthers: nextExpMfo } : {}),
        ...(exp.defaultDirectCostDetails !== undefined ? { defaultDirectCostDetails: sTrim(exp.defaultDirectCostDetails) } : {}),
        ...(exp.defaultRetainerExpenseDate !== undefined ? { defaultRetainerExpenseDate: sTrim(exp.defaultRetainerExpenseDate) } : {}),
        ...(exp.handlingMethod !== undefined ? { handlingMethod: sTrim(exp.handlingMethod) } : {}),
        ...(exp.monthTolerance !== undefined ? { monthTolerance: sTrim(exp.monthTolerance) } : {}),
        ...(exp.stalePushDays !== undefined ? { stalePushDays: fmtPushDaysSetting_(exp.stalePushDays) } : {}),
        ...(exp.defaultDirectCostVat !== undefined ? { defaultDirectCostVat: fmtDefaultDirectCostVat_(exp.defaultDirectCostVat) } : {}),
        ...(exp.apPaymentRunConfig !== undefined ? { apPaymentRunConfig: normalizeApPaymentRunConfig(exp.apPaymentRunConfig) } : {}),
        ...(exp.discrepancies ? {
          discrepancies: {
            ...prevD,
            ...(d.missingCost !== undefined ? { missingCost: sTrim(d.missingCost) } : {}),
            ...(d.duplicateAppId !== undefined ? { duplicateAppId: sTrim(d.duplicateAppId) } : {}),
            ...(d.descrMismatch !== undefined ? { descrMismatch: sTrim(d.descrMismatch) } : {}),
            ...(d.amountMismatch !== undefined ? { amountMismatch: sTrim(d.amountMismatch) } : {}),
            ...(d.vatMismatch !== undefined ? { vatMismatch: sTrim(d.vatMismatch) } : {}),
            ...(d.recDateMismatch !== undefined ? { recDateMismatch: sTrim(d.recDateMismatch) } : {}),
            ...(d.payDateMismatch !== undefined ? { payDateMismatch: sTrim(d.payDateMismatch) } : {}),
            ...(d.statusMismatch !== undefined ? { statusMismatch: sTrim(d.statusMismatch) } : {}),
          },
        } : {}),
      };
    }
    if (a.crm) {
      const crmA = a.crm;
      const prevCrmA = prevAuto.crm || {};
      const prevRules = prevCrmA.rules || {};
      const mergeRuleList = (existingList, incomingList) => {
        if (!Array.isArray(incomingList)) return existingList || [];
        return incomingList.map((rule, idx) => {
          const incLabel = String(rule?.label || "").trim().toLowerCase();
          const prevByLabel = incLabel && Array.isArray(existingList)
            ? existingList.find((r) => String(r?.label || "").trim().toLowerCase() === incLabel)
            : null;
          const prevRule = prevByLabel || (Array.isArray(existingList) ? existingList[idx] : null);
          return {
            ...(rule?.label ? { label: sTrim(rule.label) } : prevRule?.label ? { label: prevRule.label } : {}),
            gasAction: rule?.gasAction ? sTrim(rule.gasAction) : (prevRule?.gasAction || "Include"),
            pmaAction: rule?.pmaAction ? sTrim(rule.pmaAction) : (prevRule?.pmaAction || "Include"),
          };
        });
      };
      const nextCrmMtc = crmA.monthsToCompare !== undefined
        ? sTrim(crmA.monthsToCompare)
        : (prevCrmA.monthsToCompare || "6");
      automationConfig.crm = {
        ...prevCrmA,
        monthsToCompare: nextCrmMtc,
        monthsForOthers: nextCrmMtc,
        ...(crmA.pipelineAddJobsToConf !== undefined ? { pipelineAddJobsToConf: sTrim(crmA.pipelineAddJobsToConf) } : {}),
        ...(crmA.rules ? {
          rules: {
            dashPipe: mergeRuleList(prevRules.dashPipe, crmA.rules.dashPipe),
            dashConf: mergeRuleList(prevRules.dashConf, crmA.rules.dashConf),
            crmPipe: mergeRuleList(prevRules.crmPipe, crmA.rules.crmPipe),
            crmConf: mergeRuleList(prevRules.crmConf, crmA.rules.crmConf),
          },
        } : {}),
      };
    }
  }

  // Merge Section 8: PULSE PORTAL FEATURE FLAGS (Admin only)
  let portalFeatureFlags = tki.portal_feature_flags && typeof tki.portal_feature_flags === "object"
    ? { ...tki.portal_feature_flags }
    : {};
  if (settings.pulse) {
    portalFeatureFlags = {
      ...portalFeatureFlags,
      ...(settings.pulse.showStaffCostsRatio !== undefined ? { showStaffCostsRatio: normToggle(settings.pulse.showStaffCostsRatio) } : {}),
      ...(settings.pulse.showCashMenu !== undefined ? { showCashMenu: normToggle(settings.pulse.showCashMenu) } : {}),
      ...(settings.pulse.showBudget !== undefined ? { showBudget: normToggle(settings.pulse.showBudget) } : {}),
      ...(settings.pulse.showCashflowChart !== undefined ? { showCashflowChart: normToggle(settings.pulse.showCashflowChart) } : {}),
      ...(settings.pulse.showLast12MonthsChart !== undefined ? { showLast12MonthsChart: normToggle(settings.pulse.showLast12MonthsChart) } : {}),
      ...(settings.pulse.showTrendlines !== undefined ? { showTrendlines: normToggle(settings.pulse.showTrendlines) } : {}),
      ...(settings.pulse.showLeadSourceAnalysis !== undefined
        ? {
          showLeadSourceAnalysis:
            String(settings.pulse.showLeadSourceAnalysis ?? "").trim().toLowerCase() === "yes" ? "Yes" : "No",
        }
        : {}),
      ...(settings.pulse.showTaxes !== undefined
        ? {
          showTaxes:
            String(settings.pulse.showTaxes ?? "").trim().toLowerCase() === "yes" ? "Yes" : "No",
        }
        : {}),
      ...(settings.pulse.showExpansionBreakdowns !== undefined
        ? {
          showExpansionBreakdowns:
            String(settings.pulse.showExpansionBreakdowns ?? "").trim().toLowerCase() === "no" ? "No" : "Yes",
        }
        : {}),
    };
  }

  // Recompute derived KeyInfo fields (`E2, F2, B4, E6, F6, B7, D9`)
  const derived = computeDerivedKeyInfoFields({
    fy_start_date: fyStartDate,
    vat_quarters: vatQuarters,
    revenue_or_income_mode: revFocus,
    direct_costs_mode: dcMode,
    existingCorpTaxDeadline: tki.corp_tax_deadline || "",
    fyStartSerial: tki.key_info_extra?.fyStartSerial ?? null,
  });

  const prevFyStart = String(tki.fy_start_date || "").trim();
  const fyStartChanged = Boolean(fyStartDate && prevFyStart && prevFyStart !== fyStartDate);
  const prevDual = fyStartChanged ? computeDualFyCalendars(tki) : null;
  let nextSheetFyStartDate = tki.sheet_fy_start_date;
  if (fyStartChanged) {
    const prevOffsetYears = Number(prevDual?.bridgeOffsetYears || 0);
    if (prevOffsetYears > 0 && derived?.fyStartIso) {
      const shiftedY = Number(derived.fyStartIso.slice(0, 4)) + prevOffsetYears;
      nextSheetFyStartDate = `${shiftedY}${derived.fyStartIso.slice(4)}`;
    } else {
      nextSheetFyStartDate = derived.fyStartIso || fyStartDate;
    }
  }

  const existingExtra = tki.key_info_extra && typeof tki.key_info_extra === "object" ? tki.key_info_extra : {};
  const prevExpectedPaymentDateMode = resolveExpectedPaymentDateMode(tki);
  const hasExpectedPaymentModeUpdate = settings.automation?.invoices?.expectedPaymentDateMode !== undefined;
  const nextExpectedPaymentDateMode = hasExpectedPaymentModeUpdate
    ? (String(settings.automation.invoices.expectedPaymentDateMode).trim().toLowerCase() === "terms" ? "terms" : "predicted")
    : prevExpectedPaymentDateMode;
  let tenantKeyInfoExpectedModeColReady = false;
  if (hasExpectedPaymentModeUpdate) {
    const timingSchema = await checkInvoiceTimingSchemaStatus({ supabase: sb });
    tenantKeyInfoExpectedModeColReady = Boolean(timingSchema?.tenantKeyInfoModeReady);
  }
  const prevApPaymentRunConfig = extractApPaymentRunConfig(tki);
  const hasApRunConfigUpdate = settings.automation?.expenses?.apPaymentRunConfig !== undefined;
  const nextApPaymentRunConfig = hasApRunConfigUpdate
    ? normalizeApPaymentRunConfig(settings.automation.expenses.apPaymentRunConfig)
    : prevApPaymentRunConfig;
  const tenantKeyInfoApRunColReady = hasApRunConfigUpdate
    ? Boolean((await checkApPhase1SchemaStatus({ supabase: sb }))?.tenantKeyInfoRunConfigReady)
    : false;
  const hasDepreciationTreatmentUpdate = settings.accounting?.depreciationTreatment !== undefined;
  const rawFyCountInput = settings.main?.fyCount ?? settings.fyCount;
  const parsedFyCount =
    rawFyCountInput !== undefined && rawFyCountInput !== null && String(rawFyCountInput).trim() !== ""
      ? Math.max(3, Math.min(12, Math.round(Number(rawFyCountInput))))
      : NaN;
  const nextFyCount = Number.isFinite(parsedFyCount) ? parsedFyCount : undefined;
  const nextTki = {
    ...tki,
    client_id: sbCtx.clientId,
    client_name: resolvedName,
    normalized_key: sbCtx.normalizedKey || tki.normalized_key,
    ...(nextFyCount !== undefined ? { fy_count: nextFyCount } : {}),
    fy_start_date: fyStartDate,
    sheet_fy_start_date: nextSheetFyStartDate,
    corp_tax_deadline: derived.corp_tax_deadline,
    vat_quarters: vatQuarters,
    vat_payment_months: derived.vat_payment_months,
    vat_payment_scheme: vatPaymentScheme,
    vat_rate: vatRate,
    tax_payment_method: taxPaymentMethod,
    paye_cycle: payeCycle,
    primary_currency: primaryCurrency,
    employment_allowance_eligible: employmentAllowanceEligible,
    employment_allowance_amount: employmentAllowanceAmount,
    cashflow_contractors_method: cashflowContractorsMethod,
    use_gross_profit_method: useGrossProfitMethod,
    revenue_spread_method: revenueSpreadMethod,
    uneven_split: unevenSplit,
    hours_per_workday: hoursPerWorkday,
    external_sheet_linking: externalSheetLinking,
    revenue_or_income_mode: revFocus,
    direct_costs_mode: dcMode,
    currency_symbol: currencySymbol,
    thousands_separator: thousandsSeparator,
    invoice_method: invoiceMethod,
    profit_share_pct: profitSharePct,
    profit_share_accrual: profitShareAccrual,
    profit_share_payment: profitSharePayment,
    making_up_cos_pct: makingUpCosPct,
    kpi_colour_rules: kpiColourRules,
    accounting_tool: accountingTool,
    tracked_bank_accounts: trackedBankAccounts,
    bank_account_details: bankAccountDetails,
    tracked_non_cash_accounts: trackedNonCashAccounts,
    contractor_categories: contractorCategories,
    passthrough_categories: passthroughCategories,
    accounting_category_mappings: accountingCategoryMappings,
    recharged_expenses_delivery_pct: rechargedExpensesDeliveryPct,
    crm_tool: crmTool,
    crm_drives: crmDrives,
    crm_field_mappings: crmFieldMappings,
    crm_connection_config: crmConnectionConfig,
    crm_status_mappings: crmStatusMappings,
    job_costing_style: jobCostingStyle,
    standard_charge_out_rate: standardChargeOutRate,
    contractor_day_rate: contractorDayRate,
    date_adjustment_rules: dateAdjustmentRules,
    no_end_date_retainer_months: noEndDateRetainerMonths,
    product_lines: productLines,
    product_line_mappings: productLineMappings,
    standard_lead_sources: standardLeadSources,
    lead_sources: leadSources,
    lead_source_mappings: leadSourceMappings,
    automation_config: automationConfig,
    portal_feature_flags: portalFeatureFlags,
    start_month_pattern: derived.start_month_pattern,
    ...(hasExpectedPaymentModeUpdate && tenantKeyInfoExpectedModeColReady
      ? { expected_payment_date_mode: nextExpectedPaymentDateMode }
      : {}),
    ...(hasApRunConfigUpdate && tenantKeyInfoApRunColReady
      ? { ap_payment_run_config: nextApPaymentRunConfig }
      : {}),
    key_info_extra: {
      ...existingExtra,
      fyStartSerial: derived.fyStartSerial,
      setupWarning: derived.setupWarning,
      parentTemplateUrl: existingExtra.parentTemplateUrl || "",
      qbTaxRegion,
      clientLeadSources,
      kpiParentFormula,
      employmentAllowanceOpeningBalance,
      smallEmployersReliefEligible,
      defaultMaternityPolicy,
      ...(hasExpectedPaymentModeUpdate
        ? {
            expectedPaymentDateMode: nextExpectedPaymentDateMode,
            useHistoricalCustomerDaysOnPlaceholders: nextExpectedPaymentDateMode === "predicted",
          }
        : {}),
      ...(hasApRunConfigUpdate ? { apPaymentRunConfig: nextApPaymentRunConfig } : {}),
      ...(hasTaxReserveUpdate ? { trackedTaxReserveAccounts: nextTaxReserveAccounts } : {}),
      ...(nextCommissionsConfig ? { commissions: nextCommissionsConfig } : {}),
    },
  };

  const warnings = [];
  await upsertTenantKeyInfo(sbCtx, nextTki, { supabase: sb });
  if (hasExpectedPaymentModeUpdate && prevExpectedPaymentDateMode !== nextExpectedPaymentDateMode && sbCtx?.clientId) {
    try {
      const { reconcileClientUnpaidInvoiceEffectiveDates } = await import("./invoicePaymentDateService.js");
      await reconcileClientUnpaidInvoiceEffectiveDates({
        clientId: sbCtx.clientId,
        clientName: resolvedName,
        supabase: sb,
      });
    } catch (err) {
      const msg = err?.message || String(err);
      console.warn("⚠️ Failed reconciling unpaid invoice payment dates after mode change:", msg);
      warnings.push(`Invoice payment dates could not be refreshed: ${msg}`);
    }
  }
  if (hasApRunConfigUpdate && JSON.stringify(prevApPaymentRunConfig) !== JSON.stringify(nextApPaymentRunConfig) && sbCtx?.clientId) {
    try {
      const { reconcileClientUnpaidExpensesEffectiveDates } = await import("./expensePaymentDateService.js");
      await reconcileClientUnpaidExpensesEffectiveDates({ clientId: sbCtx.clientId, clientName: resolvedName, supabase: sb });
    } catch (err) {
      const msg = err?.message || String(err);
      console.warn("⚠️ Failed reconciling unpaid expense payment dates after schedule change:", msg);
      warnings.push(`Expense payment dates could not be refreshed: ${msg}`);
    }
  }
  if (fyStartChanged) {
    const newDual = computeDualFyCalendars(nextTki);
    const prevExtraForHist =
      existingExtra && typeof existingExtra === "object" ? { ...existingExtra } : {};
    const prevOriginHist =
      prevExtraForHist.reanchor_origin_history && typeof prevExtraForHist.reanchor_origin_history === "object"
        ? { ...prevExtraForHist.reanchor_origin_history }
        : {};
    const prevPerfHist =
      prevExtraForHist.perf_editable_ym_history && typeof prevExtraForHist.perf_editable_ym_history === "object"
        ? { ...prevExtraForHist.perf_editable_ym_history }
        : { actualMonths: {}, perfManualByYm: {} };
    let nextOpeningCash = nextTki.opening_cash_balance;
    let pulseDm = 0;

    if (prevDual?.bridgeFyCalendar && newDual?.bridgeFyCalendar) {
      const bridgeDm =
        (newDual.bridgeFyCalendar.fyStartYear - prevDual.bridgeFyCalendar.fyStartYear) * 12 +
        (newDual.bridgeFyCalendar.fyStartMonth1 - prevDual.bridgeFyCalendar.fyStartMonth1);
      pulseDm =
        prevDual?.pulseFyCalendar && newDual?.pulseFyCalendar
          ? (newDual.pulseFyCalendar.fyStartYear - prevDual.pulseFyCalendar.fyStartYear) * 12 +
            (newDual.pulseFyCalendar.fyStartMonth1 - prevDual.pulseFyCalendar.fyStartMonth1)
          : bridgeDm;

      // Capture existing DAG statement_inputs (actualMonths / perfManualByYm) and closing cash before shifting
      let existingDagRow = null;
      try {
        const { data: dagData } = await sb
          .from("pulse_calc_dag_states")
          .select("id, statement_inputs, fy_start_date")
          .eq("client_id", sbCtx.clientId)
          .eq("scenario_id", "base")
          .maybeSingle();
        existingDagRow = dagData || null;
      } catch { }
      const prevSi =
        existingDagRow?.statement_inputs && typeof existingDagRow.statement_inputs === "object"
          ? existingDagRow.statement_inputs
          : {};
      if (prevSi.actualMonths && typeof prevSi.actualMonths === "object") {
        prevPerfHist.actualMonths = { ...(prevPerfHist.actualMonths || {}), ...prevSi.actualMonths };
      }
      if (prevSi.perfManualByYm && typeof prevSi.perfManualByYm === "object") {
        prevPerfHist.perfManualByYm = { ...(prevPerfHist.perfManualByYm || {}), ...prevSi.perfManualByYm };
      }

      if (pulseDm > 0 && prevDual?.pulseFyCalendar && newDual?.pulseFyCalendar) {
        if (!prevOriginHist[prevDual.pulseFyCalendar.fyStartYm]) {
          prevOriginHist[prevDual.pulseFyCalendar.fyStartYm] = {
            fyStartDate: prevDual.pulseFyCalendar.fyStartIso,
            openingCashBalance: tki.opening_cash_balance ?? 0,
          };
        }
        const targetIdx = prevDual.pulseFyCalendar.monthByYm?.get(newDual.pulseFyCalendar.fyStartYm)?.index ?? -1;
        if (targetIdx > 0) {
          const prevYm = prevDual.pulseFyCalendar.months?.[targetIdx - 1]?.ym || "";
          if (prevYm) {
            const { data: cashRows } = await sb
              .from("pulse_cashflow_lines")
              .select("row_index, monthly_values")
              .eq("client_id", sbCtx.clientId)
              .in("row_index", [34, 36]);
            const byRow = new Map((cashRows || []).map((r) => [Number(r.row_index), r.monthly_values || {}]));
            const r36 = byRow.get(36)?.[prevYm];
            const r34 = byRow.get(34)?.[prevYm];
            const hasAct = r36 !== "" && r36 !== null && r36 !== undefined && Number.isFinite(Number(r36));
            const carried = hasAct ? Number(r36) : Number(r34);
            if (Number.isFinite(carried)) {
              nextOpeningCash = Math.round(carried * 100) / 100;
            }
          }
        }
      } else if (pulseDm < 0 && newDual?.pulseFyCalendar && prevOriginHist[newDual.pulseFyCalendar.fyStartYm]) {
        nextOpeningCash = prevOriginHist[newDual.pulseFyCalendar.fyStartYm].openingCashBalance;
        delete prevOriginHist[newDual.pulseFyCalendar.fyStartYm];
      }

      await reprojectTenantBridgeInputsForCalendarChange({
        supabase: sb,
        ctx: sbCtx,
        oldBridgeCal: prevDual.bridgeFyCalendar,
        newBridgeCal: newDual.bridgeFyCalendar,
        deltaMonths: bridgeDm,
        pulseDeltaMonths: pulseDm,
        reanchorPerFyBudget: true,
        oldPulseCal: prevDual?.pulseFyCalendar || null,
        newPulseCal: newDual?.pulseFyCalendar || null,
      });

      const updatedExtra = {
        ...nextTki.key_info_extra,
        reanchor_origin_history: prevOriginHist,
        perf_editable_ym_history: prevPerfHist,
      };
      nextTki.opening_cash_balance = nextOpeningCash;
      nextTki.key_info_extra = updatedExtra;
      await upsertTenantKeyInfo(sbCtx, nextTki, { supabase: sb });

      if (existingDagRow?.id) {
        const { error: dagUpdErr } = await sb
          .from("pulse_calc_dag_states")
          .update({
            statement_inputs: {
              ...prevSi,
              actualMonths: { ...(prevSi.actualMonths || {}), ...(prevPerfHist.actualMonths || {}) },
              perfManualByYm: { ...(prevSi.perfManualByYm || {}), ...(prevPerfHist.perfManualByYm || {}) },
            },
            fy_start_date: newDual.pulseFyCalendar?.fyStartIso || fyStartDate,
          })
          .eq("id", existingDagRow.id)
          .eq("client_id", sbCtx.clientId);
        if (dagUpdErr) {
          throw new Error(`Failed updating DAG state during FY start date change: ${dagUpdErr.message}`);
        }
      }
    }
    invalidateClientYmLookupsCache(sbCtx.clientId);
  }

  const nowIso = new Date().toISOString();
  const persistOps = [];

  if (hasMakingUpCos && makingUpCosDisplay !== null) {
    persistOps.push((async () => {
      const nextRawScalars = {
        ...(outgRow112?.raw_scalars && typeof outgRow112.raw_scalars === "object" ? outgRow112.raw_scalars : {}),
        "0": makingUpCosPct,
      };
      if (outgRow112?.id) {
        const { error: outgUpdErr } = await sb
          .from("pulse_outgoing_items")
          .update({ name: makingUpCosDisplay, raw_scalars: nextRawScalars })
          .eq("id", outgRow112.id);
        if (outgUpdErr) throw new Error(`Failed updating Outgoings row 112: ${outgUpdErr.message}`);
      } else {
        const { error: outgInsErr } = await sb
          .from("pulse_outgoing_items")
          .insert({
            client_id: sbCtx.clientId,
            client_name: resolvedName,
            section: "making_up_cos",
            sort_order: 112,
            sheet_row_num: 112,
            name: makingUpCosDisplay,
            vat_applicable: "No",
            invoice_timing: "Curr",
            payment_timing: "Curr",
            delivery_pct: 0,
            is_hidden: false,
            is_system_row: false,
            monthly_amounts: {},
            monthly_ym_amounts: {},
            fy_totals: {},
            raw_scalars: nextRawScalars,
            custom_formulas: {},
            cell_notes: {},
            field_formulas: {},
            field_notes: {},
          });
        if (outgInsErr) throw new Error(`Failed inserting Outgoings row 112: ${outgInsErr.message}`);
      }

      if (Number(makingUpCosPct) > 0) {
        const { data: row111Existing, error: row111ReadErr } = await sb
          .from("pulse_outgoing_items")
          .select("id")
          .eq("client_id", sbCtx.clientId)
          .eq("sheet_row_num", 111)
          .maybeSingle();
        if (row111ReadErr) throw new Error(`Failed checking Outgoings row 111: ${row111ReadErr.message}`);
        if (!row111Existing?.id) {
          const pctLabel = Math.round(Number(makingUpCosPct) * 100000) / 1000;
          const { error: row111InsErr } = await sb
            .from("pulse_outgoing_items")
            .insert({
              client_id: sbCtx.clientId,
              client_name: resolvedName,
              section: "making_up_cos",
              sort_order: 111,
              sheet_row_num: 111,
              name: `Making up CoS to ${pctLabel}%`,
              vat_applicable: "Yes",
              invoice_timing: "Curr",
              payment_timing: "Next",
              delivery_pct: 1,
              is_hidden: false,
              is_system_row: true,
              monthly_amounts: {},
              monthly_ym_amounts: {},
              fy_totals: {},
              raw_scalars: {},
              custom_formulas: {},
              cell_notes: {},
              field_formulas: {},
              field_notes: {},
            });
          if (row111InsErr) throw new Error(`Failed inserting Outgoings row 111: ${row111InsErr.message}`);
        }
      }
    })());
  }

  if (settings.automation?.frequencies) {
    persistOps.push(mirrorAutomationFrequenciesToSyncSchedules(resolvedName, settings.automation.frequencies));
  }

  if (settings.accounting?.toolInUse || settings.crm?.toolInUse || settings.crm?.crmDrives) {
    persistOps.push((async () => {
      try {
        await mirrorIntegrationToolsToClientMetadataAndSetupState_({
          sb,
          clientId: sbCtx.clientId,
          clientName: resolvedName,
          normalizedKey: sbCtx.normalizedKey || tki.normalized_key || "",
          ...(settings.accounting?.toolInUse ? { accountingTool } : {}),
          ...(settings.crm?.toolInUse ? { crmTool } : {}),
          ...(settings.crm?.crmDrives ? { crmDrives } : {}),
          nowIso,
        });
      } catch (mirrorErr) {
        console.warn("⚠️ Failed mirroring integration tools from saveClientSettings:", mirrorErr.message);
      }
    })());
  }

  if (rawAzureSecret !== null && rawAzureSecret !== undefined && rawAzureSecret !== "••••••••") {
    const trimmedSecret = rawAzureSecret.trim();
    const excelCredsMeta = crmConnectionConfig?.excel || {};
    persistOps.push((async () => {
      const { getIntegrationTokens, saveIntegrationTokens, deleteIntegrationTokens } = await import("./vaultService.js");
      const targetMasterId = sbCtx.masterSheetId || masterSheetId || "";
      const existingGrant = await getIntegrationTokens({
        clientKey: resolvedName,
        masterSheetId: targetMasterId,
        tool: "excel",
      }).catch(() => null);
      const existingTokens = existingGrant?.tokens || {};
      if (trimmedSecret.length > 0) {
        await saveIntegrationTokens({
          clientKey: resolvedName,
          clientName: resolvedName,
          masterSheetId: targetMasterId,
          tool: "excel",
          tokens: {
            accessToken: existingTokens.accessToken || "manual_azure_app_creds",
            refreshToken: existingTokens.refreshToken || "",
            idToken: existingTokens.idToken || "",
            scope: existingTokens.scope || "",
            expiresIn: existingGrant?.expiresAt
              ? Math.max(60, Math.round((existingGrant.expiresAt - Date.now()) / 1000))
              : 365 * 86400,
            azureClientSecret: trimmedSecret,
          },
          metadata: {
            ...(existingGrant?.metadata || {}),
            azureTenantId: excelCredsMeta.azureTenantId || existingGrant?.metadata?.azureTenantId || "",
            azureClientId: excelCredsMeta.azureClientId || existingGrant?.metadata?.azureClientId || "",
          },
        });
      } else if (existingTokens.refreshToken) {
        await saveIntegrationTokens({
          clientKey: resolvedName,
          clientName: resolvedName,
          masterSheetId: targetMasterId,
          tool: "excel",
          tokens: {
            accessToken: existingTokens.accessToken || "manual_azure_app_creds",
            refreshToken: existingTokens.refreshToken,
            idToken: existingTokens.idToken || "",
            scope: existingTokens.scope || "",
            expiresIn: existingGrant?.expiresAt
              ? Math.max(60, Math.round((existingGrant.expiresAt - Date.now()) / 1000))
              : 365 * 86400,
          },
          metadata: {
            ...(existingGrant?.metadata || {}),
            azureTenantId: excelCredsMeta.azureTenantId || existingGrant?.metadata?.azureTenantId || "",
            azureClientId: excelCredsMeta.azureClientId || existingGrant?.metadata?.azureClientId || "",
          },
        });
      } else if (existingGrant) {
        await deleteIntegrationTokens({
          clientKey: resolvedName,
          masterSheetId: targetMasterId,
          tool: "excel",
        }).catch(() => { });
      }
    })());
  }

  const syncPatch = {};
  if (invMetaChanged && nextInvMeta) syncPatch.inv_app_list_meta = nextInvMeta;
  if (jnlMetaChanged && nextJnlMeta) syncPatch.jnl_app_list_meta = nextJnlMeta;
  if (crmListConfigChanged && nextCrmListConfig) syncPatch.crm_list_config = nextCrmListConfig;
  if (crmCompControlsChanged && nextCrmCompControls) syncPatch.crm_comp_controls = nextCrmCompControls;

  const toControlMonthsVal_ = (raw) => {
    const s = String(raw ?? "").trim();
    if (!s) return "";
    const n = Number(s);
    return Number.isFinite(n) ? n : s;
  };
  if (
    (settings.automation?.invoices?.monthsForOthers !== undefined || settings.automation?.invoices?.monthsToCompare !== undefined) &&
    Array.isArray(/** @type {any} */ (syncCfg).inv_comp_controls?.headerRows?.[1])
  ) {
    syncPatch.inv_comp_controls = {
      .../** @type {any} */ (syncCfg).inv_comp_controls,
      headerRows: /** @type {any} */ (syncCfg).inv_comp_controls.headerRows.map((row, idx) => {
        if (idx === 1 && Array.isArray(row)) {
          const copy = [...row];
          copy[0] = toControlMonthsVal_(automationConfig.invoices.monthsForOthers ?? automationConfig.invoices.monthsToCompare);
          return copy;
        }
        return row;
      }),
    };
  }
  if (
    (settings.automation?.expenses?.monthsForOthers !== undefined || settings.automation?.expenses?.monthsToCompare !== undefined) &&
    Array.isArray(/** @type {any} */ (syncCfg).dir_comp_controls?.headerRows?.[1])
  ) {
    syncPatch.dir_comp_controls = {
      .../** @type {any} */ (syncCfg).dir_comp_controls,
      headerRows: /** @type {any} */ (syncCfg).dir_comp_controls.headerRows.map((row, idx) => {
        if (idx === 1 && Array.isArray(row)) {
          const copy = [...row];
          copy[0] = toControlMonthsVal_(automationConfig.expenses.monthsForOthers ?? automationConfig.expenses.monthsToCompare);
          return copy;
        }
        return row;
      }),
    };
  }

  if (Object.keys(syncPatch).length > 0) {
    persistOps.push((async () => {
      try {
        await patchTenantConnectorConfig(sbCtx, syncPatch, { supabase: sb, clientName: resolvedName });
      } catch (syncUpdErr) {
        console.warn("⚠️ Failed patching tenant connector config from saveClientSettings:", syncUpdErr.message);
      }
    })());
  }

  if (
    settings.accounting &&
    (Array.isArray(settings.accounting.bankAccounts) ||
      Array.isArray(settings.accounting.nonCashBankAccounts) ||
      hasTaxReserveUpdate)
  ) {
    const shouldSyncCash = Array.isArray(settings.accounting.bankAccounts) || cashAccountsDeduped;
    persistOps.push((async () => {
      try {
        await syncBankAccountsToReconKeyInfoGrid(sb, sbCtx.clientId, {
          cashDetails: shouldSyncCash ? bankAccountDetails : null,
          nonCashDetails: Array.isArray(settings.accounting.nonCashBankAccounts) ? trackedNonCashAccounts : null,
          clientName: resolvedName,
        });
        invalidateClientRelationalReconCache(resolvedName);
      } catch (reconSyncErr) {
        console.warn("⚠️ Failed patching pulse_recon_configs.key_info_grid from saveClientSettings:", reconSyncErr.message);
      }
    })());
    if (shouldSyncCash) {
      persistOps.push(
        syncEomCachedBankAccountsForClient(resolvedName, trackedBankAccounts, "client_settings")
      );
    }
  }

  await Promise.all(persistOps);

  if (
    settings.accounting?.depreciationTreatment &&
    typeof settings.accounting.depreciationTreatment === "object" &&
    !Array.isArray(settings.accounting.depreciationTreatment) &&
    sbCtx?.clientId
  ) {
    try {
      const { saveAndApplyClientDepreciationTreatment } = await import("./yeJournalTreatmentsService.js");
      await saveAndApplyClientDepreciationTreatment(
        sbCtx,
        settings.accounting.depreciationTreatment,
        { skipFinalRecalc: true, supabase: sb }
      );
    } catch (depErr) {
      const msg = depErr?.message || String(depErr);
      console.warn("⚠️ Failed persisting depreciation treatment from saveClientSettings:", msg);
      warnings.push(`Depreciation treatment could not be applied: ${msg}`);
    }
  }

  if (nextCommissionsConfig && sbCtx?.clientId) {
    try {
      const { reconcileClientCrmCommissions } = await import("./commissionsService.js");
      await reconcileClientCrmCommissions({
        clientId: sbCtx.clientId,
        clientName: resolvedName,
        supabase: sb,
      });
    } catch (commErr) {
      const msg = commErr?.message || String(commErr);
      console.warn("⚠️ Failed reconciling CRM commissions after Client Settings save:", msg);
      warnings.push(`Commissions could not be reconciled: ${msg}`);
    }
  }

  // Determine downstream relational recalculation & native master comparison needs
  const customKeys = settings.customisation ? Object.keys(settings.customisation) : [];
  const hasNonKpiCustomisation = customKeys.some((k) => k !== "kpiColouring");
  const jobs = settings.jobs || {};
  const hasJobsNonMappings =
    jobs.jobCostingStyle !== undefined ||
    jobs.standardChargeOutRate !== undefined ||
    jobs.contractorDayRate !== undefined ||
    jobs.dateAdjustment !== undefined ||
    Array.isArray(jobs.productLines) ||
    Array.isArray(jobs.leadSources);
  const needsCalcRecompute = Boolean(
    settings.main ||
    hasNonKpiCustomisation ||
    settings.accounting?.rechargedExpensesDeliveryPct !== undefined ||
    hasDepreciationTreatmentUpdate ||
    (hasExpectedPaymentModeUpdate && prevExpectedPaymentDateMode !== nextExpectedPaymentDateMode) ||
    Boolean(nextCommissionsConfig) ||
    hasJobsNonMappings
  );

  let didPureRelRecalc = false;
  if (needsCalcRecompute && sbCtx.phase9CalcMode === "pure_relational") {
    if (
      jobs.standardChargeOutRate !== undefined ||
      jobs.contractorDayRate !== undefined ||
      jobs.jobCostingStyle !== undefined
    ) {
      const { syncRelationalJobCustomFormulasDirect_ } = await import("./relationalJobFormulaSyncService.js");
      await syncRelationalJobCustomFormulasDirect_(sb, sbCtx, ["Confirmed", "Pipeline"]);
    }
    await recalculateClientPureRelational({
      clientId: sbCtx.clientId,
      clientName: resolvedName,
      persist: true,
      rollingHorizon: fyStartChanged ? true : undefined,
      forceRefreshHeaders: Boolean(fyStartChanged),
    });
    didPureRelRecalc = true;
  }

  const compDomains = new Set();
  if (settings.main) {
    compDomains.add("inv");
    compDomains.add("dir");
    compDomains.add("crm");
    compDomains.add("pl");
    compDomains.add("time");
  }
  if (settings.customisation?.makingUpCos !== undefined || hasMakingUpCos) {
    compDomains.add("dir");
  }
  if (settings.accounting) {
    compDomains.add("inv");
    compDomains.add("dir");
    compDomains.add("pl");
  }
  if (settings.crm || settings.crmStatusMapping || settings.jobs) {
    compDomains.add("crm");
  }
  if (settings.automation) {
    if (settings.automation.invoices || settings.automation.frequencies?.invoices !== undefined) compDomains.add("inv");
    if (settings.automation.expenses || settings.automation.frequencies?.expenses !== undefined) compDomains.add("dir");
    if (settings.automation.crm || settings.automation.frequencies?.crm !== undefined) compDomains.add("crm");
  }

  if (compDomains.size > 0) {
    const compPromise = computeAndPersistNativeMasterComparisons(sbCtx, {
      source: "db",
      domains: Array.from(compDomains),
    }).catch((err) => {
      console.warn(`⚠️ Background master comparison refresh failed for ${resolvedName}:`, err.message);
    });
    if (!deferMasterRecompute) {
      await compPromise;
    } else {
      runBackgroundTask_(compPromise);
    }
  }

  if (sbCtx.sheetBridgeMode === "live") {
    const dirtyTabs = new Set(["KeyInfo"]);
    if (hasMakingUpCos || hasDepreciationTreatmentUpdate) dirtyTabs.add("Outgoings");
    if (hasJobsNonMappings) {
      dirtyTabs.add("Confirmed");
      dirtyTabs.add("Pipeline");
    }
    if (didPureRelRecalc || fyStartChanged || settings.main || hasNonKpiCustomisation) {
      for (const t of [
        "Salaries",
        "Outgoings",
        "Budget",
        "NBtoFind",
        "Year0Data",
        "GPbyPL",
        "Performance",
        "Dashboard",
        "Cash",
        "VAT",
      ]) {
        dirtyTabs.add(t);
      }
    }
    const { scheduleOutboundSheetBridgeSync } = await import("./clientSheetBridgeService.js");
    scheduleOutboundSheetBridgeSync(resolvedName, Array.from(dirtyTabs));
  }

  const savedAt = new Date().toISOString();
  await invalidateClientSettingsCaches_({
    clientName: resolvedName,
    clientId: sbCtx.clientId,
    masterSheetId,
    clientSheetId: resolvedClientSheetId,
    settings,
    savedAt,
  });

  return { success: true, savedAt, ...(warnings.length > 0 ? { warnings } : {}) };
}

/**
 * Saves modified client settings to Master and Client Google Sheets (or relationally
 * to `tenant_key_info` for Supabase-native tenants), and updates caches immediately.
 */
export async function saveClientSettings({
  clientName,
  masterSheetId,
  clientSheetId = undefined,
  settings,
  resetKpiToParent = false,
  deferMasterRecompute = true
}) {
  if (!clientName || !masterSheetId || !settings) {
    throw new Error("Missing clientName, masterSheetId, or settings payload.");
  }

  const sbCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId }).catch(() => null);
  if (
    sbCtx?.clientId &&
    sbCtx.masterMode === "supabase" &&
    (sbCtx.phase9CalcMode === "pure_relational" ||
      sbCtx.financialsReadMode === "relational" ||
      sbCtx.gridStorageRetired)
  ) {
    return saveClientSettingsRelational_({
      sbCtx,
      clientName,
      masterSheetId,
      clientSheetId,
      settings,
      resetKpiToParent,
      deferMasterRecompute,
    });
  }

  const sheets = await getSheetsClient();
  const masterUpdates = [];
  const clientUpdates = [];

  // Helper for single cell update
  const addMasterCell = (range, val) => {
    if (val !== undefined && val !== null) {
      masterUpdates.push({ range, values: [[String(sanitizeFormulaInput(String(val)))]] });
    }
  };
  const addClientCell = (range, val) => {
    if (val !== undefined && val !== null && clientSheetId) {
      clientUpdates.push({ range, values: [[String(sanitizeFormulaInput(String(val)))]] });
    }
  };

  // Helper for 1D column arrays (e.g. BA2:BA17, AT4:AT22)
  const addMasterColumnSlice = (startColLetter, startRow, endRow, items) => {
    const totalRows = endRow - startRow + 1;
    const values = [];
    for (let i = 0; i < totalRows; i++) {
      values.push([items[i] !== undefined ? String(sanitizeFormulaInput(String(items[i]))) : ""]);
    }
    masterUpdates.push({
      range: `KeyInfo!${startColLetter}${startRow}:${startColLetter}${endRow}`,
      values
    });
  };

  // 1. MAIN (KeyInfo)
  if (settings.main) {
    addMasterCell("KeyInfo!B2", settings.main.pulseStartDate);
    addMasterCell("KeyInfo!B6", settings.main.vatQuarters);
    addMasterCell("KeyInfo!B8", settings.main.vatPaymentScheme);
    addMasterCell("KeyInfo!B9", settings.main.vatRate);
    addMasterCell("KeyInfo!B12", settings.main.payeCycle);
    addMasterCell("KeyInfo!B17", settings.main.primaryCurrency);
    addMasterCell("KeyInfo!B18", settings.main.employmentAllowanceEligible);
    if (settings.main.employmentAllowanceAmount) {
      addMasterCell("KeyInfo!B19", settings.main.employmentAllowanceAmount);
    }
    if (settings.main.contractorsHandling !== undefined) {
      addMasterCell("KeyInfo!B20", normalizeContractorsHandling_(settings.main.contractorsHandling, "Notes metadata"));
    }
    if (settings.main.useGrossProfitMethod !== undefined) {
      addMasterCell("KeyInfo!B16", normalizeYesNo_(settings.main.useGrossProfitMethod, "Yes"));
    }
    if (settings.main.revenueSpreadMethod !== undefined) {
      addMasterCell("KeyInfo!D15", normalizeRevenueSpreadMethod_(settings.main.revenueSpreadMethod, "EvenByMonth"));
    }
    if (settings.main.unevenSplit !== undefined) {
      addMasterCell("KeyInfo!D16", normalizeYesNo_(settings.main.unevenSplit, "Yes"));
    }
    if (settings.main.qbTaxRegion !== undefined) {
      addMasterCell("KeyInfo!X5", normalizeQbTaxRegion_(settings.main.qbTaxRegion));
    }
    if (settings.main.hoursPerWorkday !== undefined) {
      addMasterCell("KeyInfo!B22", String(normalizeHoursPerWorkday_(settings.main.hoursPerWorkday, 7.5)));
    }
    if (settings.main.externalSheetLinking !== undefined) {
      const normExtLink = String(settings.main.externalSheetLinking || "No").trim().toLowerCase() === "yes" ? "Yes" : "No";
      addMasterCell("KeyInfo!H3", "Revenue / direct costs external sheet linking");
      addMasterCell("KeyInfo!I3", normExtLink);
      if (clientSheetId) {
        addClientCell("KeyInfo!H3", "Revenue / direct costs external sheet linking");
        addClientCell("KeyInfo!I3", normExtLink);
      }
    }
  }

  // 2. CUSTOMISATION (KeyInfo)
  if (settings.customisation) {
    const revFocus = String(settings.customisation.revenueFocus || "Revenue").trim();
    const dcMode = revFocus === "Income"
      ? "Pass-through"
      : (settings.customisation.directCostsMode === "Pass-through" ? "Pass-through" : "Contractors");
    addMasterCell("KeyInfo!B15", revFocus);
    addMasterCell("KeyInfo!D8", dcMode);
    addMasterCell("KeyInfo!B10", settings.customisation.taxPaymentMethod);
    addMasterCell("KeyInfo!D4", settings.customisation.currencySymbol);
    addMasterCell("KeyInfo!D5", settings.customisation.thousandsSeparator);
    addMasterCell("KeyInfo!F8", settings.customisation.invoiceMethod);
    addMasterCell("KeyInfo!F11", settings.customisation.profitSharePercent);
    addMasterCell("KeyInfo!F12", settings.customisation.profitShareAccrual);
    addMasterCell("KeyInfo!F13", settings.customisation.profitSharePayment);
    if (settings.customisation.makingUpCostOfSalePercent !== undefined && settings.customisation.makingUpCostOfSalePercent !== null) {
      let rawCosPct = String(settings.customisation.makingUpCostOfSalePercent).trim();
      if (rawCosPct !== "" && !rawCosPct.includes("%") && /^-?\d+(\.\d+)?$/.test(rawCosPct)) {
        const numVal = parseFloat(rawCosPct);
        if (numVal >= 1 || numVal === 0) {
          rawCosPct = `${rawCosPct}%`;
        }
      }
      addClientCell("Outgoings!A112", rawCosPct);
    }

    // KPI Colouring Rules
    if (resetKpiToParent) {
      // Restore the template IMPORTRANGE formula and clear downstream cells
      const clearBlankRows = Array.from({ length: 21 }, () => ["", ""]);
      clearBlankRows[0] = ['=importrange(KeyInfo!$E$1,"KeyInfo!A120:B140")', ""];
      masterUpdates.push({
        range: "KeyInfo!A120:B140",
        values: clearBlankRows
      });
    } else if (settings.customisation.kpiColouring) {
      const k = settings.customisation.kpiColouring;
      const s = (v) => String(sanitizeFormulaInput(String(v || "")));
      // Write full static 2D block to cleanly replace importrange without #REF! spill
      const kpiBlock = [
        ["KPI colouring rules", ""],
        ["", ""],
        ["Gross profit", ""],
        ["Green is above:", s(k.grossProfit?.greenAbove)],
        ["Orange is above / red is below", s(k.grossProfit?.orangeAbove)],
        ["", ""],
        ["", ""],
        ["Overheads", ""],
        ["Red is above", s(k.overheads?.redAbove)],
        ["Orange is below, green is above", s(k.overheads?.greenAbove)],
        ["", ""],
        ["", ""],
        ["Operating profit", ""],
        ["Green is above", s(k.operatingProfit?.greenAbove)],
        ["Orange is above, red is below", s(k.operatingProfit?.orangeAbove)],
        ["", ""],
        ["", ""],
        ["Staff costs to income / revenue ratio", ""],
        ["Red is above", s(k.staffCostsRatio?.redAbove)],
        ["Orange is above", s(k.staffCostsRatio?.orangeAbove)],
        ["Green is above, orange below", s(k.staffCostsRatio?.greenAbove)]
      ];
      masterUpdates.push({
        range: "KeyInfo!A120:B140",
        values: kpiBlock
      });
    }
  } else if (resetKpiToParent) {
    const clearBlankRows = Array.from({ length: 21 }, () => ["", ""]);
    clearBlankRows[0] = ['=importrange(KeyInfo!$E$1,"KeyInfo!A120:B140")', ""];
    masterUpdates.push({
      range: "KeyInfo!A120:B140",
      values: clearBlankRows
    });
  }

  // 3. ACCOUNTING (KeyInfo)
  if (settings.accounting) {
    if (settings.accounting.toolInUse) {
      addMasterCell("KeyInfo!Q4", settings.accounting.toolInUse);
    }
    if (Array.isArray(settings.accounting.bankAccounts)) {
      const rows = [];
      const details = Array.isArray(settings.accounting.bankAccountDetails)
        ? settings.accounting.bankAccountDetails
        : [];
      for (let i = 0; i < 10; i++) {
        const name = settings.accounting.bankAccounts[i] !== undefined ? String(settings.accounting.bankAccounts[i]).trim() : "";
        let id = "";
        if (name) {
          const match = details.find(d => d.name === name);
          id = match?.id || (Array.isArray(settings.accounting.bankAccountIds) ? settings.accounting.bankAccountIds[i] || "" : "");
        }
        rows.push([String(sanitizeFormulaInput(name)), String(sanitizeFormulaInput(String(id)))]);
      }
      masterUpdates.push({
        range: "KeyInfo!H12:I21",
        values: rows
      });
    }
    if (Array.isArray(settings.accounting.nonCashBankAccounts)) {
      const rows = [];
      const details = Array.isArray(settings.accounting.nonCashBankAccountDetails)
        ? settings.accounting.nonCashBankAccountDetails
        : [];
      for (let i = 0; i < 6; i++) {
        const name = settings.accounting.nonCashBankAccounts[i] !== undefined ? String(settings.accounting.nonCashBankAccounts[i]).trim() : "";
        let id = "";
        if (name) {
          const match = details.find(d => d.name === name);
          id = match?.id || (Array.isArray(settings.accounting.nonCashBankAccountIds) ? settings.accounting.nonCashBankAccountIds[i] || "" : "");
        }
        rows.push([String(sanitizeFormulaInput(name)), String(sanitizeFormulaInput(String(id)))]);
      }
      masterUpdates.push({
        range: "KeyInfo!H23:I28",
        values: rows
      });
    }
    if (Array.isArray(settings.accounting.contractorsManual)) {
      addMasterColumnSlice("AT", 4, 22, settings.accounting.contractorsManual);
    }
    if (Array.isArray(settings.accounting.passThroughManual)) {
      addMasterColumnSlice("AT", 24, 40, settings.accounting.passThroughManual);
    }
    if (settings.accounting.mappings) {
      const m = settings.accounting.mappings;
      if (Array.isArray(m.revenue)) addMasterColumnSlice("BA", 2, 17, m.revenue);
      if (Array.isArray(m.cosStaffCosts)) addMasterColumnSlice("BA", 19, 28, m.cosStaffCosts);
      if (Array.isArray(m.nonCosStaffCosts)) addMasterColumnSlice("BA", 35, 43, m.nonCosStaffCosts);
      if (Array.isArray(m.corporationTax)) addMasterColumnSlice("BA", 50, 52, m.corporationTax);
      if (Array.isArray(m.depreciation)) addMasterColumnSlice("BA", 54, 56, m.depreciation);
      if (Array.isArray(m.otherCostOfSale)) addMasterColumnSlice("BA", 59, 78, m.otherCostOfSale);
      if (Array.isArray(m.nonOperatingIncome)) addMasterColumnSlice("BA", 81, 93, m.nonOperatingIncome);
      if (Array.isArray(m.nonOperatingExpenses)) addMasterColumnSlice("BA", 101, 110, m.nonOperatingExpenses);
      if (Array.isArray(m.ignore)) addMasterColumnSlice("BA", 128, 180, m.ignore);
    }
    if (settings.accounting.invoiceNumberFormatting !== undefined) {
      addMasterCell("InvAppList!F1", "Full");
    }
    if (settings.accounting.expenseStatusMapping !== undefined) {
      addMasterCell("JnlAppList!F2", settings.accounting.expenseStatusMapping);
    }
    if (settings.accounting.rechargedExpensesDeliveryPct !== undefined) {
      const rawPct = String(settings.accounting.rechargedExpensesDeliveryPct ?? "").trim();
      const numVal = rawPct === "0" || rawPct === "0%" || rawPct === "0.0%" ? 0 : 1;
      const c21Note =
        "Recharged expenses delivery % (100% = recharged expenses captured as CoS, 0% = captured within overhead categories)";
      masterUpdates.push({
        range: "KeyInfo!C21:D21",
        values: [[c21Note, numVal]],
      });
      if (clientSheetId) {
        clientUpdates.push({
          range: "KeyInfo!C21:D21",
          values: [[c21Note, numVal]],
        });
      }
    }
  }

  // 4. CRM (KeyInfo & CRMList)
  if (settings.crm) {
    if (settings.crm.toolInUse) addMasterCell("KeyInfo!Q8", settings.crm.toolInUse);
    if (settings.crm.crmDrives) addMasterCell("KeyInfo!Q9", settings.crm.crmDrives);

    // CRM Field Mappings (CRMList!AB2:AN2 and CRMList!A2:M2)
    if (Array.isArray(settings.crm.fieldMappings) && settings.crm.fieldMappings.length === 13) {
      const crmFieldsRow = settings.crm.fieldMappings.map(f => String(sanitizeFormulaInput(String(f.crmField || "").trim())));
      const formatRulesRow = settings.crm.fieldMappings.map(f => String(sanitizeFormulaInput(String(f.formatRule !== undefined ? f.formatRule : "").trim())));
      masterUpdates.push({
        range: "CRMList!AB2:AN2",
        values: [crmFieldsRow]
      });
      masterUpdates.push({
        range: "CRMList!A2:M2",
        values: [formatRulesRow]
      });
    }

    // Confirmed & Pipeline Definitions (CRMList!DD2, DF2, DH2, EE2)
    if (settings.crm.jobDefinitions) {
      const jd = settings.crm.jobDefinitions;
      addMasterCell("CRMList!DD2", jd.confirmedLikelihood !== undefined ? jd.confirmedLikelihood : "");
      addMasterCell("CRMList!DF2", jd.confirmedStatus !== undefined ? jd.confirmedStatus : "");
      addMasterCell("CRMList!DH2", jd.confirmedOperator !== undefined ? jd.confirmedOperator : "Or");
      addMasterCell("CRMList!EE2", jd.pipelineExcludedStatuses !== undefined ? jd.pipelineExcludedStatuses : "");
    }

    // Conditional Tool fields
    const candidateSheetUrl = sanitizeCrmGoogleSheetUrl_(settings.crm.googleSheetUrl);
    if (candidateSheetUrl) {
      await assertExternalCrmSpreadsheet(sheets, candidateSheetUrl);
    }
    addMasterCell("KeyInfo!X11", candidateSheetUrl);
    addMasterCell("KeyInfo!X12", settings.crm.googleSheetTab || "");
    addMasterCell("KeyInfo!X13", settings.crm.googleSheetKeyHeaders || "");
    addMasterCell("KeyInfo!X14", settings.crm.googleSheetHeaderRow || "");
    addMasterCell("KeyInfo!X15", "");
    addMasterCell("KeyInfo!X16", settings.crm.clickUpListId || "");
    addMasterCell("KeyInfo!X17", settings.crm.clickUpViewId || "");
    addMasterCell("KeyInfo!X24", settings.crm.mondayBoardId || "");

    if (settings.crm.excel) {
      const ex = settings.crm.excel;
      if (ex.azureTenantId !== undefined) addMasterCell("KeyInfo!X33", ex.azureTenantId || "");
      if (ex.azureClientId !== undefined) addMasterCell("KeyInfo!X34", ex.azureClientId || "");
      addMasterCell("KeyInfo!X36", ex.driveId || "");
      addMasterCell("KeyInfo!X37", ex.fileId || "");
      addMasterCell("KeyInfo!X38", ex.worksheetName || "");
      addMasterCell("KeyInfo!X39", ex.range || "");
      addMasterCell("KeyInfo!X40", ex.columnRow || "");
      addMasterCell("KeyInfo!X41", ex.keyHeaders || "");
    }
  }

  // 5. CRM STATUS MAPPING (KeyInfo!L32:N75)
  if (Array.isArray(settings.crmStatusMapping)) {
    const rows = [];
    for (let r = 0; r < 44; r++) {
      const item = settings.crmStatusMapping[r];
      if (item && item.status) {
        rows.push([
          String(sanitizeFormulaInput(String(item.status))),
          String(sanitizeFormulaInput(String(item.likelihood || ""))),
          String(sanitizeFormulaInput(String(item.startDateRule || "")))
        ]);
      } else {
        rows.push(["", "", ""]);
      }
    }
    masterUpdates.push({
      range: "KeyInfo!L32:N75",
      values: rows
    });
  }

  // 6. JOBS (Date Adjustment, Product Lines, Lead Sources, Job Costing Style)
  if (settings.jobs) {
    if (
      settings.jobs.jobCostingStyle !== undefined ||
      settings.jobs.standardChargeOutRate !== undefined ||
      settings.jobs.contractorDayRate !== undefined
    ) {
      const jcStyle = String(settings.jobs.jobCostingStyle || "Standard").trim() === "JobCosting" ? "JobCosting" : "Standard";
      const stdRate = String(sanitizeFormulaInput(String(settings.jobs.standardChargeOutRate ?? "2750"))).trim() || "2750";
      const conRate = String(sanitizeFormulaInput(String(settings.jobs.contractorDayRate ?? "2000"))).trim() || "2000";
      masterUpdates.push({
        range: "KeyInfo!C11:D13",
        values: [
          ["Job table style", jcStyle],
          ["Standard charge out rate", stdRate],
          ["Contractor day rate", conRate],
        ],
      });

      if (jcStyle === "JobCosting") {
        // Ensure CRMComp uses unified standard Revenue/Start/End headers while Ignoring Direct Costs
        masterUpdates.push(
          { range: "CRMComp!BO5:BP5", values: [["", ""]] },
          { range: "CRMComp!BR5", values: [[""]] },
          { range: "CRMComp!CP4:CQ4", values: [["", "Ignore"]] },
          { range: "CRMComp!CU4:CV4", values: [["", ""]] },
          { range: "CRMComp!FT5:FU5", values: [["", ""]] },
          { range: "CRMComp!FW5", values: [[""]] },
          { range: "CRMComp!GU4:GV4", values: [["", "Ignore"]] },
          { range: "CRMComp!GZ4:HA4", values: [["", ""]] },
          { range: "CRMComp!HB5:HC5", values: [["% likel.", "Copied to confirmed tab?"]] }
        );

        // If Client Sheet has not yet been provisioned with active JobCosting breakdown headers, provision K/M:O/Q & active formulas
        if (clientSheetId) {
          try {
            const hdrCheck = await withRetry(() => sheets.spreadsheets.values.batchGet({
              spreadsheetId: clientSheetId,
              ranges: ["Confirmed!K1", "Pipeline!K1"],
              valueRenderOption: "FORMATTED_VALUE",
            }));
            const confK1 = String(hdrCheck.data?.valueRanges?.[0]?.values?.[0]?.[0] || "").trim().toLowerCase();
            const pipeK1 = String(hdrCheck.data?.valueRanges?.[1]?.values?.[0]?.[0] || "").trim().toLowerCase();
            const jcHeadersFtoRConf = [[
              "", "", "", "", "",
              "Contractor costs",
              "",
              "Equiv no of days in project",
              "Equiv contr costs",
              "Cont. costs check",
              "",
              "External costs",
              "Recharged expenses (excl VAT)",
            ]];
            const jcHeadersFtoRPipe = [[
              "", "", "", "", "",
              "Contractor costs",
              "",
              "Equiv no of days in project",
              "Equiv contr costs",
              "Cont. costs check",
              "",
              "External costs",
              "",
            ]];
            if (confK1 !== "contractor costs") {
              clientUpdates.push(
                { range: "Confirmed!F1:R1", values: jcHeadersFtoRConf },
                { range: "Confirmed!K2", values: [["=M2*KeyInfo!$D$13"]] },
                { range: "Confirmed!M2:O2", values: [["=AG2/KeyInfo!$D$12", "=M2*KeyInfo!$D$13", "=N2-K2"]] },
                { range: "Confirmed!AH2", values: [['=if(K2+Q2=0,"",K2+Q2)']] },
                { range: "Confirmed!AO2", values: [['=if(AL2>AM2,"Err","")']] }
              );
            }
            if (pipeK1 !== "contractor costs") {
              clientUpdates.push(
                { range: "Pipeline!F1:R1", values: jcHeadersFtoRPipe },
                { range: "Pipeline!K2", values: [["=M2*KeyInfo!$D$13"]] },
                { range: "Pipeline!M2:O2", values: [["=AG2/KeyInfo!$D$12", "=M2*KeyInfo!$D$13", "=N2-K2"]] },
                { range: "Pipeline!AH2", values: [['=if(K2+Q2=0,"",K2+Q2)']] },
                { range: "Pipeline!AO2", values: [['=if(AL2>AM2,"Err","")']] }
              );
            }
          } catch (provErr) {
            console.warn("Could not check/provision JobCosting headers on Client Sheet:", provErr.message);
          }
        }
      }
    }

    if (settings.jobs.dateAdjustment) {
      const da = settings.jobs.dateAdjustment;
      addMasterCell("KeyInfo!F15", da.projectStartDate);
      addMasterCell("KeyInfo!F16", da.projectEndDate);
      addMasterCell("KeyInfo!F17", da.retainerDates);
      addMasterCell("KeyInfo!F18", da.retainerDur);
      addMasterCell("KeyInfo!F19", da.moveCrmDatesIfPast);
      if (da.noEndDateRetainerMonths !== undefined) {
        addMasterCell("KeyInfo!D18", da.noEndDateRetainerMonths);
      }
    }
    if (Array.isArray(settings.jobs.productLines)) {
      addMasterColumnSlice("B", 23, 37, settings.jobs.productLines);
    }
    if (Array.isArray(settings.jobs.productLineMappings)) {
      const rows = [];
      for (let r = 0; r < 40; r++) {
        const item = settings.jobs.productLineMappings[r];
        if (item && (item.crmProductLine || item.mappedTo)) {
          rows.push([
            String(sanitizeFormulaInput(String(item.crmProductLine || ""))),
            String(sanitizeFormulaInput(String(item.mappedTo || "")))
          ]);
        } else {
          rows.push(["", ""]);
        }
      }
      masterUpdates.push({ range: "KeyInfo!E23:F62", values: rows });
    }
    if (Array.isArray(settings.jobs.leadSources)) {
      addMasterColumnSlice("G", 63, 72, settings.jobs.leadSources);
    }
    if (Array.isArray(settings.jobs.leadSourceMappings)) {
      const rows = [];
      for (let r = 0; r < 44; r++) {
        const item = settings.jobs.leadSourceMappings[r];
        if (item && (item.crmSource || item.mappedTo)) {
          rows.push([
            String(sanitizeFormulaInput(String(item.crmSource || ""))),
            String(sanitizeFormulaInput(String(item.mappedTo || "")))
          ]);
        } else {
          rows.push(["", ""]);
        }
      }
      masterUpdates.push({ range: "KeyInfo!I32:J75", values: rows });
    }
  }

  // 7. AUTOMATION (DataChgAlert)
  if (settings.automation) {
    const a = settings.automation;
    if (a.frequencies) {
      addMasterCell("DataChgAlert!Y2", a.frequencies.invoices);
      addMasterCell("DataChgAlert!Y3", a.frequencies.crm);
      addMasterCell("DataChgAlert!Y4", a.frequencies.expenses);
    }
    if (a.invoices) {
      const invMonthsForOthers = a.invoices.monthsForOthers ?? a.invoices.monthsToCompare;
      addMasterCell("DataChgAlert!B32", a.invoices.monthsToCompare);
      addMasterCell("DataChgAlert!B33", invMonthsForOthers);
      addMasterCell("DataChgAlert!D39", a.invoices.handlingMethod);
      addMasterCell("DataChgAlert!F39", a.invoices.monthTolerance);
      addMasterCell("DataChgAlert!H39", a.invoices.includeHalfThird);
      addMasterCell("DataChgAlert!B50", a.invoices.defaultProjectInvoiceDetails);
      addMasterCell("DataChgAlert!B51", a.invoices.defaultRetainerInvoiceDate);
      addMasterCell("DataChgAlert!B52", a.invoices.defaultDaysToPay);
      addMasterCell("DataChgAlert!B47", a.invoices.updateDaysToPayNewMonth);
      addMasterCell("DataChgAlert!B48", a.invoices.createInvoiceRowsRetainers);
      if (a.invoices.discrepancies) {
        const d = a.invoices.discrepancies;
        addMasterCell("DataChgAlert!B39", d.missingInvoice);
        addMasterCell("DataChgAlert!B40", d.clientMismatch);
        addMasterCell("DataChgAlert!B41", d.invAmtMismatch);
        addMasterCell("DataChgAlert!B42", d.sentDateMismatch);
        addMasterCell("DataChgAlert!B43", d.duplicateInvNo);
        addMasterCell("DataChgAlert!B44", d.fullyPaidMismatch);
        addMasterCell("DataChgAlert!B45", d.statusMismatch);
        addMasterCell("DataChgAlert!B46", d.selectDuplicateOverride);
      }
    }
    if (a.expenses) {
      const expMonthsForOthers = a.expenses.monthsForOthers ?? a.expenses.monthsToCompare;
      addMasterCell("DataChgAlert!B101", a.expenses.monthsToCompare);
      addMasterCell("DataChgAlert!B102", expMonthsForOthers);
      addMasterCell("DataChgAlert!B105", a.expenses.defaultDirectCostDetails);
      addMasterCell("DataChgAlert!B106", a.expenses.defaultRetainerExpenseDate);
      addMasterCell("DataChgAlert!H111", a.expenses.handlingMethod);
      addMasterCell("DataChgAlert!J111", a.expenses.monthTolerance);
      if (a.expenses.discrepancies) {
        const d = a.expenses.discrepancies;
        addMasterCell("DataChgAlert!B111", d.missingCost);
        addMasterCell("DataChgAlert!B112", d.duplicateAppId);
        addMasterCell("DataChgAlert!B113", d.descrMismatch);
        addMasterCell("DataChgAlert!B114", d.amountMismatch);
        addMasterCell("DataChgAlert!B115", d.vatMismatch);
        addMasterCell("DataChgAlert!B116", d.recDateMismatch);
        addMasterCell("DataChgAlert!B117", d.payDateMismatch);
        addMasterCell("DataChgAlert!B118", d.statusMismatch);
      }
    }
    if (a.crm) {
      if (a.crm.monthsToCompare !== undefined) {
        addMasterCell("DataChgAlert!B55", a.crm.monthsToCompare);
        addMasterCell("DataChgAlert!B56", a.crm.monthsToCompare);
      }
      addMasterCell("DataChgAlert!B82", a.crm.pipelineAddJobsToConf);
      if (a.crm.rules) {
        // Save dual-action CRM rules (legacy DataChgAlert range holds only rows 59..66 / 72..79; extra rules live in Supabase)
        const writeRules = (startRow, colOffset, ruleList) => {
          if (!Array.isArray(ruleList)) return;
          ruleList.slice(0, 8).forEach((rule, idx) => {
            const rNum = startRow + idx;
            const gasCol = colOffset === 0 ? "B" : "E";
            const pmaCol = colOffset === 0 ? "C" : "F";
            if (rule.gasAction) addMasterCell(`DataChgAlert!${gasCol}${rNum}`, rule.gasAction);
            if (rule.pmaAction) addMasterCell(`DataChgAlert!${pmaCol}${rNum}`, rule.pmaAction);
          });
        };
        writeRules(59, 0, a.crm.rules.dashPipe);
        writeRules(59, 3, a.crm.rules.dashConf);
        writeRules(72, 0, a.crm.rules.crmPipe);
        writeRules(72, 3, a.crm.rules.crmConf);
      }
    }
  }

  // 8. PULSE (KeyInfo!A142:B148 & tenant_key_info.portal_feature_flags)
  let updatedPulseFlags = null;
  if (settings.pulse) {
    const normToggle = (v) => (String(v ?? "").trim().toLowerCase() === "no" ? "No" : "Yes");
    updatedPulseFlags = {
      ...(settings.pulse.showStaffCostsRatio !== undefined ? { showStaffCostsRatio: normToggle(settings.pulse.showStaffCostsRatio) } : {}),
      ...(settings.pulse.showCashMenu !== undefined ? { showCashMenu: normToggle(settings.pulse.showCashMenu) } : {}),
      ...(settings.pulse.showBudget !== undefined ? { showBudget: normToggle(settings.pulse.showBudget) } : {}),
      ...(settings.pulse.showCashflowChart !== undefined ? { showCashflowChart: normToggle(settings.pulse.showCashflowChart) } : {}),
      ...(settings.pulse.showLast12MonthsChart !== undefined ? { showLast12MonthsChart: normToggle(settings.pulse.showLast12MonthsChart) } : {}),
      ...(settings.pulse.showTrendlines !== undefined ? { showTrendlines: normToggle(settings.pulse.showTrendlines) } : {}),
      ...(settings.pulse.showLeadSourceAnalysis !== undefined
        ? {
          showLeadSourceAnalysis:
            String(settings.pulse.showLeadSourceAnalysis ?? "").trim().toLowerCase() === "yes" ? "Yes" : "No",
        }
        : {}),
      ...(settings.pulse.showTaxes !== undefined
        ? {
          showTaxes:
            String(settings.pulse.showTaxes ?? "").trim().toLowerCase() === "yes" ? "Yes" : "No",
        }
        : {}),
      ...(settings.pulse.showExpansionBreakdowns !== undefined
        ? {
          showExpansionBreakdowns:
            String(settings.pulse.showExpansionBreakdowns ?? "").trim().toLowerCase() === "no" ? "No" : "Yes",
        }
        : {}),
    };
    const hasSheetPulseToggleUpdate =
      settings.pulse.showStaffCostsRatio !== undefined ||
      settings.pulse.showCashMenu !== undefined ||
      settings.pulse.showBudget !== undefined ||
      settings.pulse.showCashflowChart !== undefined ||
      settings.pulse.showLast12MonthsChart !== undefined ||
      settings.pulse.showTrendlines !== undefined;
    if (hasSheetPulseToggleUpdate) {
      masterUpdates.push({
        range: "KeyInfo!A142:B148",
        values: [
          ["Pulse portal settings", ""],
          ["Show staff costs to revenue / income ratio?", updatedPulseFlags.showStaffCostsRatio ?? normToggle(settings.pulse.showStaffCostsRatio)],
          ["Show cash menu?", updatedPulseFlags.showCashMenu ?? normToggle(settings.pulse.showCashMenu)],
          ["Show budget functionality?", updatedPulseFlags.showBudget ?? normToggle(settings.pulse.showBudget)],
          ["Show cashflow chart?", updatedPulseFlags.showCashflowChart ?? normToggle(settings.pulse.showCashflowChart)],
          ["Show last 12 months chart?", updatedPulseFlags.showLast12MonthsChart ?? normToggle(settings.pulse.showLast12MonthsChart)],
          ["Show trendlines?", updatedPulseFlags.showTrendlines ?? normToggle(settings.pulse.showTrendlines)],
        ],
      });
    }
  }

  // Execute Master batchUpdate
  if (masterUpdates.length > 0) {
    await withRetry(() => sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: masterSheetId,
      _deferMasterRecompute: Boolean(deferMasterRecompute),
      _deferBackgroundRecompute: true,
      _skipClientMirrorFlush: clientUpdates.length > 0,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: masterUpdates
      }
    }));
  }

  // Run independent post-Master persistence & Client updates in parallel
  const postMasterOps = [];

  const hasExpectedPaymentModeUpdate = settings.automation?.invoices?.expectedPaymentDateMode !== undefined;
  const hasApRunConfigUpdate = settings.automation?.expenses?.apPaymentRunConfig !== undefined;
  const hasStalePushUpdates =
    settings.automation?.postMonthEndAlertDays !== undefined ||
    settings.automation?.invoices?.stalePushDays !== undefined ||
    settings.automation?.invoices?.autoMatchDrafts !== undefined ||
    hasExpectedPaymentModeUpdate ||
    hasApRunConfigUpdate ||
    settings.automation?.expenses?.stalePushDays !== undefined ||
    settings.automation?.expenses?.defaultDirectCostVat !== undefined;
  const hasPulseFlagUpdates = Boolean(updatedPulseFlags && Object.keys(updatedPulseFlags).length > 0);
  const hasCommMapUpdate = Boolean(
    settings.crm?.commissionFieldMappings && typeof settings.crm.commissionFieldMappings === "object"
  );
  const hasCommDefsUpdate = Boolean(
    settings.crm?.commissionDefaults && typeof settings.crm.commissionDefaults === "object"
  );
  const hasCommissionMappingUpdate = hasCommMapUpdate || hasCommDefsUpdate;
  const hasTaxReserveUpdate = Array.isArray(settings.accounting?.taxReserveBankAccounts);

  if (hasPulseFlagUpdates || hasStalePushUpdates || hasCommissionMappingUpdate || hasTaxReserveUpdate) {
    postMasterOps.push((async () => {
      try {
        const sb = getSupabaseAdmin();
        if (sb && clientName) {
          const { data: existingTki, error: existingTkiErr } = await sb
            .from("tenant_key_info")
            .select("client_id, portal_feature_flags, automation_config, key_info_extra, tracked_bank_accounts, bank_account_details")
            .eq("client_name", clientName)
            .maybeSingle();
          if (existingTkiErr) {
            throw new Error(`Failed to load tenant_key_info settings for ${clientName}: ${existingTkiErr.message}`);
          }
          const tkiPatch = {};
          if (hasPulseFlagUpdates) {
            const existingFlags = existingTki?.portal_feature_flags && typeof existingTki.portal_feature_flags === "object"
              ? existingTki.portal_feature_flags
              : {};
            tkiPatch.portal_feature_flags = {
              ...existingFlags,
              ...updatedPulseFlags,
            };
          }
          if (hasStalePushUpdates) {
            const existingAuto = existingTki?.automation_config && typeof existingTki.automation_config === "object"
              ? existingTki.automation_config
              : {};
            const nextAuto = { ...existingAuto };
            if (settings.automation?.postMonthEndAlertDays !== undefined) {
              nextAuto.postMonthEndAlertDays = fmtPostMonthEndAlertDays_(settings.automation.postMonthEndAlertDays);
            }
            if (
              settings.automation?.invoices?.stalePushDays !== undefined ||
              settings.automation?.invoices?.autoMatchDrafts !== undefined ||
              hasExpectedPaymentModeUpdate
            ) {
              const nextExpMode = hasExpectedPaymentModeUpdate
                ? (String(settings.automation.invoices.expectedPaymentDateMode).trim().toLowerCase() === "terms" ? "terms" : "predicted")
                : undefined;
              nextAuto.invoices = {
                ...(existingAuto.invoices || {}),
                ...(settings.automation?.invoices?.stalePushDays !== undefined
                  ? { stalePushDays: fmtPushDaysSetting_(settings.automation.invoices.stalePushDays) }
                  : {}),
                ...(settings.automation?.invoices?.autoMatchDrafts !== undefined
                  ? { autoMatchDrafts: fmtAutoMatchDrafts_(settings.automation.invoices.autoMatchDrafts) }
                  : {}),
                ...(nextExpMode ? { expectedPaymentDateMode: nextExpMode } : {}),
              };
            }
            if (
              settings.automation?.expenses?.stalePushDays !== undefined ||
              settings.automation?.expenses?.defaultDirectCostVat !== undefined ||
              hasApRunConfigUpdate
            ) {
              nextAuto.expenses = {
                ...(existingAuto.expenses || {}),
                ...(settings.automation?.expenses?.stalePushDays !== undefined
                  ? { stalePushDays: fmtPushDaysSetting_(settings.automation.expenses.stalePushDays) }
                  : {}),
                ...(settings.automation?.expenses?.defaultDirectCostVat !== undefined
                  ? { defaultDirectCostVat: fmtDefaultDirectCostVat_(settings.automation.expenses.defaultDirectCostVat) }
                  : {}),
                ...(hasApRunConfigUpdate
                  ? { apPaymentRunConfig: normalizeApPaymentRunConfig(settings.automation.expenses.apPaymentRunConfig) }
                  : {}),
              };
            }
            tkiPatch.automation_config = nextAuto;
          }
          if (hasCommissionMappingUpdate || hasTaxReserveUpdate || hasExpectedPaymentModeUpdate || hasApRunConfigUpdate) {
            const existingExtra =
              existingTki?.key_info_extra && typeof existingTki.key_info_extra === "object"
                ? existingTki.key_info_extra
                : {};
            const nextExtra = { ...existingExtra };
            if (hasApRunConfigUpdate) {
              nextExtra.apPaymentRunConfig = normalizeApPaymentRunConfig(settings.automation.expenses.apPaymentRunConfig);
              if ((await checkApPhase1SchemaStatus({ supabase: sb })).tenantKeyInfoRunConfigReady) {
                tkiPatch.ap_payment_run_config = nextExtra.apPaymentRunConfig;
              }
            }
            if (hasExpectedPaymentModeUpdate) {
              const nextExpMode =
                String(settings.automation.invoices.expectedPaymentDateMode).trim().toLowerCase() === "terms"
                  ? "terms"
                  : "predicted";
              nextExtra.expectedPaymentDateMode = nextExpMode;
              nextExtra.useHistoricalCustomerDaysOnPlaceholders = nextExpMode === "predicted";
              const timingSchema = await checkInvoiceTimingSchemaStatus({ supabase: sb });
              if (timingSchema.tenantKeyInfoModeReady) {
                tkiPatch.expected_payment_date_mode = nextExpMode;
              }
            }
            if (hasCommissionMappingUpdate) {
              nextExtra.commissions = normalizeClientCommissionsConfig({
                ...(existingExtra.commissions && typeof existingExtra.commissions === "object"
                  ? existingExtra.commissions
                  : {}),
                ...(hasCommMapUpdate ? { crmFieldMappings: settings.crm.commissionFieldMappings } : {}),
                ...(hasCommDefsUpdate ? settings.crm.commissionDefaults : {}),
              });
            }
            if (hasTaxReserveUpdate) {
              const existingTax = normalizeTaxReserveDetailsList_(existingExtra.trackedTaxReserveAccounts);
              const nextTax = sanitizeTaxReserveAccounts_(
                settings.accounting.taxReserveBankAccounts,
                settings.accounting.taxReserveBankAccountDetails,
                settings.accounting.taxReserveBankAccountIds,
                existingTax
              );
              nextExtra.trackedTaxReserveAccounts = nextTax;
              const taxIdSet = new Set(nextTax.map((a) => String(a.id || "").trim().toLowerCase()).filter(Boolean));
              const taxNameSet = new Set(nextTax.map((a) => normalizeBankMatchKey_(a.name)).filter(Boolean));
              const currDetails = Array.isArray(existingTki?.bank_account_details) ? existingTki.bank_account_details : [];
              const filteredDetails = currDetails.filter((a) => {
                const aid = String(a?.id || "").trim().toLowerCase();
                const an = normalizeBankMatchKey_(a?.name);
                return !((aid && taxIdSet.has(aid)) || (an && taxNameSet.has(an)));
              });
              if (filteredDetails.length !== currDetails.length) {
                tkiPatch.bank_account_details = filteredDetails;
                tkiPatch.tracked_bank_accounts = filteredDetails.map((a) => a.name);
              }
            }
            tkiPatch.key_info_extra = nextExtra;
          }
          if (Object.keys(tkiPatch).length > 0) {
            const { error: tkiUpdErr } = await sb
              .from("tenant_key_info")
              .update(tkiPatch)
              .eq("client_name", clientName);
            if (tkiUpdErr) {
              throw new Error(`Failed to persist tenant_key_info settings for ${clientName}: ${tkiUpdErr.message}`);
            }
            invalidateTenantKeyInfoCache(clientName, existingTki?.client_id || null);
            if (hasTaxReserveUpdate) {
              invalidateClientRelationalReconCache(clientName);
            }
            if (hasCommissionMappingUpdate && existingTki?.client_id) {
              const { reconcileClientCrmCommissions } = await import("./commissionsService.js");
              await reconcileClientCrmCommissions({
                clientId: existingTki.client_id,
                clientName,
                supabase: sb,
              }).catch(() => null);
            }
            if (hasExpectedPaymentModeUpdate && existingTki?.client_id) {
              const prevExpMode = resolveExpectedPaymentDateMode(existingTki);
              const nextExpMode =
                String(settings.automation.invoices.expectedPaymentDateMode).trim().toLowerCase() === "terms"
                  ? "terms"
                  : "predicted";
              if (prevExpMode !== nextExpMode) {
                const { reconcileClientUnpaidInvoiceEffectiveDates } = await import("./invoicePaymentDateService.js");
                await reconcileClientUnpaidInvoiceEffectiveDates({
                  clientId: existingTki.client_id,
                  clientName,
                  supabase: sb,
                }).catch((err) => {
                  console.warn("⚠️ Failed reconciling unpaid invoice payment dates after mode change:", err?.message || err);
                });
              }
            }
            if (hasApRunConfigUpdate && existingTki?.client_id) {
              const prevApCfg = extractApPaymentRunConfig(existingTki);
              const nextApCfg = normalizeApPaymentRunConfig(settings.automation.expenses.apPaymentRunConfig);
              if (JSON.stringify(prevApCfg) !== JSON.stringify(nextApCfg)) {
                const { reconcileClientUnpaidExpensesEffectiveDates } = await import("./expensePaymentDateService.js");
                await reconcileClientUnpaidExpensesEffectiveDates({ clientId: existingTki.client_id, clientName, supabase: sb }).catch((err) => {
                  console.warn("⚠️ Failed reconciling unpaid expense payment dates after schedule change:", err?.message || err);
                });
              }
            }
          }
        }
      } catch (err) {
        console.warn("⚠️ Failed to persist tenant_key_info settings:", err.message);
        throw err;
      }
    })());
  }

  if (settings.automation?.frequencies) {
    postMasterOps.push(mirrorAutomationFrequenciesToSyncSchedules(clientName, settings.automation.frequencies));
  }

  if (settings.accounting?.toolInUse || settings.crm?.toolInUse || settings.crm?.crmDrives) {
    const sbForMirror = getSupabaseAdmin();
    if (sbForMirror) {
      postMasterOps.push((async () => {
        try {
          await mirrorIntegrationToolsToClientMetadataAndSetupState_({
            sb: sbForMirror,
            clientName,
            ...(settings.accounting?.toolInUse
              ? { accountingTool: String(sanitizeFormulaInput(String(settings.accounting.toolInUse))).trim() }
              : {}),
            ...(settings.crm?.toolInUse
              ? { crmTool: String(sanitizeFormulaInput(String(settings.crm.toolInUse))).trim() }
              : {}),
            ...(settings.crm?.crmDrives
              ? { crmDrives: String(sanitizeFormulaInput(String(settings.crm.crmDrives))).trim() }
              : {}),
          });
        } catch (mirrorErr) {
          console.warn("⚠️ Failed mirroring integration tools from legacy saveClientSettings:", mirrorErr.message);
        }
      })());
    }
  }

  if (clientUpdates.length > 0 && clientSheetId) {
    postMasterOps.push(
      withRetry(() => sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: clientSheetId,
        _deferBackgroundRecompute: true,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: clientUpdates
        }
      }))
    );
  }

  if (postMasterOps.length > 0) {
    await Promise.all(postMasterOps);
  }

  await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, clientName).catch(() => { });

  // Invalidate L1 & L2 caches in parallel so next GET loads fresh settings
  const savedAt = new Date().toISOString();
  await invalidateClientSettingsCaches_({
    clientName,
    masterSheetId,
    clientSheetId,
    settings,
    savedAt,
  });

  return { success: true, savedAt };
}

/**
 * Tests CRM field mappings and job definitions by saving them to Google Sheets,
 * waiting briefly for sheet recalculation, and returning freshly calculated preview rows.
 */
export async function testCrmMappingsAndGetPreview({
  clientName,
  masterSheetId,
  clientSheetId,
  settings
}) {
  await saveClientSettings({
    clientName,
    masterSheetId,
    clientSheetId,
    settings,
    deferMasterRecompute: false
  });

  const cleanMasterId = unwrapSheetId(masterSheetId);
  const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: cleanMasterId }).catch(() => null);
  if (isPureRelationalMasterCtx_(supaCtx)) {
    const { crmListGrid } = await loadRelationalCrmPreviewGrids_(supaCtx);
    return {
      success: true,
      previewMappedJobs: sliceNonEmptyCrmColumns_(crmListGrid, 3, 0, 12),
      previewConfirmedJobs: sliceNonEmptyCrmColumns_(crmListGrid, 3, 103, 115),
      previewPipelineJobs: sliceNonEmptyCrmColumns_(crmListGrid, 3, 124, 136),
    };
  }

  // Short pause only for live Google Sheets formula engine to recalculate array formulas in CRMList
  if (supaCtx?.masterMode !== "supabase") {
    await new Promise(resolve => setTimeout(resolve, 1400));
  }

  const sheets = await getSheetsClient();
  const previewResp = await withRetry(() => sheets.spreadsheets.values.batchGet({
    spreadsheetId: cleanMasterId,
    ranges: [
      "CRMList!A4:M",
      "CRMList!CZ4:DL",
      "CRMList!DU4:EG"
    ],
    valueRenderOption: "FORMATTED_VALUE"
  }));

  const pVals = previewResp.data.valueRanges || [];
  const previewMappedJobs = (pVals[0]?.values || []).filter(r => r && r.some(cell => String(cell).trim() !== ""));
  const previewConfirmedJobs = (pVals[1]?.values || []).filter(r => r && r.some(cell => String(cell).trim() !== ""));
  const previewPipelineJobs = (pVals[2]?.values || []).filter(r => r && r.some(cell => String(cell).trim() !== ""));

  return {
    success: true,
    previewMappedJobs,
    previewConfirmedJobs,
    previewPipelineJobs
  };
}

/**
 * Fetches distinct opportunity status values directly from CRMList!I4:I5004 in the Master Sheet (or relational CRMList).
 */
export async function fetchCrmStatusesFromSheet({ clientName = "", masterSheetId }) {
  if (!masterSheetId && !clientName) return [];
  const cleanMasterId = masterSheetId ? unwrapSheetId(masterSheetId) : "";
  const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: cleanMasterId }).catch(() => null);
  let rawVals = [];

  if (isPureRelationalMasterCtx_(supaCtx)) {
    const { crmListGrid } = await loadRelationalCrmPreviewGrids_(supaCtx);
    rawVals = crmListGrid.slice(3, 5004).map(r => String(r?.[8] || "").trim()).filter(Boolean);
  } else {
    const sheets = await getSheetsClient();
    const resp = await withRetry(() => sheets.spreadsheets.values.get({
      spreadsheetId: cleanMasterId,
      range: "CRMList!I4:I5004",
      valueRenderOption: "FORMATTED_VALUE"
    }));
    rawVals = (resp.data.values || []).map(r => String(r[0] || "").trim()).filter(Boolean);
  }

  const seen = new Set();
  const uniqueStatuses = [];
  rawVals.forEach(s => {
    const lower = s.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      uniqueStatuses.push(s);
    }
  });

  return uniqueStatuses;
}

function colToA1Letter(colIndex) {
  let temp, letter = '';
  while (colIndex >= 0) {
    temp = colIndex % 26;
    letter = String.fromCharCode(temp + 65) + letter;
    colIndex = Math.floor(colIndex / 26) - 1;
  }
  return letter;
}

/**
 * Fetches distinct raw CRM product line values from DataFromCRM / CRMList in the Master Sheet (or relational CRM tables).
 */
export async function fetchCrmProductLinesFromSheet({ clientName = "", masterSheetId }) {
  if (!masterSheetId && !clientName) return [];
  const cleanMasterId = masterSheetId ? unwrapSheetId(masterSheetId) : "";
  const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: cleanMasterId }).catch(() => null);
  let rawValues = [];
  let fallbackM = [];

  if (isPureRelationalMasterCtx_(supaCtx)) {
    const { dfcGrid, crmListGrid } = await loadRelationalCrmPreviewGrids_(supaCtx);
    const prodLineHeader = String(crmListGrid?.[1]?.[39] || "").trim(); // AN2 (col0=39)
    const allHeaders = (dfcGrid?.[0] || []).map(h => String(h || "").trim());
    fallbackM = crmListGrid.slice(3, 5004).map(r => String(r?.[39] || "").trim()).filter(Boolean);
    if (prodLineHeader) {
      const colIdx = allHeaders.indexOf(prodLineHeader);
      if (colIdx >= 0) {
        rawValues = dfcGrid.slice(1).map(r => String(r?.[colIdx] || "").trim()).filter(Boolean);
      }
    }
  } else {
    const sheets = await getSheetsClient();
    const resp = await withRetry(() => sheets.spreadsheets.values.batchGet({
      spreadsheetId: cleanMasterId,
      ranges: ["CRMList!AN2", "DataFromCRM!A1:ZZ1", "CRMList!AN4:AN5004"],
      valueRenderOption: "FORMATTED_VALUE"
    }));

    const prodLineHeader = String(resp.data.valueRanges?.[0]?.values?.[0]?.[0] || "").trim();
    const allHeaders = (resp.data.valueRanges?.[1]?.values?.[0] || []).map(h => String(h || "").trim());
    fallbackM = (resp.data.valueRanges?.[2]?.values || []).map(r => String(r[0] || "").trim()).filter(Boolean);

    if (prodLineHeader) {
      const colIdx = allHeaders.indexOf(prodLineHeader);
      if (colIdx >= 0) {
        const colLetter = colToA1Letter(colIdx);
        const colResp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: cleanMasterId,
          range: `DataFromCRM!${colLetter}2:${colLetter}`,
          valueRenderOption: "FORMATTED_VALUE"
        }));
        rawValues = (colResp.data.values || []).map(r => String(r[0] || "").trim()).filter(Boolean);
      }
    }
  }

  const seen = new Set();
  const uniqueItems = [];
  [...rawValues, ...fallbackM].forEach(item => {
    const lower = item.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      uniqueItems.push(item);
    }
  });

  return uniqueItems;
}

/**
 * Fetches distinct raw CRM lead sources from DataFromCRM / CRMList in the Master Sheet (or relational CRM tables).
 */
export async function fetchCrmLeadSourcesFromSheet({ clientName = "", masterSheetId }) {
  if (!masterSheetId && !clientName) return [];
  const cleanMasterId = masterSheetId ? unwrapSheetId(masterSheetId) : "";
  const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: cleanMasterId }).catch(() => null);
  let rawValues = [];
  let fallbackK = [];

  if (isPureRelationalMasterCtx_(supaCtx)) {
    const { dfcGrid, crmListGrid } = await loadRelationalCrmPreviewGrids_(supaCtx);
    const leadSourceHeader = String(crmListGrid?.[1]?.[37] || "").trim(); // AL2 (col0=37)
    const allHeaders = (dfcGrid?.[0] || []).map(h => String(h || "").trim());
    fallbackK = crmListGrid.slice(3, 5004).map(r => String(r?.[37] || "").trim()).filter(Boolean);
    if (leadSourceHeader) {
      const colIdx = allHeaders.indexOf(leadSourceHeader);
      if (colIdx >= 0) {
        rawValues = dfcGrid.slice(1).map(r => String(r?.[colIdx] || "").trim()).filter(Boolean);
      }
    }
  } else {
    const sheets = await getSheetsClient();
    const resp = await withRetry(() => sheets.spreadsheets.values.batchGet({
      spreadsheetId: cleanMasterId,
      ranges: ["CRMList!AL2", "DataFromCRM!A1:ZZ1", "CRMList!AL4:AL5004"],
      valueRenderOption: "FORMATTED_VALUE"
    }));

    const leadSourceHeader = String(resp.data.valueRanges?.[0]?.values?.[0]?.[0] || "").trim();
    const allHeaders = (resp.data.valueRanges?.[1]?.values?.[0] || []).map(h => String(h || "").trim());
    fallbackK = (resp.data.valueRanges?.[2]?.values || []).map(r => String(r[0] || "").trim()).filter(Boolean);

    if (leadSourceHeader) {
      const colIdx = allHeaders.indexOf(leadSourceHeader);
      if (colIdx >= 0) {
        const colLetter = colToA1Letter(colIdx);
        const colResp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: cleanMasterId,
          range: `DataFromCRM!${colLetter}2:${colLetter}`,
          valueRenderOption: "FORMATTED_VALUE"
        }));
        rawValues = (colResp.data.values || []).map(r => String(r[0] || "").trim()).filter(Boolean);
      }
    }
  }

  const seen = new Set();
  const uniqueItems = [];
  [...rawValues, ...fallbackK].forEach(item => {
    const lower = item.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      uniqueItems.push(item);
    }
  });

  return uniqueItems;
}

/**
 * Refreshes Chart of Accounts from accounting tool and returns updated CoA categories
 * directly from `tenant_key_info` for Supabase-native tenants (0 Sheets calls), falling back
 * to KeyInfo!AW2:AW on legacy Google Sheet tenants.
 */
export async function refreshChartOfAccountsService({ clientName, masterSheetId }) {
  if (!masterSheetId) throw new Error("Missing masterSheetId");

  const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId }).catch(() => null);
  let gasResult = null;
  let refreshError = null;
  const resolvedName = supaCtx?.clientName || clientName;

  if (!supaCtx || supaCtx.masterMode !== "supabase" || !supaCtx.clientId) {
    throw new Error(`Client "${clientName}" is not registered in Supabase.`);
  }

  try {
    const legacySheets = supaCtx.clientMode === "supabase" ? null : await getSheetsClient();
    gasResult = await refreshNativeChartOfAccounts(legacySheets, resolvedName);
  } catch (err) {
    refreshError = err;
    console.warn("Could not refresh chart of accounts:", err.message);
  }

  if (gasResult && gasResult.success === false) {
    throw new Error(gasResult.error || "Failed to refresh chart of accounts.");
  }

  const sb = getSupabaseAdmin();
  let chartOfAccounts = [];
  if (sb) {
    const tki = await loadTenantKeyInfo(supaCtx.clientId, { bypassCache: true, supabase: sb }).catch(() => null);
    chartOfAccounts = Array.isArray(tki?.chart_of_accounts) ? tki.chart_of_accounts.filter(Boolean) : [];
    if (chartOfAccounts.length === 0) {
      const syncCfg = await loadTenantConnectorConfig(supaCtx, { supabase: sb }).catch(() => null);
      if (Array.isArray(syncCfg?.accounting_coa_categories) && syncCfg.accounting_coa_categories.length > 0) {
        chartOfAccounts = syncCfg.accounting_coa_categories.map((c) => String(c || "").trim()).filter(Boolean);
      }
    }
  }

  if (refreshError && chartOfAccounts.length === 0) {
    throw refreshError;
  }

  clearClientSettingsMemoryCache_(clientName, { includeCrmPreview: false });
  if (redisClient?.isOpen && clientName) {
    try {
      await redisClient.del(getSettingsRedisKey(clientName));
    } catch { }
  }

  return {
    success: true,
    message: /** @type {any} */ (gasResult)?.message || "Successfully fetched chart of accounts.",
    chartOfAccounts
  };
}

/**
 * Triggers P&L pull and returns updated P&L categories & unmapped remaining categories
 * directly from `tenant_key_info` for Supabase-native tenants (0 Sheets calls).
 */
export async function pullFreshPlCategoriesService({ clientName, masterSheetId }) {
  if (!masterSheetId) throw new Error("Missing masterSheetId");

  const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId }).catch(() => null);
  let gasResult = null;
  const resolvedName = supaCtx?.clientName || clientName;

  if (!supaCtx || supaCtx.masterMode !== "supabase" || !supaCtx.clientId) {
    throw new Error(`Client "${clientName}" is not registered in Supabase.`);
  }

  try {
    gasResult = await pullLivePLToSupabaseNative(null, resolvedName);
  } catch (err) {
    console.warn("Could not pull fresh P&L categories:", err.message);
  }

  const sb = getSupabaseAdmin();
  const tki = sb
    ? await loadTenantKeyInfo(supaCtx.clientId, { bypassCache: true, supabase: sb }).catch(() => null)
    : null;
  const plCategories = Array.isArray(tki?.pl_categories) ? tki.pl_categories.filter(Boolean) : [];
  const sheetRemainingCategories = computeRemainingPlCategories(
    plCategories,
    tki?.accounting_category_mappings || {}
  );

  clearClientSettingsMemoryCache_(clientName, { includeCrmPreview: false });
  if (redisClient?.isOpen && clientName) {
    try {
      await redisClient.del(getSettingsRedisKey(clientName));
    } catch { }
  }

  return {
    success: true,
    message: gasResult?.message || "Successfully pulled fresh P&L data.",
    plCategories,
    sheetRemainingCategories
  };
}

/**
 * Pulls fresh CRM data into DataFromCRM and refreshes CRMList previews + available headers.
 */
export async function pullCrmDataService({ clientName, masterSheetId, userEmail = "Admin" }) {
  if (!masterSheetId) throw new Error("Missing masterSheetId");

  const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId }).catch(() => null);
  if (!supaCtx || supaCtx.masterMode !== "supabase" || !supaCtx.clientId) {
    throw new Error(`Client "${clientName}" is not registered in Supabase.`);
  }
  const sb = getSupabaseAdmin();
  const tki = sb
    ? await loadTenantKeyInfo(supaCtx.clientId, { bypassCache: true, supabase: sb }).catch(() => null)
    : null;
  const crmTool = String(tki?.crm_tool || "").trim();

  if (!crmTool || crmTool.toLowerCase() === "none") {
    throw new Error("No CRM tool is configured for this client. Connect a CRM integration first.");
  }

  const pullResult = await runNativeMasterAmdAction({
    sheets: null,
    clientName: supaCtx.clientName || clientName,
    amdAction: "pull_crm",
    userEmail: userEmail || "Admin",
  });
  invalidateClientRelationalMasterCache(supaCtx.clientName || clientName);
  const { dfcGrid, crmListGrid } = await loadRelationalCrmPreviewGrids_(supaCtx);
  const { rawCrmHeaders, availableCrmHeaders } = extractCrmHeaderLists_(dfcGrid[0]);
  const rawCrmRows = dfcGrid.slice(1);
  const previewMappedJobs = sliceNonEmptyCrmColumns_(crmListGrid, 3, 0, 12);
  const previewConfirmedJobs = sliceNonEmptyCrmColumns_(crmListGrid, 3, 103, 115);
  const previewPipelineJobs = sliceNonEmptyCrmColumns_(crmListGrid, 3, 124, 136);

  clearClientSettingsMemoryCache_(clientName, { includeCrmPreview: true });
  if (redisClient?.isOpen && clientName) {
    try {
      await redisClient.del([getSettingsRedisKey(clientName), getCrmPreviewRedisKey(clientName)]);
    } catch (e) { }
  }

  const dealsPulled = rawCrmRows.filter(r => r && r.some(cell => String(cell).trim() !== "")).length;

  return {
    success: true,
    crmTool,
    dealsPulled,
    message: pullResult?.uiAlerts?.length
      ? pullResult.uiAlerts.join(" | ")
      : `Pulled ${dealsPulled} ${dealsPulled === 1 ? "row" : "rows"} from ${crmTool}.`,
    rawCrmHeaders,
    availableCrmHeaders,
    rawCrmRows,
    previewMappedJobs,
    previewConfirmedJobs,
    previewPipelineJobs
  };
}

const PORTAL_PAGE_VISIBILITY_MAP = Object.freeze({
  taxes: Object.freeze({ flagKey: "showTaxes", sheetCell: null, label: "Taxes" }),
  budget: Object.freeze({ flagKey: "showBudget", sheetCell: "KeyInfo!B145", label: "Budget" }),
  cash: Object.freeze({ flagKey: "showCashMenu", sheetCell: "KeyInfo!B144", label: "Cash" }),
});

/**
 * Updates Pulse portal visibility for a single gated page (`taxes`, `budget`,
 * or `cash`) from PMA header quick-enable pills or settings actions.
 */
export async function setPortalPageVisibility({
  clientId = "",
  clientName = "",
  masterSheetId = "",
  clientSheetId = "",
  pageKey = "",
  visible = true,
  userEmail = "",
} = {}) {
  const cleanPageKey = String(pageKey || "").trim().toLowerCase();
  const spec = Object.prototype.hasOwnProperty.call(PORTAL_PAGE_VISIBILITY_MAP, cleanPageKey)
    ? PORTAL_PAGE_VISIBILITY_MAP[cleanPageKey]
    : null;
  if (!spec) {
    const err = new Error("Unsupported page visibility key.");
    err.statusCode = 400;
    throw err;
  }

  const cleanClientId = String(clientId || "").trim();
  const cleanClientName = String(clientName || "").trim();
  const cleanMasterId = unwrapSheetId(masterSheetId || "");
  const cleanClientSheetId = unwrapSheetId(clientSheetId || "");
  const flagValue = visible ? "Yes" : "No";

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanClientSheetId || cleanMasterId,
    clientName: cleanClientName,
  }).catch(() => null);
  const targetClientId = cleanClientId || sbCtx?.clientId || "";
  if (!targetClientId) {
    const err = new Error("Client record could not be resolved.");
    err.statusCode = 404;
    throw err;
  }

  const existingTki = await loadTenantKeyInfo(targetClientId, { bypassCache: true }).catch(() => null);
  const nextPortalFlags = {
    ...(existingTki?.portal_feature_flags && typeof existingTki.portal_feature_flags === "object"
      ? existingTki.portal_feature_flags
      : {}),
    [spec.flagKey]: flagValue,
  };
  const upsertRes = await upsertTenantKeyInfo(
    {
      clientId: targetClientId,
      clientName: existingTki?.client_name || sbCtx?.clientName || cleanClientName,
    },
    {
      portal_feature_flags: nextPortalFlags,
    }
  );
  if (!upsertRes?.ok) {
    throw new Error(`Failed to update portal visibility (${upsertRes?.reason || "unknown"}).`);
  }
  invalidateTenantKeyInfoCache(targetClientId);
  invalidateTenantKeyInfoCache(existingTki?.client_name || cleanClientName);

  // Best-effort Master Sheet bridge sync for sheet-backed flags (`Budget`, `Cash`)
  const realMasterSheetId = cleanMasterId && !cleanMasterId.startsWith("sb-client-") ? cleanMasterId : "";
  if (spec.sheetCell && realMasterSheetId) {
    try {
      const sheets = await getSheetsClient();
      await withRetry(() =>
        sheets.spreadsheets.values.update({
          spreadsheetId: realMasterSheetId,
          range: spec.sheetCell,
          valueInputOption: "USER_ENTERED",
          requestBody: { values: [[flagValue]] },
        })
      );
    } catch (sheetErr) {
      console.warn(`[setPortalPageVisibility] Sheet sync skipped for ${spec.label}:`, sheetErr?.message || sheetErr);
    }
  }

  const resolvedName = existingTki?.client_name || sbCtx?.clientName || cleanClientName;
  const resolvedClientSheet = cleanClientSheetId || sbCtx?.clientSheetId || `sb-client-${targetClientId}`;
  clearClientSettingsMemoryCache_(resolvedName);
  clearPortalFeatureFlagsMemoryCache(resolvedClientSheet);
  if (cleanClientSheetId && cleanClientSheetId !== resolvedClientSheet) {
    clearPortalFeatureFlagsMemoryCache(cleanClientSheetId);
  }
  await invalidatePmaClientCache(resolvedClientSheet, null, ["vat", "budget", "cash", "views", "dashboard"]).catch(() => {});
  if (redisClient?.isOpen) {
    try {
      await ensureRedisConnected(300).catch(() => {});
      const keys = [
        getSettingsRedisKey(resolvedName),
        `portal_payload_${resolvedClientSheet}`,
      ].filter(Boolean);
      if (keys.length > 0) await redisClient.del(keys);
    } catch { }
  }

  const { logPmaActivity } = await import("./pmaLogger.js");
  await logPmaActivity({
    action: "portal_page_visibility_updated",
    clientName: resolvedName,
    userEmail: String(userEmail || "").trim(),
    details: `${spec.label} set to ${visible ? "visible" : "not visible"} in Pulse portal`,
  }).catch(() => {});

  return {
    success: true,
    pageKey: cleanPageKey,
    visible: Boolean(visible),
    flagValue,
  };
}


