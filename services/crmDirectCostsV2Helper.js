/**
 * ============================================================================
 * WAVE 10 UNIFIED DUAL DIRECT COSTS — CRM FIELD MAPPINGS & EXTRACTION
 * (`services/crmDirectCostsV2Helper.js`)
 * ============================================================================
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 23).
 * Centralizes `CRM_PULSE_FIELDS` (13 legacy fields) and `CRM_PULSE_FIELDS_V2`
 * (14 Wave 10 fields: `directContractorCosts` + `directPassthroughCosts`) so
 * `clientSettingsService.js` shrinks below the 4,999-line ceiling and both
 * 13-item and 14-item payloads round-trip losslessly.
 * ============================================================================
 */

import { parseMoney } from "../utils/formatMoney.js";
import { isWave10DirectCostsV2Active, resolveDirectCostsSettings } from "./calcEngine/wave10DirectCostsVersion.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/crmDirectCostsV2Helper.js must never run in browser code."
  );
}

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Legacy 13-field CRM mapping specification (`CRMList!A2:M2` / `AB2:AN2`).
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
      "ActualOrAddRetEndOr4MonthsProj",
    ],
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
      "FromCRMConvertOrAllRetainer",
    ],
  },
  { key: "leadSource", label: "Lead source", colLetter: "K", crmColLetter: "AL", defaultFormat: "Mapped", formatOptions: ["Mapped", "Actual"] },
  { key: "dateAddedToPipeline", label: "Date added to pipeline", colLetter: "L", crmColLetter: "AM", defaultFormat: "", formatOptions: [] },
  { key: "productLine", label: "Product line", colLetter: "M", crmColLetter: "AN", defaultFormat: "Mapped", formatOptions: ["Mapped", "Actual"] },
];

/**
 * Wave 10 14-field CRM mapping specification replacing single `directCosts`
 * with `directContractorCosts` + `directPassthroughCosts`.
 */
export const CRM_PULSE_FIELDS_V2 = [
  ...CRM_PULSE_FIELDS.slice(0, 4),
  { key: "directContractorCosts", label: "Direct contractor costs", colLetter: "E", crmColLetter: "AF", defaultFormat: "", formatOptions: [] },
  { key: "directPassthroughCosts", label: "Direct pass-through costs", colLetter: "E", crmColLetter: "AF", defaultFormat: "", formatOptions: [] },
  ...CRM_PULSE_FIELDS.slice(5),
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
 * Builds `settings.crm.fieldMappings` for API responses.
 * Returns 14 fields on Wave 10 tenants (when `isWave10DirectCostsV2Active(tki)`),
 * or the legacy 13 fields on unmigrated `v9.1` tenants.
 */
export function buildCrmFieldMappingsForSettingsResponse({
  typedCrmFields = {},
  crmRow2 = null,
  isJobCosting = false,
  tenantKeyInfo = null,
  formatCellFn = (_r, _c, v) => v,
} = {}) {
  /** @type {Record<string, any>} */
  const safeTyped = typedCrmFields && typeof typedCrmFields === "object" ? typedCrmFields : {};
  if (isWave10DirectCostsV2Active(tenantKeyInfo)) {
    const dcCfg = resolveDirectCostsSettings(tenantKeyInfo);
    const legacyDc = safeTyped.directCosts || null;
    return CRM_PULSE_FIELDS_V2.map((f) => {
      let typed = safeTyped[f.key];
      if (!typed && legacyDc?.crmField) {
        if (f.key === "directContractorCosts" && dcCfg.useDirectContractorCosts && !dcCfg.useDirectPassthroughCosts) {
          typed = legacyDc;
        } else if (f.key === "directPassthroughCosts" && dcCfg.useDirectPassthroughCosts && !dcCfg.useDirectContractorCosts) {
          typed = legacyDc;
        }
      }
      const legIdx = CRM_PULSE_FIELDS.findIndex((lf) => lf.key === f.key);
      const crmField =
        typed?.crmField !== undefined
          ? String(typed.crmField || "").trim()
          : legIdx >= 0 && crmRow2
            ? String(formatCellFn(1, 27 + legIdx, crmRow2[27 + legIdx]) || "").trim()
            : "";
      const rawFmt =
        typed?.formatRule !== undefined
          ? String(typed.formatRule || "").trim()
          : legIdx >= 0 && crmRow2
            ? String(formatCellFn(1, legIdx, crmRow2[idxSafe_(legIdx)]) || "").trim()
            : "";
      return {
        key: f.key,
        label: f.label,
        crmField,
        formatRule: rawFmt !== "" ? rawFmt : f.defaultFormat,
      };
    });
  }

  return CRM_PULSE_FIELDS.map((f, idx) => {
    const typed = safeTyped[f.key];
    const crmField =
      typed?.crmField !== undefined
        ? String(typed.crmField || "").trim()
        : crmRow2
          ? String(formatCellFn(1, 27 + idx, crmRow2[27 + idx]) || "").trim()
          : "";
    const rawFmt =
      typed?.formatRule !== undefined
        ? String(typed.formatRule || "").trim()
        : crmRow2
          ? String(formatCellFn(1, idx, crmRow2[idx]) || "").trim()
          : "";
    return {
      key: f.key,
      label: resolveCrmPulseFieldLabel_(f, isJobCosting),
      crmField,
      formatRule: rawFmt !== "" ? rawFmt : f.defaultFormat,
    };
  });
}

function idxSafe_(n) {
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/**
 * Normalizes incoming `crm.fieldMappings` (accepting BOTH 13-item legacy and
 * 14-item Wave 10 payloads), keeping `CRMList` row 2 (`cols 0..12` & `27..39`)
 * strictly 13-column safe.
 * @param {any[]} rawFieldMappings
 * @param {readonly string[]} [keyOrder]
 * @param {any[][] | null} [headerRows]
 * @param {(v: any) => string} [sTrimFn]
 */
export function normalizeCrmFieldMappingsPayload(rawFieldMappings, keyOrder = [], headerRows = null, sTrimFn = (v) => String(v ?? "").trim()) {
  if (!Array.isArray(rawFieldMappings) || (rawFieldMappings.length !== 13 && rawFieldMappings.length !== 14)) {
    return null;
  }
  const nextMap = {};
  const isV2 = rawFieldMappings.length === 14 || rawFieldMappings.some((f) => f?.key === "directContractorCosts" || f?.key === "directPassthroughCosts");

  rawFieldMappings.forEach((f, idx) => {
    const key = f?.key ? String(f.key).trim() : (isV2 ? CRM_PULSE_FIELDS_V2[idx]?.key : keyOrder[idx]) || `field_${idx}`;
    const crmField = sTrimFn(f?.crmField);
    const formatRule = sTrimFn(f?.formatRule);
    nextMap[key] = { crmField, formatRule };

    if (headerRows && Array.isArray(headerRows[1])) {
      const legacyIdx = CRM_PULSE_FIELDS.findIndex((lf) => lf.key === key);
      if (legacyIdx >= 0) {
        headerRows[1][legacyIdx] = formatRule;
        headerRows[1][27 + legacyIdx] = crmField;
      }
    }
  });

  if (isV2) {
    const cMap = nextMap.directContractorCosts;
    const pMap = nextMap.directPassthroughCosts;
    const primarySingle = cMap?.crmField ? cMap : pMap?.crmField ? pMap : { crmField: "", formatRule: "" };
    if (!nextMap.directCosts) {
      nextMap.directCosts = { crmField: primarySingle.crmField || "", formatRule: primarySingle.formatRule || "" };
    }
    if (headerRows && Array.isArray(headerRows[1])) {
      headerRows[1][4] = nextMap.directCosts.formatRule || "";
      headerRows[1][31] = nextMap.directCosts.crmField || "";
    }
  }

  return nextMap;
}

/**
 * Extracts Wave 10 dual direct cost values from a raw CRM deal row.
 */
export function extractDualDirectCostsFromCrmDeal({ dealRow = [], rawHeaders = [], tki = null } = {}) {
  const mappings = tki?.crm_field_mappings && typeof tki.crm_field_mappings === "object" ? tki.crm_field_mappings : {};
  const dcCfg = resolveDirectCostsSettings(tki || {});
  const hdrIdx = (fieldName) => {
    const target = String(fieldName || "").trim().toLowerCase();
    if (!target) return -1;
    return (Array.isArray(rawHeaders) ? rawHeaders : []).findIndex(
      (h) => String(h ?? "").trim().toLowerCase() === target
    );
  };
  const readNum = (idx) => {
    if (idx < 0 || idx >= dealRow.length) return null;
    const raw = dealRow[idx];
    if (raw === null || raw === undefined || String(raw).trim() === "") return null;
    const n = typeof raw === "number" ? raw : parseMoney(raw);
    return Number.isFinite(n) ? ROUND2(n) : null;
  };

  const cCol = hdrIdx(mappings.directContractorCosts?.crmField);
  const pCol = hdrIdx(mappings.directPassthroughCosts?.crmField);
  const legacyCol = hdrIdx(mappings.directCosts?.crmField);

  let contractorVal = cCol >= 0 ? readNum(cCol) : null;
  let passthroughVal = pCol >= 0 ? readNum(pCol) : null;
  if (cCol < 0 && pCol < 0 && legacyCol >= 0) {
    const leg = readNum(legacyCol);
    if (leg !== null) {
      if (dcCfg.useDirectContractorCosts || !dcCfg.useDirectPassthroughCosts) contractorVal = leg;
      else passthroughVal = leg;
    }
  }

  const totalDirectCosts = ROUND2((contractorVal ?? 0) + (passthroughVal ?? 0));
  return {
    hasContractorMapping: cCol >= 0 || (legacyCol >= 0 && (dcCfg.useDirectContractorCosts || !dcCfg.useDirectPassthroughCosts)),
    hasPassthroughMapping: pCol >= 0 || (legacyCol >= 0 && dcCfg.useDirectPassthroughCosts && !dcCfg.useDirectContractorCosts),
    contractorVal,
    passthroughVal,
    totalDirectCosts,
  };
}
