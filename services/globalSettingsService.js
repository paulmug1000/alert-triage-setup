/**
 * ============================================================================
 * PULSE GLOBAL SETTINGS SERVICE
 * ============================================================================
 * Server-only service managing global Pulse defaults stored in `public.system_config`
 * (`key = "pulse_global_settings"`), replacing the legacy `AMD parent` spreadsheet's
 * IMPORTRANGE blocks:
 *   1. Payroll / UK tax tables (`Info!A59:S87` -> `KeyInfo!A77:S105`)
 *   2. Standard lead sources (`Info!A12:A42` -> `KeyInfo!G32:G60`)
 *   3. Default KPI colouring rules (`Info!A110:B131` -> `KeyInfo!A120:B140`)
 *
 * Security invariants (`AGENTS.md` Rule 15):
 *   - Strictly server-only (`typeof window !== "undefined"` throws).
 *   - Guards all dynamic year keys against prototype pollution (`PROTOTYPE_KEYS`).
 *   - Sanitizes all text strings against spreadsheet formula injection (`sanitizeFormulaInput`).
 *   - Never stores or exposes legacy `AMD parent` OAuth credentials (`Info!H4:M50` / `App details`).
 * ============================================================================
 */

import { waitUntil } from "@vercel/functions";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import {
  DEFAULT_KPI_COLOUR_RULES,
  PROTOTYPE_KEYS,
  invalidateTenantKeyInfoCache,
  loadTenantKeyInfo,
  parsePercentOrDecimal,
  upsertTenantKeyInfo,
} from "./tenantKeyInfoService.js";
import { getDefaultStatutoryRatesForTaxYear } from "../utils/payrollCalcCore.js";
import { recalculateClientPureRelational } from "./calcEngine/pureRelationalCalcEngine.js";
import { invalidateClientRelationalFinancialsCache } from "./relationalFinancialsService.js";
import { invalidateClientRelationalMasterCache } from "./relationalMasterService.js";
import { invalidateMasterEngineCache } from "./masterEngineService.js";
import {
  DEFAULT_NEW_CLIENT_DEFAULTS,
  normalizeNewClientDefaults,
} from "../utils/newClientDefaultsConfig.js";
import { invalidateClientSettingsCaches_ } from "./clientSettingsService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/globalSettingsService.js must never run in browser code.");
}

export const GLOBAL_SETTINGS_CONFIG_KEY = "pulse_global_settings";
export const PARENT_SHEET_URL =
  "https://docs.google.com/spreadsheets/d/15gyvDRK8G4VrMlPNwTr6gATgrlzvYNzhXzQzIvwrZx8/edit?gid=0#gid=0";

const L1_GLOBAL_SETTINGS_TTL_MS = 60_000;
let _globalSettingsCache = { value: null, expiresAt: 0 };

export function invalidateGlobalSettingsCache() {
  _globalSettingsCache = { value: null, expiresAt: 0 };
}

export const DEFAULT_STANDARD_LEAD_SOURCES = Object.freeze([
  "STN - Stretch (non-proactive)",
  "STP - Stretch (proactive)",
  "REC - Referral (client)",
  "REO - Referral (other)",
  "NET - Networking (IRL)",
  "PAR - Partnership",
  "EXI - Existing network/contacts",
  "CTC - Contact growth & nurture",
  "OTE - Outbound (email)",
  "OTS - Outbound (social)",
  "SPK - Speaking",
  "EVO - Event (own)",
  "EVV - Event (virtual)",
  "EVI - Event (IRL)",
  "SOO - Social posts (organic)",
  "SOP - Social posts (paid)",
  "SOA - Social automation",
  "COB - Content (blog)",
  "COW - Content (webinar)",
  "COP - Content (podcast)",
  "COE - Content (ebook/white paper)",
  "COV - Content (video)",
  "NEW - Newsletter",
  "ADS - Advertising",
  "SEO - SEO",
  "PRE - Public relations",
  "WEB - Direct to website",
  "WOM - Word of mouth / reputation",
  "LLM - GEO / AI",
]);

const DEFAULT_POPULATED_UK_TAX_YEAR = Object.freeze({
  eeNicPrimaryThreshold: 1048,
  eeNicUel: 4189,
  eeNicRateMain: 0.08,
  eeNicMaxMain: 251.28,
  eeNicRateAboveUel: 0.02,
  erNicSecondaryThreshold: 417,
  erNicRateAboveSt: 0.15,
  studentLoanThreshold: 2728,
  studentLoanRate: 0.09,
  pensionMinThreshold: 520,
  pensionMaxThreshold: 4189,
  pensionEeRate: 0.05,
  pensionErRate: 0.03,
  payePersonalAllowance: 12570 / 12,
  payeBasicLimit: 50270 / 12,
  payeBasicRate: 0.2,
  payeBasicTaxMax: (50270 / 12 - 12570 / 12) * 0.2,
  payeHigherLimit: 125140 / 12,
  payeHigherRate: 0.4,
  payeHigherTaxMax: (125140 / 12 - 50270 / 12) * 0.4,
  payeAdditionalRate: 0.45,
  payeTaperStart: 100000 / 12,
  payeTaperEnd: 125140 / 12,
  payeTaperMaxReduction: (125140 / 12 - 100000 / 12) * 0.5,
  payeTaperRate: 0.5,
});

const EMPTY_TAX_YEAR = Object.freeze({
  eeNicPrimaryThreshold: 0,
  eeNicUel: 0,
  eeNicRateMain: 0,
  eeNicMaxMain: 0,
  eeNicRateAboveUel: 0,
  erNicSecondaryThreshold: 0,
  erNicRateAboveSt: 0,
  studentLoanThreshold: 0,
  studentLoanRate: 0,
  pensionMinThreshold: 0,
  pensionMaxThreshold: 0,
  pensionEeRate: 0,
  pensionErRate: 0,
  payePersonalAllowance: 0,
  payeBasicLimit: 0,
  payeBasicRate: 0,
  payeBasicTaxMax: 0,
  payeHigherLimit: 0,
  payeHigherRate: 0,
  payeHigherTaxMax: 0,
  payeAdditionalRate: 0,
  payeTaperStart: 0,
  payeTaperEnd: 0,
  payeTaperMaxReduction: 0,
  payeTaperRate: 0,
  statutoryFamilyWeeklyRate: 0,
  statutoryLelWeekly: 0,
  statutoryRecoveryRateStandard: 0,
  statutoryRecoveryRateSer: 0,
  sspWeeklyRate: 0,
  sspEarningsCapPct: 0,
  sspWaitingDays: 0,
});

export const DEFAULT_PAYROLL_TAX_TABLES = Object.freeze({
  "26": { ...DEFAULT_POPULATED_UK_TAX_YEAR, ...getDefaultStatutoryRatesForTaxYear("26") },
  "27": { ...DEFAULT_POPULATED_UK_TAX_YEAR, ...getDefaultStatutoryRatesForTaxYear("27") },
  "28": { ...DEFAULT_POPULATED_UK_TAX_YEAR, ...getDefaultStatutoryRatesForTaxYear("28") },
  "29": { ...EMPTY_TAX_YEAR },
  "30": { ...EMPTY_TAX_YEAR },
  "31": { ...EMPTY_TAX_YEAR },
});

const BASE_TAX_FIELDS = [
  "eeNicPrimaryThreshold",
  "eeNicUel",
  "eeNicRateMain",
  "eeNicRateAboveUel",
  "erNicSecondaryThreshold",
  "erNicRateAboveSt",
  "studentLoanThreshold",
  "studentLoanRate",
  "pensionMinThreshold",
  "pensionMaxThreshold",
  "pensionEeRate",
  "pensionErRate",
  "payePersonalAllowance",
  "payeBasicLimit",
  "payeBasicRate",
  "payeHigherLimit",
  "payeHigherRate",
  "payeAdditionalRate",
  "payeTaperStart",
  "payeTaperEnd",
  "payeTaperRate",
  "statutoryFamilyWeeklyRate",
  "statutoryLelWeekly",
  "statutoryRecoveryRateStandard",
  "statutoryRecoveryRateSer",
  "sspWeeklyRate",
  "sspEarningsCapPct",
  "sspWaitingDays",
];

function parseNonNegNumber_(val, fallback = 0) {
  if (typeof val === "number") {
    return Number.isFinite(val) && val >= 0 ? val : fallback;
  }
  const s = String(val ?? "").trim();
  if (!s) return fallback;
  // Support exact "annual/12" rational entry without eval
  const divMatch = s.match(/^\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*([0-9]+(?:\.[0-9]+)?)\s*$/);
  if (divMatch) {
    const num = Number(divMatch[1]);
    const den = Number(divMatch[2]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num >= 0) {
      return num / den;
    }
    return fallback;
  }
  const cleaned = s.replace(/[£$€,\s]/g, "");
  if (cleaned.endsWith("%")) {
    const n = Number(cleaned.slice(0, -1));
    return Number.isFinite(n) && n >= 0 ? n / 100 : fallback;
  }
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Recomputes the 4 formula-derived fields (`eeNicMaxMain`, `payeBasicTaxMax`,
 * `payeHigherTaxMax`, `payeTaperMaxReduction`) verbatim from `AMD parent` `Info!A59:S87`.
 */
export function recomputeDerivedPayrollTaxYear(rawYear = {}, taxYearCode = "") {
  const src = rawYear && typeof rawYear === "object" ? rawYear : {};
  const clean = {};
  let hasNonZeroBase = false;
  for (const field of BASE_TAX_FIELDS) {
    const n = parseNonNegNumber_(src[field], 0);
    clean[field] = field === "sspWaitingDays" ? Math.max(0, Math.min(14, Math.trunc(n))) : n;
    if (n !== 0) hasNonZeroBase = true;
  }

  if (!hasNonZeroBase) {
    return { ...EMPTY_TAX_YEAR };
  }

  if (
    taxYearCode &&
    clean.statutoryFamilyWeeklyRate === 0 &&
    clean.sspWeeklyRate === 0 &&
    clean.statutoryRecoveryRateStandard === 0
  ) {
    const statDefaults = getDefaultStatutoryRatesForTaxYear(taxYearCode);
    clean.statutoryFamilyWeeklyRate = statDefaults.statutoryFamilyWeeklyRate;
    clean.statutoryLelWeekly = statDefaults.statutoryLelWeekly;
    clean.statutoryRecoveryRateStandard = statDefaults.statutoryRecoveryRateStandard;
    clean.statutoryRecoveryRateSer = statDefaults.statutoryRecoveryRateSer;
    clean.sspWeeklyRate = statDefaults.sspWeeklyRate;
    clean.sspEarningsCapPct = statDefaults.sspEarningsCapPct;
    clean.sspWaitingDays = statDefaults.sspWaitingDays;
  }

  return {
    ...clean,
    eeNicMaxMain: Math.max(0, (clean.eeNicUel - clean.eeNicPrimaryThreshold) * clean.eeNicRateMain),
    payeBasicTaxMax: Math.max(0, (clean.payeBasicLimit - clean.payePersonalAllowance) * clean.payeBasicRate),
    payeHigherTaxMax: Math.max(0, (clean.payeHigherLimit - clean.payeBasicLimit) * clean.payeHigherRate),
    payeTaperMaxReduction: Math.max(0, (clean.payeTaperEnd - clean.payeTaperStart) * clean.payeTaperRate),
  };
}

export function normalizePayrollTaxTables(rawTables, fallbackTables = DEFAULT_PAYROLL_TAX_TABLES) {
  const src = rawTables && typeof rawTables === "object" && !Array.isArray(rawTables)
    ? rawTables
    : fallbackTables;
  const out = {};
  const yearKeys = Object.keys(src || {})
    .filter((k) => !PROTOTYPE_KEYS.has(k) && /^\d{2}$/.test(String(k).trim()))
    .sort()
    .slice(0, 20);
  if (yearKeys.length === 0) {
    for (const [yk, yv] of Object.entries(DEFAULT_PAYROLL_TAX_TABLES)) {
      out[yk] = recomputeDerivedPayrollTaxYear(yv, yk);
    }
    return out;
  }
  for (const yk of yearKeys) {
    out[yk] = recomputeDerivedPayrollTaxYear(src[yk], yk);
  }
  return out;
}

export function normalizeStandardLeadSources(rawList, fallbackList = DEFAULT_STANDARD_LEAD_SOURCES) {
  const src = Array.isArray(rawList) ? rawList : fallbackList;
  const seen = new Set();
  const out = [];
  for (const item of src) {
    const cleaned = String(sanitizeFormulaInput(String(item ?? ""))).trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 500) break;
  }
  return out;
}

export function normalizeGlobalKpiColourRules(raw, fallback = DEFAULT_KPI_COLOUR_RULES) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const fb = fallback && typeof fallback === "object" ? fallback : DEFAULT_KPI_COLOUR_RULES;
  const normVal = (v, dflt) => {
    if (v === undefined || v === null || String(v).trim() === "") return dflt;
    return parsePercentOrDecimal(String(v).trim(), dflt);
  };
  return {
    grossProfit: {
      greenAbove: normVal(src.grossProfit?.greenAbove, fb.grossProfit.greenAbove),
      orangeAbove: normVal(src.grossProfit?.orangeAbove, fb.grossProfit.orangeAbove),
    },
    overheads: {
      redAbove: normVal(src.overheads?.redAbove, fb.overheads.redAbove),
      greenAbove: normVal(src.overheads?.greenAbove, fb.overheads.greenAbove),
    },
    operatingProfit: {
      greenAbove: normVal(src.operatingProfit?.greenAbove, fb.operatingProfit.greenAbove),
      orangeAbove: normVal(src.operatingProfit?.orangeAbove, fb.operatingProfit.orangeAbove),
    },
    staffCostsRatio: {
      redAbove: normVal(src.staffCostsRatio?.redAbove, fb.staffCostsRatio.redAbove),
      orangeAbove: normVal(src.staffCostsRatio?.orangeAbove, fb.staffCostsRatio.orangeAbove),
      greenAbove: normVal(src.staffCostsRatio?.greenAbove, fb.staffCostsRatio.greenAbove),
    },
  };
}

export function kpiColourRulesEqual(a, b, tolerance = 1e-6) {
  const na = normalizeGlobalKpiColourRules(a);
  const nb = normalizeGlobalKpiColourRules(b);
  const eq = (x, y) => Math.abs((Number(x) || 0) - (Number(y) || 0)) <= tolerance;
  return (
    eq(na.grossProfit.greenAbove, nb.grossProfit.greenAbove) &&
    eq(na.grossProfit.orangeAbove, nb.grossProfit.orangeAbove) &&
    eq(na.overheads.redAbove, nb.overheads.redAbove) &&
    eq(na.overheads.greenAbove, nb.overheads.greenAbove) &&
    eq(na.operatingProfit.greenAbove, nb.operatingProfit.greenAbove) &&
    eq(na.operatingProfit.orangeAbove, nb.operatingProfit.orangeAbove) &&
    eq(na.staffCostsRatio.redAbove, nb.staffCostsRatio.redAbove) &&
    eq(na.staffCostsRatio.orangeAbove, nb.staffCostsRatio.orangeAbove) &&
    eq(na.staffCostsRatio.greenAbove, nb.staffCostsRatio.greenAbove)
  );
}

function hasPopulatedTaxTables_(tbls) {
  if (!tbls || typeof tbls !== "object") return false;
  return Object.values(tbls).some(
    (yr) =>
      yr &&
      typeof yr === "object" &&
      Object.values(yr).some((v) => typeof v === "number" && Number.isFinite(v) && v !== 0)
  );
}

/**
 * Returns canonical global default KPI colouring rules (`system_config` or `DEFAULT_KPI_COLOUR_RULES`).
 */
export async function getGlobalDefaultKpiColourRules(supabase = null) {
  const now = Date.now();
  if (!supabase && _globalSettingsCache.value && now < _globalSettingsCache.expiresAt) {
    return normalizeGlobalKpiColourRules(_globalSettingsCache.value.defaultKpiColourRules);
  }
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return normalizeGlobalKpiColourRules(DEFAULT_KPI_COLOUR_RULES);

  const { data, error } = await sb
    .from("system_config")
    .select("key, value")
    .eq("key", GLOBAL_SETTINGS_CONFIG_KEY)
    .maybeSingle();

  if (error) {
    console.warn("⚠️ getGlobalDefaultKpiColourRules lookup warning:", error.message);
    return normalizeGlobalKpiColourRules(DEFAULT_KPI_COLOUR_RULES);
  }

  const val = data?.value && typeof data.value === "object" ? data.value : null;
  if (val && !supabase) {
    _globalSettingsCache = { value: val, expiresAt: now + L1_GLOBAL_SETTINGS_TTL_MS };
  }
  return normalizeGlobalKpiColourRules(val?.defaultKpiColourRules || DEFAULT_KPI_COLOUR_RULES);
}

export async function getGlobalNewClientDefaults(supabase = null) {
  const now = Date.now();
  if (!supabase && _globalSettingsCache.value && now < _globalSettingsCache.expiresAt) {
    return normalizeNewClientDefaults(_globalSettingsCache.value.newClientDefaults);
  }
  const sb = supabase || getSupabaseAdmin();
  if (!sb) return normalizeNewClientDefaults(DEFAULT_NEW_CLIENT_DEFAULTS);

  const { data, error } = await sb
    .from("system_config")
    .select("key, value")
    .eq("key", GLOBAL_SETTINGS_CONFIG_KEY)
    .maybeSingle();

  if (error) {
    console.warn("⚠️ getGlobalNewClientDefaults lookup warning:", error.message);
    return normalizeNewClientDefaults(DEFAULT_NEW_CLIENT_DEFAULTS);
  }

  const val = data?.value && typeof data.value === "object" ? data.value : null;
  if (val && !supabase) {
    _globalSettingsCache = { value: val, expiresAt: now + L1_GLOBAL_SETTINGS_TTL_MS };
  }
  return normalizeNewClientDefaults(val?.newClientDefaults || DEFAULT_NEW_CLIENT_DEFAULTS);
}

/**
 * Loads Global Settings (Payroll / UK tax tables, Standard lead sources, Default KPI colouring rules,
 * New client defaults) plus live fleet comparison counts. Strictly read-only.
 */
export async function getGlobalSettings({ supabase = null } = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) {
    throw new Error("Supabase admin client is not configured.");
  }

  const [cfgRes, clientsRes, tkiRes] = await Promise.all([
    sb
      .from("system_config")
      .select("key, value, updated_by, updated_at")
      .eq("key", GLOBAL_SETTINGS_CONFIG_KEY)
      .maybeSingle(),
    sb
      .from("clients")
      .select("id, client_name, status, master_sheet_id, client_sheet_id, metadata"),
    sb
      .from("tenant_key_info")
      .select("client_id, client_name, payroll_tax_tables, standard_lead_sources, kpi_colour_rules, key_info_extra"),
  ]);

  if (cfgRes.error) {
    throw new Error(`Failed loading global settings: ${cfgRes.error.message}`);
  }
  if (clientsRes.error) {
    throw new Error(`Failed loading clients for global settings: ${clientsRes.error.message}`);
  }
  if (tkiRes.error) {
    throw new Error(`Failed loading tenant_key_info for global settings: ${tkiRes.error.message}`);
  }

  const activeClients = (clientsRes.data || []).filter((c) => c && String(c.status || "").toLowerCase() !== "archived");
  const activeClientIds = new Set(activeClients.map((c) => c.id));
  const activeTkis = (tkiRes.data || []).filter((r) => r && (!r.client_id || activeClientIds.has(r.client_id)));

  const stored = cfgRes.data?.value && typeof cfgRes.data.value === "object" ? cfgRes.data.value : null;
  let seededFromTenants = false;
  let rawTaxTables = stored?.payrollTaxTables || null;
  let rawLeadSources = stored?.standardLeadSources || null;
  let rawKpiRules = stored?.defaultKpiColourRules || null;

  if (!stored) {
    seededFromTenants = true;
    const bestTaxRow = activeTkis.find((r) => hasPopulatedTaxTables_(r.payroll_tax_tables));
    if (bestTaxRow) {
      rawTaxTables = bestTaxRow.payroll_tax_tables;
    }
    const bestLeadRow = activeTkis.find(
      (r) => Array.isArray(r.standard_lead_sources) && r.standard_lead_sources.length > 0
    );
    if (bestLeadRow) {
      rawLeadSources = bestLeadRow.standard_lead_sources;
    }
    rawKpiRules = DEFAULT_KPI_COLOUR_RULES;
  }

  const normalizedSettings = {
    payrollTaxTables: normalizePayrollTaxTables(rawTaxTables, DEFAULT_PAYROLL_TAX_TABLES),
    standardLeadSources: normalizeStandardLeadSources(rawLeadSources, DEFAULT_STANDARD_LEAD_SOURCES),
    defaultKpiColourRules: normalizeGlobalKpiColourRules(rawKpiRules, DEFAULT_KPI_COLOUR_RULES),
    newClientDefaults: normalizeNewClientDefaults(stored?.newClientDefaults),
  };

  if (stored && !supabase) {
    _globalSettingsCache = { value: normalizedSettings, expiresAt: Date.now() + L1_GLOBAL_SETTINGS_TTL_MS };
  }

  let kpiMatchingDefaultCount = 0;
  let kpiCustomOverrideCount = 0;
  const tkiByClientId = new Map(activeTkis.map((r) => [r.client_id, r]));
  for (const c of activeClients) {
    const tki = tkiByClientId.get(c.id);
    if (!tki) continue;
    const matches =
      Boolean(tki.key_info_extra?.kpiParentFormula) ||
      kpiColourRulesEqual(tki.kpi_colour_rules, normalizedSettings.defaultKpiColourRules);
    if (matches) kpiMatchingDefaultCount++;
    else kpiCustomOverrideCount++;
  }

  return {
    settings: normalizedSettings,
    meta: {
      updatedAt: cfgRes.data?.updated_at || null,
      updatedBy: cfgRes.data?.updated_by || null,
      seededFromTenants,
      parentSheetUrl: PARENT_SHEET_URL,
    },
    fleetStats: {
      totalActiveClients: activeClients.length,
      kpiMatchingDefaultCount,
      kpiCustomOverrideCount,
    },
  };
}

/**
 * Saves Global Settings to `public.system_config` and optionally propagates updated
 * payroll tax tables, standard lead sources, and default KPI colouring rules across
 * non-archived clients (`tenant_key_info`, `pulse_master_sync_configs`, `pulse_financial_configs`,
 * caches, pure-relational recalc, and live Sheet Bridge outbound sync).
 */
export async function saveGlobalSettings({
  payrollTaxTables = undefined,
  standardLeadSources = undefined,
  defaultKpiColourRules = undefined,
  newClientDefaults = undefined,
  propagateToClients = true,
  applyKpiToMatchingDefaults = true,
  overwriteCustomKpiOverrides = false,
  deferFleetRecalc = false,
  updatedBy = "Admin",
  supabase = null,
} = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) {
    throw new Error("Supabase admin client is not configured.");
  }

  const { data: existingCfg, error: loadErr } = await sb
    .from("system_config")
    .select("key, value")
    .eq("key", GLOBAL_SETTINGS_CONFIG_KEY)
    .maybeSingle();
  if (loadErr) {
    throw new Error(`Failed reading existing global settings: ${loadErr.message}`);
  }

  const prevVal = existingCfg?.value && typeof existingCfg.value === "object" ? existingCfg.value : {};
  const prevDefaultKpi = normalizeGlobalKpiColourRules(
    prevVal.defaultKpiColourRules || DEFAULT_KPI_COLOUR_RULES
  );

  const nextSettings = {
    payrollTaxTables:
      payrollTaxTables !== undefined
        ? normalizePayrollTaxTables(payrollTaxTables, DEFAULT_PAYROLL_TAX_TABLES)
        : normalizePayrollTaxTables(prevVal.payrollTaxTables, DEFAULT_PAYROLL_TAX_TABLES),
    standardLeadSources:
      standardLeadSources !== undefined
        ? normalizeStandardLeadSources(standardLeadSources, DEFAULT_STANDARD_LEAD_SOURCES)
        : normalizeStandardLeadSources(prevVal.standardLeadSources, DEFAULT_STANDARD_LEAD_SOURCES),
    defaultKpiColourRules:
      defaultKpiColourRules !== undefined
        ? normalizeGlobalKpiColourRules(defaultKpiColourRules, prevDefaultKpi)
        : prevDefaultKpi,
    newClientDefaults:
      newClientDefaults !== undefined
        ? normalizeNewClientDefaults(newClientDefaults)
        : normalizeNewClientDefaults(prevVal.newClientDefaults),
  };

  if (nextSettings.standardLeadSources.length === 0) {
    throw new Error("Standard lead sources cannot be empty.");
  }

  const nowIso = new Date().toISOString();
  const { error: upsertErr } = await sb.from("system_config").upsert(
    {
      key: GLOBAL_SETTINGS_CONFIG_KEY,
      value: nextSettings,
      description: "Global Pulse defaults (UK payroll tax tables, standard lead sources, default KPI colouring rules, new client defaults)",
      updated_by: String(updatedBy || "Admin").trim(),
      updated_at: nowIso,
    },
    { onConflict: "key" }
  );
  if (upsertErr) {
    throw new Error(`Failed saving global settings: ${upsertErr.message}`);
  }

  invalidateGlobalSettingsCache();

  const propagation = {
    totalClients: 0,
    updatedClients: 0,
    kpiUpdatedClients: 0,
    recalculatedClients: 0,
    failedClients: [],
  };

  const taxChanged = payrollTaxTables !== undefined;
  const leadSourcesChanged = standardLeadSources !== undefined;
  const kpiChanged = defaultKpiColourRules !== undefined;

  // Critical safeguard: `newClientDefaults` ONLY applies to newly created clients and never propagates.
  if (!propagateToClients || (!taxChanged && !leadSourcesChanged && !kpiChanged)) {
    return { success: true, settings: nextSettings, updatedAt: nowIso, propagation };
  }

  const { data: clientRows, error: clientsErr } = await sb
    .from("clients")
    .select(
      "id, client_name, status, master_sheet_id, client_sheet_id, recon_sheet_id, metadata"
    );
  if (clientsErr) {
    throw new Error(`Failed loading clients for propagation: ${clientsErr.message}`);
  }

  const targetClients = (clientRows || []).filter(
    (c) => c && String(c.status || "").toLowerCase() !== "archived"
  );
  propagation.totalClients = targetClients.length;

  const recalcQueue = [];

  for (const client of targetClients) {
    try {
      const tki = await loadTenantKeyInfo(client.id, { bypassCache: true, supabase: sb });

      if (!tki) continue;

      const existingExtra = tki.key_info_extra && typeof tki.key_info_extra === "object" ? tki.key_info_extra : {};
      const prevStdLen = Array.isArray(tki.standard_lead_sources) ? tki.standard_lead_sources.length : 0;
      const prevStdSet = new Set(
        (Array.isArray(prevVal.standardLeadSources) ? prevVal.standardLeadSources : [])
          .map((v) => String(v || "").trim().toLowerCase())
          .filter(Boolean)
      );
      const nextStdLeads = leadSourcesChanged
        ? [...nextSettings.standardLeadSources]
        : Array.isArray(tki.standard_lead_sources) && tki.standard_lead_sources.length > 0
          ? tki.standard_lead_sources
          : [...nextSettings.standardLeadSources];
      const nextStdSet = new Set(
        nextStdLeads.map((v) => String(v || "").trim().toLowerCase()).filter(Boolean)
      );
      const seenClientLeads = new Set();
      const rawClientLeadSources = Array.isArray(existingExtra.clientLeadSources)
        ? existingExtra.clientLeadSources
        : Array.isArray(tki.lead_sources)
          ? tki.lead_sources.slice(prevStdLen)
          : [];
      const clientLeadSources = rawClientLeadSources.filter((v) => {
        const clean = String(v || "").trim();
        const key = clean.toLowerCase();
        if (!key || nextStdSet.has(key) || (prevStdLen === 0 && prevStdSet.has(key)) || seenClientLeads.has(key)) {
          return false;
        }
        seenClientLeads.add(key);
        return true;
      });
      const nextCombinedLeads = [...nextStdLeads, ...clientLeadSources];

      const matchesPrevDefaultKpi =
        Boolean(existingExtra.kpiParentFormula) ||
        kpiColourRulesEqual(tki.kpi_colour_rules, prevDefaultKpi);
      const shouldUpdateKpi =
        kpiChanged &&
        (Boolean(overwriteCustomKpiOverrides) ||
          (Boolean(applyKpiToMatchingDefaults) && matchesPrevDefaultKpi));

      const nextTki = {
        ...tki,
        ...(taxChanged ? { payroll_tax_tables: nextSettings.payrollTaxTables } : {}),
        ...(leadSourcesChanged
          ? {
              standard_lead_sources: nextStdLeads,
              lead_sources: nextCombinedLeads,
            }
          : {}),
        ...(shouldUpdateKpi
          ? {
              kpi_colour_rules: nextSettings.defaultKpiColourRules,
            }
          : {}),
        key_info_extra: {
          ...existingExtra,
          ...(shouldUpdateKpi ? { kpiParentFormula: true } : {}),
        },
        updated_at: nowIso,
      };

      await upsertTenantKeyInfo(
        { clientId: client.id, clientName: client.client_name, normalizedKey: tki.normalized_key },
        nextTki,
        { supabase: sb }
      );

      invalidateTenantKeyInfoCache(client.client_name, client.id);
      invalidateClientRelationalFinancialsCache(client.client_name);
      invalidateClientRelationalMasterCache(client.client_name);
      invalidateMasterEngineCache(client.client_name, "master");
      invalidateMasterEngineCache(client.client_name, "client");
      await invalidateClientSettingsCaches_({
        clientName: client.client_name,
        clientId: client.id,
        masterSheetId: client.master_sheet_id || "",
        clientSheetId: client.client_sheet_id || "",
        settings: { customisation: shouldUpdateKpi ? { kpiColouring: nextSettings.defaultKpiColourRules } : undefined },
        savedAt: nowIso,
      });

      if (shouldUpdateKpi || kpiChanged) {
        if (shouldUpdateKpi) propagation.kpiUpdatedClients++;
      }

      if (taxChanged) {
        recalcQueue.push(client);
      } else if (String(client.metadata?.sheet_bridge_mode || "").trim().toLowerCase() === "live") {
        const bridgePromise = import("./clientSheetBridgeService.js")
          .then(({ scheduleOutboundSheetBridgeSync }) =>
            scheduleOutboundSheetBridgeSync(client.client_name, ["KeyInfo"])
          )
          .catch(() => {});
        try {
          waitUntil(bridgePromise);
        } catch {}
      }

      propagation.updatedClients++;
    } catch (clientErr) {
      console.warn(`⚠️ Global settings propagation failed for ${client.client_name}:`, clientErr.message);
      propagation.failedClients.push({
        clientName: client.client_name,
        error: clientErr.message,
      });
    }
  }

  const runFleetRecalcPass_ = async () => {
    // Run pure_relational recalculations in small batches of 3 to avoid saturating DB/event loop
    for (let i = 0; i < recalcQueue.length; i += 3) {
      const batch = recalcQueue.slice(i, i + 3);
      await Promise.all(
        batch.map(async (client) => {
          try {
            // multi-tenant-recalc-loop-ok: global setting propagation across distinct clients
            await recalculateClientPureRelational({
              clientId: client.id,
              clientName: client.client_name,
              persist: true,
            });
            propagation.recalculatedClients++;
            await import("./nativeMasterComparisonService.js")
              .then(async ({ invalidateClientNativeMasterCompCache, computeAndPersistNativeMasterComparisons }) => {
                invalidateClientNativeMasterCompCache(client.client_name);
                await computeAndPersistNativeMasterComparisons(
                  {
                    clientId: client.id,
                    clientName: client.client_name,
                    reconSheetId: client.recon_sheet_id || "",
                    masterComputeMode: "native",
                    comparisonExecMode: "relational",
                  },
                  { domains: ["dir"], source: "db" }
                ).catch(() => {});
              })
              .catch(() => {});
            if (String(client.metadata?.sheet_bridge_mode || "").trim().toLowerCase() === "live") {
              const bridgePromise = import("./clientSheetBridgeService.js")
                .then(({ scheduleOutboundSheetBridgeSync }) =>
                  scheduleOutboundSheetBridgeSync(client.client_name, [
                    "KeyInfo",
                    "Salaries",
                    "Outgoings",
                    "Performance",
                    "Dashboard",
                    "Cash",
                    "VAT",
                  ])
                )
                .catch(() => {});
              try {
                waitUntil(bridgePromise);
              } catch {}
            }
          } catch (recalcErr) {
            console.warn(`⚠️ Pure-relational recalc failed for ${client.client_name}:`, recalcErr.message);
            propagation.failedClients.push({
              clientName: client.client_name,
              error: `Recalc warning: ${recalcErr.message}`,
            });
          }
        })
      );
    }
  };

  if (recalcQueue.length > 0) {
    if (deferFleetRecalc && typeof waitUntil === "function") {
      propagation.queuedRecalculations = recalcQueue.length;
      try {
        waitUntil(
          runFleetRecalcPass_().catch((err) => {
            console.warn("[globalSettingsService] Background fleet recalc warning:", err?.message || err);
          })
        );
      } catch {
        await runFleetRecalcPass_();
      }
    } else {
      await runFleetRecalcPass_();
    }
  }

  return {
    success: true,
    settings: nextSettings,
    updatedAt: nowIso,
    propagation,
  };
}
