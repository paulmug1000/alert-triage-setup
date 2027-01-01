/**
 * Pure staging & Income-mode cross-field validation helpers for
 * `FleetClientSettingsMatrixView.jsx`.
 */

export const INCOME_MODE_COERCIONS = Object.freeze([
  ["customisation.useDirectPassthroughCosts", "Yes"],
]);

function parsePctGtZero_(val) {
  if (val === undefined || val === null || String(val).trim() === "") return false;
  const s = String(val).trim().replace(/%$/, "").trim();
  const n = parseFloat(s);
  return Number.isFinite(n) && n > 0;
}

/**
 * Returns the warning message when a staged value violates Income-mode direct
 * cost constraints, or `""` when valid.
 */
export function getIncomeModeStageWarning(fieldId, nextVal, effectiveRevenueFocus, clientName) {
  const revFocus = String(effectiveRevenueFocus ?? "").trim().toLowerCase();
  const valLow = String(nextVal ?? "").trim().toLowerCase();
  const isViolation =
    (fieldId === "customisation.directCostsMode" && valLow === "contractors") ||
    (fieldId === "customisation.useDirectPassthroughCosts" && valLow === "no");
  if (!isViolation || revFocus !== "income") return "";
  return fieldId === "customisation.directCostsMode"
    ? `${clientName} uses Income focus, which requires Pass-through direct costs.`
    : `${clientName} uses Income focus, so direct pass-through costs must be enabled.`;
}

/**
 * Returns the warning message when a staged value violates Wave 10 direct cost
 * constraints (Income focus requires pass-through costs; Job costing % > 0 requires
 * direct contractor costs), or `""` when valid.
 */
export function getDirectCostsStageWarning(fieldId, nextVal, ctx = {}, clientName = "This client") {
  const revWarning = getIncomeModeStageWarning(
    fieldId,
    nextVal,
    ctx?.effectiveRevenueFocus ?? ctx?.revenueFocus ?? "",
    clientName
  );
  if (revWarning) return revWarning;
  const valLow = String(nextVal ?? "").trim().toLowerCase();
  const pctRaw = ctx?.effectiveJobCostingPct ?? ctx?.jobCostingPct ?? 0;
  if (fieldId === "customisation.useDirectContractorCosts" && valLow === "no" && parsePctGtZero_(pctRaw)) {
    return `${clientName} has Job costing % above 0%, so direct contractor costs must be enabled.`;
  }
  return "";
}

/**
 * Mutates `prevClient` draft map to auto-coerce direct cost fields when
 * `revenueFocus` is switched to `"Income"`.
 */
export function applyIncomeModeCoercionsToDraft(prevClient, baseValues = {}) {
  for (const [key, targetVal] of INCOME_MODE_COERCIONS) {
    if (String(baseValues?.[key] ?? "").trim().toLowerCase() !== targetVal.toLowerCase()) {
      prevClient[key] = targetVal;
    } else {
      delete prevClient[key];
    }
  }
}

/**
 * Mutates `prevClient` draft map to auto-enable direct contractor costs when
 * `jobs.jobCostingPct` is staged above `0%`.
 */
export function applyJobCostingPctCoercionToDraft(prevClient, nextPctVal, baseValues = {}) {
  if (!parsePctGtZero_(nextPctVal)) return;
  const key = "customisation.useDirectContractorCosts";
  if (String(baseValues?.[key] ?? "").trim().toLowerCase() !== "yes") {
    prevClient[key] = "Yes";
  } else {
    delete prevClient[key];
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
    const revFocus = String(getEffectiveValue(c, "customisation.revenueFocus") ?? "").trim().toLowerCase();
    const usePt = String(getEffectiveValue(c, "customisation.useDirectPassthroughCosts") ?? "").trim().toLowerCase();
    const useContr = String(getEffectiveValue(c, "customisation.useDirectContractorCosts") ?? "").trim().toLowerCase();
    const jobCostPct = getEffectiveValue(c, "jobs.jobCostingPct");
    if (revFocus === "income" && usePt === "no") {
      conflicts.push({
        clientId: c.clientId,
        clientName: c.clientName,
        message: `${c.clientName}: Direct pass-through costs must be enabled when Revenue or income focus is set to Income.`,
      });
    }
    if (parsePctGtZero_(jobCostPct) && useContr === "no") {
      conflicts.push({
        clientId: c.clientId,
        clientName: c.clientName,
        message: `${c.clientName}: Direct contractor costs must be enabled when Job costing % is above 0%.`,
      });
    }
  }
  return conflicts;
}
