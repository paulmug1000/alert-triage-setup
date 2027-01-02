/**
 * ============================================================================
 * FLEET-WIDE CLIENT SETTINGS CATALOG & NORMALIZERS
 * ============================================================================
 * Pure isomorphic catalog shared between:
 *   - Admin UI (`components/FleetClientSettingsMatrixView.jsx`)
 *   - Review modal (`components/globalSettings/FleetSettingsReviewModal.jsx`)
 *   - Server service (`services/fleetClientSettingsService.js`)
 *   - API route (`pages/api/pma/fleet-client-settings.js`)
 *
 * Strictly zero Node-only or `services/*` imports.
 * ============================================================================
 */

import { parseAccountingFloat, sanitizeFormulaInput } from "./helpers.js";
import { FLEET_CORE_SETTING_DEFS } from "./fleetClientSettingsCoreDefs.js";
import { FLEET_AUTOMATION_PORTAL_SETTING_DEFS } from "./fleetClientSettingsAutomationPortalDefs.js";

/** @typedef {import("./fleetClientSettingsCoreDefs.js").FleetSettingOption} FleetSettingOption */
/** @typedef {import("./fleetClientSettingsCoreDefs.js").FleetSettingDef} FleetSettingDef */

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const FLEET_TEMPLATE_STANDARD_ID = "__template_standard__";
export const FLEET_TEMPLATE_SELF_SERVE_ID = "__template_self_serve__";

export const FLEET_TEMPLATE_PER_CLIENT_ONLY_IDS = Object.freeze(
  new Set([
    "main.employmentAllowanceOpeningBalance",
    "accounting.toolInUse",
    "crm.toolInUse",
    "crm.crmDrives",
    "jobs.projectStartDate",
    "jobs.projectEndDate",
    "jobs.retainerDates",
    "jobs.retainerDur",
    "jobs.moveCrmDatesIfPast",
  ])
);

export const FLEET_SETTING_SECTIONS = Object.freeze([
  Object.freeze({ id: "main", label: "Main" }),
  Object.freeze({ id: "customisation", label: "Customisation" }),
  Object.freeze({ id: "accounting", label: "Accounting" }),
  Object.freeze({ id: "crm", label: "CRM" }),
  Object.freeze({ id: "jobs", label: "Jobs" }),
  Object.freeze({ id: "automation", label: "Automations" }),
  Object.freeze({ id: "nbToFind", label: "NB to find" }),
  Object.freeze({ id: "pulse", label: "Pulse portal" }),
]);

/** @type {readonly FleetSettingDef[]} */
export const FLEET_SETTINGS_CATALOG = Object.freeze([
  ...FLEET_CORE_SETTING_DEFS,
  ...FLEET_AUTOMATION_PORTAL_SETTING_DEFS,
]);

/** @type {Record<string, FleetSettingDef>} */
export const FLEET_SETTINGS_BY_ID = Object.freeze(
  Object.fromEntries(FLEET_SETTINGS_CATALOG.map((item) => [item.id, item]))
);

/** @type {Record<string, FleetSettingDef>} */
export const FLEET_EDITABLE_SETTINGS_BY_ID = Object.freeze(
  Object.fromEntries(
    FLEET_SETTINGS_CATALOG.filter((item) => item.kind !== "readonly_link").map((item) => [
      item.id,
      item,
    ])
  )
);

/**
 * @param {any} obj
 * @param {string} pathStr
 * @returns {any}
 */
function readNestedPath_(obj, pathStr) {
  if (!obj || typeof obj !== "object" || !pathStr) return undefined;
  let cur = obj;
  for (const part of String(pathStr).split(".")) {
    if (!cur || typeof cur !== "object" || PROTOTYPE_KEYS.has(part)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/**
 * Formats a Job costing % value into canonical display form (`0%..1000%`, 6 decimals)
 * matching `formatJobCostingPctDisplay`. Numbers are treated as decimal ratios (0..10),
 * `%`-suffixed strings are converted from ratio to percentage points, and unsuffixed
 * numeric strings (e.g. `"0.5"`, `"1"`) are treated as percentage points (`0.5%`, `1%`).
 * @param {any} raw
 * @param {string} [fallback="0%"]
 * @returns {string}
 */
export function formatFleetJobCostingPercentCanonical(raw, fallback = "0%") {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return fallback;
    const ratio = raw > 10 ? raw / 100 : raw;
    const clampedRatio = Math.max(0, Math.min(10, Math.round(ratio * 1e8) / 1e8));
    return `${Math.round(clampedRatio * 1e8) / 1e6}%`;
  }
  const str = String(sanitizeFormulaInput(String(raw))).trim();
  if (!str) return fallback;
  const hasPct = str.endsWith("%");
  const parsed = parseAccountingFloat(str, { stripPercent: hasPct, strict: true });
  if (parsed === null || !Number.isFinite(parsed) || parsed < 0) return fallback;
  const pctVal = hasPct ? parsed * 100 : parsed;
  const clamped = Math.max(0, Math.min(1000, pctVal));
  return `${Math.round(clamped * 1e6) / 1e6}%`;
}

/**
 * Formats a numeric/decimal ratio or percentage string into canonical display form (e.g. "20%").
 * @param {any} raw
 * @param {string} [fallback="0%"]
 * @returns {string}
 */
export function formatFleetPercentCanonical(raw, fallback = "0%") {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return fallback;
    const ratio = raw > 1 ? raw / 100 : raw;
    const clamped = Math.max(0, Math.min(1, ratio));
    return `${Math.round(clamped * 10000) / 100}%`;
  }
  const str = String(sanitizeFormulaInput(String(raw))).trim();
  if (!str) return fallback;
  const parsed = parseAccountingFloat(str, { stripPercent: true, strict: true });
  if (parsed === null || !Number.isFinite(parsed)) return fallback;
  const ratio = !str.endsWith("%") && parsed > 1 ? parsed / 100 : parsed;
  const clamped = Math.max(0, Math.min(1, ratio));
  return `${Math.round(clamped * 10000) / 100}%`;
}

/**
 * @param {any} raw
 * @param {boolean} allowEmpty
 * @param {string} fallback
 * @param {{ min?: number, max?: number, integer?: boolean }} opts
 * @returns {string}
 */
function formatFleetNumberCanonical_(raw, allowEmpty, fallback, opts = {}) {
  const min = opts.min ?? 0;
  const max = opts.max ?? 1e9;
  const isInt = Boolean(opts.integer);
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return allowEmpty ? "" : fallback;
  }
  const num =
    typeof raw === "number"
      ? raw
      : parseAccountingFloat(String(sanitizeFormulaInput(String(raw))).trim(), {
          stripPercent: false,
          strict: true,
        });
  if (num === null || !Number.isFinite(num)) return allowEmpty ? "" : fallback;
  const clamped = Math.max(min, Math.min(max, num));
  const rounded = isInt ? Math.trunc(clamped) : Math.round(clamped * 100) / 100;
  return String(rounded);
}

/**
 * Normalizes any field value into its canonical string representation for exact UI comparison & persistence.
 * @param {FleetSettingDef | null | undefined} field
 * @param {any} rawValue
 * @param {any} [fallbackValue]
 * @param {{ allowLegacyRead?: boolean }} [opts]
 * @returns {string}
 */
export function normalizeFleetSettingValue(
  field,
  rawValue,
  fallbackValue = undefined,
  { allowLegacyRead = false } = {}
) {
  if (!field) return "";
  const fb = fallbackValue !== undefined ? String(fallbackValue) : String(field.defaultValue ?? "");
  if (field.kind === "readonly_link") {
    return rawValue === undefined || rawValue === null ? "" : String(rawValue);
  }
  if (field.kind === "percent") {
    return field.id === "jobs.jobCostingPct"
      ? formatFleetJobCostingPercentCanonical(rawValue, fb || "0%")
      : formatFleetPercentCanonical(rawValue, fb || "0%");
  }
  if (field.kind === "number") {
    return formatFleetNumberCanonical_(rawValue, false, fb || "0", field);
  }
  if (field.kind === "nullable_number") {
    return formatFleetNumberCanonical_(rawValue, true, fb, field);
  }
  // select
  if (typeof rawValue === "boolean") {
    return rawValue ? "Yes" : "No";
  }
  const cleaned =
    rawValue === undefined || rawValue === null
      ? ""
      : String(sanitizeFormulaInput(String(rawValue))).trim();
  const opts = Array.isArray(field.options) ? field.options : [];
  const optionValues = opts.map((o) => (typeof o === "object" && o !== null ? String(o.value) : String(o)));
  if (field.id === "accounting.rechargedExpensesDeliveryPct") {
    if (cleaned === "0" || cleaned === "0%" || cleaned === "0.0%") return "0%";
    if (cleaned === "1" || cleaned === "100" || cleaned === "100%") return "100%";
  }
  if (optionValues.includes(cleaned)) return cleaned;
  const lower = cleaned.toLowerCase();
  const matched = optionValues.find((v) => v.toLowerCase() === lower);
  if (matched !== undefined) return matched;
  if (field.id === "main.hoursPerWorkday") {
    const n = parseFloat(cleaned);
    if (Number.isFinite(n)) {
      const asStr = String(n);
      if (optionValues.includes(asStr)) return asStr;
    }
  }
  if (cleaned === "" && optionValues.includes("")) return "";
  if (
    allowLegacyRead &&
    (field.id === "automation.frequencies.invoices" ||
      field.id === "automation.frequencies.crm" ||
      field.id === "automation.frequencies.expenses")
  ) {
    if (cleaned !== "") return cleaned;
  }
  return optionValues.includes(fb) ? fb : (optionValues[0] ?? cleaned);
}

/**
 * Returns true if the given setting definition is editable on the new-client
 * template columns (`Standard new client` / `Self-serve new client`).
 * @param {FleetSettingDef | null | undefined} field
 * @returns {boolean}
 */
export function isFleetTemplateEditableField(field) {
  return Boolean(
    field &&
      !field.retired &&
      field.kind !== "readonly_link" &&
      field.newClientDefaultPath
  );
}

/**
 * Normalizes a setting value for a specific matrix column (template vs client).
 * Templates cap `main.fyCount` at 10 to match `newClientDefaultsConfig.js`,
 * while active clients allow up to 12 financial years.
 * @param {FleetSettingDef | null | undefined} field
 * @param {any} rawValue
 * @param {any} [fallbackValue]
 * @param {{ isTemplate?: boolean, allowLegacyRead?: boolean }} [opts]
 * @returns {string}
 */
export function normalizeFleetSettingValueForColumn(
  field,
  rawValue,
  fallbackValue = undefined,
  { isTemplate = false, allowLegacyRead = false } = {}
) {
  if (!field) return "";
  const passOpts = { allowLegacyRead: Boolean(allowLegacyRead && !isTemplate) };
  if (field.id === "main.fyCount") {
    return normalizeFleetSettingValue(
      { ...field, max: isTemplate ? 10 : 12 },
      rawValue,
      fallbackValue,
      passOpts
    );
  }
  return normalizeFleetSettingValue(field, rawValue, fallbackValue, passOpts);
}

/**
 * Builds the two matrix column entries representing the global new-client
 * default templates (`Standard new client` and `Self-serve new client`).
 * Template IDs are intentionally colon-free so `cellTextDrafts` keys
 * (`${columnId}:${settingId}`) split cleanly with `indexOf(":")`.
 * @param {any} newClientDefaults
 * @param {any} [defaultKpiColourRules]
 */
export function buildFleetTemplateMatrixEntries(
  newClientDefaults,
  defaultKpiColourRules = null
) {
  const specs = [
    {
      clientId: FLEET_TEMPLATE_STANDARD_ID,
      templateKey: "standard",
      clientName: "Standard new client",
      isSelfServe: false,
      profile: newClientDefaults?.standard || null,
    },
    {
      clientId: FLEET_TEMPLATE_SELF_SERVE_ID,
      templateKey: "selfServe",
      clientName: "Self-serve new client",
      isSelfServe: true,
      profile: newClientDefaults?.selfServe || null,
    },
  ];

  return specs.map((spec) => {
    /** @type {Record<string, string>} */
    const values = {};
    /** @type {Record<string, string>} */
    const summaries = {};
    for (const field of FLEET_SETTINGS_CATALOG) {
      if (field.newClientDefaultPath) {
        const raw = readNestedPath_(spec.profile, field.newClientDefaultPath);
        values[field.id] = normalizeFleetSettingValueForColumn(
          field,
          raw,
          field.defaultValue,
          { isTemplate: true }
        );
      } else if (field.kpiDefaultPath) {
        const kpiRaw = readNestedPath_(defaultKpiColourRules, field.kpiDefaultPath);
        values[field.id] = normalizeFleetSettingValue(
          field,
          kpiRaw,
          field.defaultValue
        );
      } else if (field.id === "customisation.kpiModeSummary") {
        values[field.id] = "Global default";
        summaries[field.id] = "Global default";
      } else if (
        field.kind === "readonly_link" ||
        FLEET_TEMPLATE_PER_CLIENT_ONLY_IDS.has(field.id)
      ) {
        values[field.id] = "";
        if (field.kind === "readonly_link") summaries[field.id] = "";
      } else {
        values[field.id] = normalizeFleetSettingValue(field, field.defaultValue);
      }
    }
    return {
      clientId: spec.clientId,
      templateKey: spec.templateKey,
      clientName: spec.clientName,
      isTemplate: true,
      isSelfServe: spec.isSelfServe,
      isSetupMode: false,
      isSandboxTest: false,
      values,
      summaries,
    };
  });
}

/**
 * Resolves the canonical display value for a setting's New client default / Global KPI default.
 * @param {FleetSettingDef | null | undefined} field
 * @param {{ isSelfServe?: boolean, newClientDefaults?: any, defaultKpiColourRules?: any }} [ctx]
 * @returns {string | null}
 */
export function resolveFleetDefaultDisplayValue(
  field,
  { isSelfServe = false, newClientDefaults = null, defaultKpiColourRules = null } = {}
) {
  if (!field || field.kind === "readonly_link") return null;
  if (field.kpiDefaultPath && defaultKpiColourRules) {
    const kpiRaw = readNestedPath_(defaultKpiColourRules, field.kpiDefaultPath);
    if (kpiRaw !== undefined && kpiRaw !== null) {
      return normalizeFleetSettingValue(field, kpiRaw);
    }
  }
  if (field.newClientDefaultPath && newClientDefaults) {
    const profile = isSelfServe ? newClientDefaults.selfServe : newClientDefaults.standard;
    const raw = readNestedPath_(profile, field.newClientDefaultPath);
    if (raw !== undefined && raw !== null) {
      return normalizeFleetSettingValue(field, raw);
    }
  }
  if (field.defaultValue !== undefined) {
    return normalizeFleetSettingValue(field, field.defaultValue);
  }
  return null;
}

/**
 * Formats an option value to its human label for display in diffs & modals.
 * @param {FleetSettingDef | null | undefined} field
 * @param {any} value
 * @returns {string}
 */
export function formatFleetSettingDisplayLabel(field, value) {
  if (value === undefined || value === null) return "—";
  const str = String(value);
  if (!field || field.kind !== "select" || !Array.isArray(field.options)) {
    return str === "" ? "Not set" : str;
  }
  for (const opt of field.options) {
    if (typeof opt === "object" && opt !== null && String(opt.value) === str) {
      return String(opt.label);
    }
  }
  return str === "" ? "Not set" : str;
}
