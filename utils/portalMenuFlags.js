/**
 * Shared pure-JS helpers for deriving static Pulse portal menu visibility flags
 * from `tenant_key_info.portal_feature_flags`. Safe to import from both server
 * services and client bundles (zero Node/server-only dependencies).
 */

export function normalizePortalYesNoFlag(val, fallback = "Yes") {
  const s = String(val ?? "").trim().toLowerCase();
  if (!s) return fallback;
  if (s === "no" || s === "false" || s === "0") return "No";
  if (s === "yes" || s === "true" || s === "1") return "Yes";
  return String(val).trim();
}

export function extractPortalMenuFlagsFromFeatureFlags(
  portalFeatureFlags,
  { selfServeEdition = false } = {}
) {
  const f =
    portalFeatureFlags && typeof portalFeatureFlags === "object"
      ? portalFeatureFlags
      : {};
  const cashDefault = selfServeEdition ? "No" : "Yes";
  const hasCash =
    normalizePortalYesNoFlag(f.showCashMenu, cashDefault).toLowerCase() === "yes";
  const hasBudget = selfServeEdition
    ? false
    : normalizePortalYesNoFlag(f.showBudget, "Yes").toLowerCase() === "yes";
  const hasTaxes =
    normalizePortalYesNoFlag(f.showTaxes, "No").toLowerCase() === "yes";
  const hasLeadSourceAnalysis =
    normalizePortalYesNoFlag(f.showLeadSourceAnalysis, "No").toLowerCase() === "yes";

  return {
    hasCash,
    hasBudget,
    hasTaxes,
    hasLeadSourceAnalysis,
  };
}

const PORTAL_STATIC_MENU_FLAG_KEYS = [
  "hasCash",
  "hasBudget",
  "hasTaxes",
  "hasLeadSourceAnalysis",
];

export function computePortalClientFlagPatch(payloadObj, currClient) {
  if (!payloadObj || typeof payloadObj !== "object" || !currClient) return null;
  const ci = payloadObj.clientInfo || {};
  const flagPatch = {};
  for (const key of PORTAL_STATIC_MENU_FLAG_KEYS) {
    if (typeof ci[key] === "boolean") flagPatch[key] = ci[key];
    else if (typeof payloadObj[key] === "boolean") flagPatch[key] = payloadObj[key];
  }
  const entries = Object.entries(flagPatch);
  if (entries.length === 0) return null;
  return entries.some(([k, v]) => currClient[k] !== v) ? flagPatch : null;
}

export function applyPortalClientFlagPatch({
  clientId,
  flagPatch,
  currClient,
  userEmail,
  getScopedStorageKey,
  setSelectedClient,
  setClients,
}) {
  if (!flagPatch || !currClient) return;
  const updatedClient = { ...currClient, ...flagPatch };
  setSelectedClient((prev) =>
    prev && prev.clientId === clientId ? { ...prev, ...flagPatch } : prev
  );
  setClients((prev) => {
    if (!Array.isArray(prev) || prev.length === 0) return prev;
    const next = prev.map((c) =>
      c.clientId === clientId ? { ...c, ...flagPatch } : c
    );
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem(
          getScopedStorageKey("pulse_portal_clients_cache", userEmail),
          JSON.stringify(next)
        );
      } catch { }
    }
    return next;
  });
  if (typeof window !== "undefined") {
    try {
      localStorage.setItem(
        getScopedStorageKey("pulse_portal_active_client_obj", userEmail),
        JSON.stringify(updatedClient)
      );
    } catch { }
  }
}
