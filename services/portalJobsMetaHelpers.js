import { hasActiveCrmIntegration, sanitizeSpreadsheetTerms } from "../utils/helpers.js";
import { extractCrmFieldMappingsFromTki, isCrmExtraFieldMapped } from "../utils/crmSyncPermissions.js";

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function resolveLeadSourceRelevant_({ tki = null, crmTool = "None", portalFeatureFlags = null } = {}) {
  const pFlags =
    portalFeatureFlags && typeof portalFeatureFlags === "object"
      ? portalFeatureFlags
      : (tki?.portal_feature_flags && typeof tki.portal_feature_flags === "object" ? tki.portal_feature_flags : {});
  const showLeadSourceAnalysis =
    String(pFlags.showLeadSourceAnalysis || "No").trim().toLowerCase() === "yes";
  if (showLeadSourceAnalysis) return true;

  const stdLeadSources = Array.isArray(tki?.standard_lead_sources) ? tki.standard_lead_sources : [];
  const clientLeadSources = (
    Array.isArray(tki?.key_info_extra?.clientLeadSources)
      ? tki.key_info_extra.clientLeadSources
      : Array.isArray(tki?.lead_sources)
        ? tki.lead_sources.slice(stdLeadSources.length)
        : []
  ).map((v) => String(v || "").trim()).filter(Boolean);
  if (clientLeadSources.length > 0) return true;

  if (hasActiveCrmIntegration(crmTool)) {
    const lsMappings = Array.isArray(tki?.lead_source_mappings) ? tki.lead_source_mappings : null;
    if (
      isCrmExtraFieldMapped(extractCrmFieldMappingsFromTki(tki), "leadSource", {
        leadSourceMappings: lsMappings,
      })
    ) {
      return true;
    }
    if (
      Array.isArray(lsMappings) &&
      lsMappings.some((m) => String(m?.crmSource || "").trim() !== "" && String(m?.mappedTo || "").trim() !== "")
    ) {
      return true;
    }
  }
  return false;
}

export function sanitizeCrmOverridesForPortalClient_(overridesByCode) {
  if (!overridesByCode || typeof overridesByCode !== "object") return {};
  const out = {};
  for (const [codeKey, ov] of Object.entries(overridesByCode)) {
    if (!codeKey || PROTOTYPE_KEYS.has(codeKey) || !ov || typeof ov !== "object") continue;
    const rawFields = ov.fieldOverrides && typeof ov.fieldOverrides === "object" ? ov.fieldOverrides : {};
    const safeFields = {};
    for (const [fk, fv] of Object.entries(rawFields)) {
      if (!fv || typeof fv !== "object" || PROTOTYPE_KEYS.has(fk)) continue;
      const { forcedBy: _fb, overriddenBy: _ob, ...restField } = fv;
      safeFields[fk] = {
        ...restField,
        ...(typeof restField.note === "string" ? { note: sanitizeSpreadsheetTerms(restField.note) } : {}),
      };
    }
    let safeStage = null;
    if (ov.stageOverride && typeof ov.stageOverride === "object") {
      const { forcedBy: _sfb, overriddenBy: _sob, ...restStage } = ov.stageOverride;
      safeStage = {
        ...restStage,
        ...(typeof restStage.note === "string" ? { note: sanitizeSpreadsheetTerms(restStage.note) } : {}),
      };
    }
    let safeConflict = null;
    if (ov.conflictState && typeof ov.conflictState === "object") {
      safeConflict = {
        ...ov.conflictState,
        ...(typeof ov.conflictState.message === "string"
          ? { message: sanitizeSpreadsheetTerms(ov.conflictState.message) }
          : {}),
      };
    }
    out[codeKey] = {
      projectCode: ov.projectCode || codeKey,
      hasActiveOverride: Boolean(
        ov.hasActiveOverride ??
          (Object.keys(safeFields).length > 0 || safeStage?.forcedStage || safeConflict?.kind)
      ),
      stale: Boolean(ov.stale),
      ...(ov.daysRemaining !== undefined ? { daysRemaining: ov.daysRemaining } : {}),
      ...(ov.isStale !== undefined ? { isStale: Boolean(ov.isStale) } : {}),
      fieldOverrides: safeFields,
      stageOverride: safeStage,
      conflictState: safeConflict,
      ...(typeof ov.note === "string" ? { note: sanitizeSpreadsheetTerms(ov.note) } : {}),
      updatedAt: ov.updatedAt || null,
    };
  }
  return out;
}

export function copyAllExternalSheetLinks_(raw) {
  if (!raw || typeof raw !== "object") return null;
  const out = {};
  for (const fk of ["revenue", "directCosts", "directContractorCosts", "directPassthroughCosts"]) {
    if (raw[fk]) out[fk] = { ...raw[fk] };
  }
  return Object.keys(out).length > 0 ? out : null;
}
