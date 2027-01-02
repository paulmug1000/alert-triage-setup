/**
 * Pure missing-client-name display and normalization helpers (browser & server safe).
 * Canonical UI display label when a job/deal/invoice has no end-client name.
 * Never persist NO_CLIENT_NAME_LABEL into Supabase or Google Sheets; strip with
 * normalizeEditableClientName() on edit initialization and save boundaries.
 */

export const NO_CLIENT_NAME_LABEL = "(No client name)";

const PLACEHOLDER_CLIENT_LABELS = new Set([
  "(no client name)",
  "(no client)",
]);

/**
 * Returns true if the value is blank or one of the canonical/legacy missing-client
 * display placeholders. Real client names (including e.g. "General") return false.
 */
export function isNoClientNamePlaceholder(val) {
  if (val === null || val === undefined) return true;
  const s = String(val).trim();
  if (!s) return true;
  return PLACEHOLDER_CLIENT_LABELS.has(s.toLowerCase());
}

/**
 * Formats an end-client name for UI display, returning "(No client name)" when blank
 * or when holding a missing-client placeholder.
 */
export function formatClientNameDisplay(val) {
  if (isNoClientNamePlaceholder(val)) return NO_CLIENT_NAME_LABEL;
  return String(val).trim();
}

/**
 * Normalizes an end-client name for form inputs, matching, note keys, and persistence,
 * stripping missing-client placeholders back to "".
 */
export function normalizeEditableClientName(val) {
  if (isNoClientNamePlaceholder(val)) return "";
  return String(val).trim();
}

/**
 * Strips missing-client display placeholders from `job.client` and `job.originalClient`
 * on save boundaries so NO_CLIENT_NAME_LABEL is never persisted to Supabase or Sheets.
 */
export function normalizeJobClientFieldsForSave(job) {
  if (!job || typeof job !== "object") return job;
  const hasClient = job.client !== undefined;
  const hasOrigClient = job.originalClient !== undefined;
  const hasVarMonths = Array.isArray(job.varSeriesMonths);
  if (!hasClient && !hasOrigClient && !hasVarMonths) return job;
  return {
    ...job,
    ...(hasClient ? { client: normalizeEditableClientName(job.client) } : {}),
    ...(hasOrigClient ? { originalClient: normalizeEditableClientName(job.originalClient) } : {}),
    ...(hasVarMonths
      ? {
          varSeriesMonths: job.varSeriesMonths.map((m) =>
            m && typeof m === "object" && m.client !== undefined
              ? { ...m, client: normalizeEditableClientName(m.client) }
              : m
          ),
        }
      : {}),
  };
}
