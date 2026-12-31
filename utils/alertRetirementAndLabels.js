/**
 * Canonical alert retirement set and dynamic plain-English CRM info alert labels.
 * Kept separate from `utils/helpers.js` so monolith line counts stay under ratchet caps.
 */

export const RETIRED_ALERT_TYPES = new Set([
  "retainerInvoicesCreated",
  "retainerInvoicesDeleted",
]);

export function isRetiredAlertType(alertType) {
  if (!alertType) return false;
  return RETIRED_ALERT_TYPES.has(String(alertType).trim());
}

export const CRM_DEMOTED_TO_PIPELINE_LABEL = "Confirmed job demoted back to pipeline";
export const CRM_CONFIRMED_REMOVED_LABEL = "Confirmed job automatically removed via CRM sync";
export const CRM_PIPELINE_REMOVED_LABEL = "Pipeline job automatically removed via CRM sync";
export const CRM_MIXED_REMOVED_LABEL = "Confirmed / pipeline job automatically removed via CRM sync";

const PIPELINE_DELETED_RE = /\[Pipeline\]\s*Deleted Job/i;

/**
 * Determines whether a `crmCopiedConfDelete` alert removed a job from Pipeline or Confirmed.
 * Defaults to `"Confirmed"` when no explicit Pipeline marker is present.
 */
export function detectCrmCopiedDeleteSourceTab(rawDetailOrAlert) {
  if (!rawDetailOrAlert) return "Confirmed";
  if (typeof rawDetailOrAlert === "object") {
    const explicitTab = String(rawDetailOrAlert.tab || "").trim().toLowerCase();
    if (explicitTab === "pipeline") return "Pipeline";
    if (explicitTab === "confirmed") return "Confirmed";
    const str = String(
      rawDetailOrAlert.flagDetail ||
        rawDetailOrAlert.alertSummary ||
        rawDetailOrAlert.detail ||
        rawDetailOrAlert.summary ||
        ""
    );
    return PIPELINE_DELETED_RE.test(str) ? "Pipeline" : "Confirmed";
  }
  return PIPELINE_DELETED_RE.test(String(rawDetailOrAlert)) ? "Pipeline" : "Confirmed";
}

/**
 * Resolves the user-facing label for `crmCopiedConfDelete` given a single alert,
 * an array of alerts in a group, or a `{ confirmedRemoved, pipelineRemoved }` subtype tally.
 */
export function resolveCrmCopiedDeleteLabel(alertOrSubType = null) {
  if (Array.isArray(alertOrSubType)) {
    let hasConfirmed = false;
    let hasPipeline = false;
    for (const item of alertOrSubType) {
      if (!item) continue;
      if (detectCrmCopiedDeleteSourceTab(item) === "Pipeline") {
        hasPipeline = true;
      } else {
        hasConfirmed = true;
      }
      if (hasConfirmed && hasPipeline) return CRM_MIXED_REMOVED_LABEL;
    }
    if (hasPipeline && !hasConfirmed) return CRM_PIPELINE_REMOVED_LABEL;
    return CRM_CONFIRMED_REMOVED_LABEL;
  }

  if (alertOrSubType && typeof alertOrSubType === "object") {
    if ("pipelineRemoved" in alertOrSubType || "confirmedRemoved" in alertOrSubType) {
      const p = Number(alertOrSubType.pipelineRemoved || 0);
      const c = Number(alertOrSubType.confirmedRemoved || 0);
      if (p > 0 && c === 0) return CRM_PIPELINE_REMOVED_LABEL;
      if (p > 0 && c > 0) return CRM_MIXED_REMOVED_LABEL;
      return CRM_CONFIRMED_REMOVED_LABEL;
    }
    return detectCrmCopiedDeleteSourceTab(alertOrSubType) === "Pipeline"
      ? CRM_PIPELINE_REMOVED_LABEL
      : CRM_CONFIRMED_REMOVED_LABEL;
  }

  return CRM_CONFIRMED_REMOVED_LABEL;
}
