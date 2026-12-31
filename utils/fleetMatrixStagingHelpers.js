/**
 * Pure staging & Income-mode cross-field validation helpers for
 * `FleetClientSettingsMatrixView.jsx`.
 */

export const INCOME_MODE_COERCIONS = Object.freeze([
  ["customisation.directCostsMode", "Pass-through"],
  ["customisation.useDirectContractorCosts", "No"],
  ["jobs.jobCostingPct", "0%"],
]);

/**
 * Returns the warning message when a staged value violates Income-mode direct
 * cost constraints, or `""` when valid.
 */
export function getIncomeModeStageWarning(fieldId, nextVal, effectiveRevenueFocus, clientName) {
  const isViolation =
    (fieldId === "customisation.directCostsMode" && nextVal === "Contractors") ||
    (fieldId === "customisation.useDirectContractorCosts" && nextVal === "Yes") ||
    (fieldId === "jobs.jobCostingPct" && parseFloat(String(nextVal)) > 0);
  if (!isViolation || effectiveRevenueFocus !== "Income") return "";
  return fieldId === "customisation.directCostsMode"
    ? `${clientName} uses Income focus, which requires Pass-through direct costs.`
    : `${clientName} uses Income focus, so direct contractor costs and job costing % cannot be enabled.`;
}

/**
 * Mutates `prevClient` draft map to auto-coerce direct cost fields when
 * `revenueFocus` is switched to `"Income"`.
 */
export function applyIncomeModeCoercionsToDraft(prevClient, baseValues = {}) {
  for (const [key, targetVal] of INCOME_MODE_COERCIONS) {
    if (String(baseValues?.[key] ?? "") !== targetVal) {
      prevClient[key] = targetVal;
    } else {
      delete prevClient[key];
    }
  }
}

/**
 * Computes blocking cross-field validation conflicts across all staged clients.
 */
export function computeFleetMatrixValidationConflicts(clients, stagedByClient, getEffectiveValue) {
  const conflicts = [];
  for (const c of clients || []) {
    const staged = stagedByClient?.[c.clientId];
    if (!staged || Object.keys(staged).length === 0) continue;
    if (
      getEffectiveValue(c, "customisation.revenueFocus") === "Income" &&
      getEffectiveValue(c, "customisation.useDirectContractorCosts") === "Yes"
    ) {
      conflicts.push({
        clientId: c.clientId,
        clientName: c.clientName,
        message: `${c.clientName}: Direct contractor costs cannot be enabled when Revenue or income focus is set to Income.`,
      });
    }
  }
  return conflicts;
}
