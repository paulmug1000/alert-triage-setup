/**
 * ============================================================================
 * CLIENT TARGETS HELPER (utils/clientTargetsHelper.js)
 * ============================================================================
 * Pure, browser-and-Node-safe helper for resolving per-FY client Targets
 * shared across:
 *   - PMA Budget screen (Targets section)
 *   - EoM Management Reporting (Dashboard rows 88-90 & 93-95 -> MgmtRep)
 *   - New business to find (NBtoFind R10 / R12 / R14)
 *
 * Strictly zero server-only imports (safe for client components).
 * ============================================================================
 */

export const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const ISO_YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * Safely parses a finite number from a numeric or formatted string input.
 * Returns null when blank/unparseable.
 */
export function parseFiniteTargetNumber(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  const s = String(val).trim();
  if (!s || s === "-" || s === "—" || s === "–") return null;
  const isParenNeg = /^\(.*\)$/.test(s);
  const stripped = s.replace(/[£$€,\s()]/g, "");
  if (!stripped || stripped === "-") return null;
  const n = Number(stripped);
  if (!Number.isFinite(n)) return null;
  return isParenNeg ? -Math.abs(n) : n;
}

/**
 * Normalizes a persisted `budget_rollups.targetsConfig` object into a safe,
 * prototype-pollution-free shape.
 */
export function normalizeTargetsConfig(rawConfig) {
  const raw = rawConfig && typeof rawConfig === "object" && !Array.isArray(rawConfig) ? rawConfig : {};
  const defaultUseBudget = typeof raw.defaultUseBudget === "boolean" ? raw.defaultUseBudget : null;

  const useBudgetByFy = {};
  if (raw.useBudgetByFy && typeof raw.useBudgetByFy === "object" && !Array.isArray(raw.useBudgetByFy)) {
    for (const [fyStartYm, flag] of Object.entries(raw.useBudgetByFy)) {
      if (PROTOTYPE_KEYS.has(fyStartYm) || !ISO_YM_RE.test(fyStartYm)) continue;
      if (typeof flag === "boolean") {
        useBudgetByFy[fyStartYm] = flag;
      }
    }
  }

  const customTargetsByYm = {};
  if (raw.customTargetsByYm && typeof raw.customTargetsByYm === "object" && !Array.isArray(raw.customTargetsByYm)) {
    for (const [ym, rawVal] of Object.entries(raw.customTargetsByYm)) {
      if (PROTOTYPE_KEYS.has(ym) || !ISO_YM_RE.test(ym)) continue;
      const num = parseFiniteTargetNumber(rawVal);
      if (num !== null) {
        customTargetsByYm[ym] = num;
      }
    }
  }

  return {
    defaultUseBudget,
    useBudgetByFy,
    customTargetsByYm,
  };
}

/**
 * Resolves the FY start `YYYY-MM` key for a given 0-based month index inside `fyMonths`.
 */
export function resolveFyStartYmForMonth(fyMonths, monthIdx) {
  if (!Array.isArray(fyMonths) || monthIdx < 0 || monthIdx >= fyMonths.length) return "";
  const fyStartIdx = Math.floor(monthIdx / 12) * 12;
  const ym = String(fyMonths[fyStartIdx]?.ym || fyMonths[fyStartIdx]?.isoMonth || "").trim();
  return ISO_YM_RE.test(ym) ? ym : "";
}

/**
 * Resolves whether an FY uses budgeted revenue/income figures (`useBudget`)
 * and whether that mode was explicitly configured (`isExplicit`).
 *
 * Precedence guarantees 100% Day-1 parity for existing clients:
 *   1. Explicit per-FY entry `targetsConfig.useBudgetByFy[fyStartYm]` -> `{ useBudget: entry, isExplicit: true }`
 *   2. Explicit client-wide default `targetsConfig.defaultUseBudget` (boolean, e.g. true for new clients) -> `{ useBudget: defaultUseBudget, isExplicit: true }`
 *   3. Unconfigured legacy FY:
 *      - `scope === "nbtofind"`: preserves `Boolean(legacyNbUseBudget)` (`isExplicit: false`)
 *      - `scope === "dashboard"` / `"ui"`: `false` so existing Dashboard R88 targets remain untouched (`isExplicit: false`)
 */
export function resolveFyUseBudgetMode({
  targetsConfig = null,
  fyStartYm = "",
  legacyNbUseBudget = false,
  scope = "dashboard",
} = {}) {
  const cfg = normalizeTargetsConfig(targetsConfig);
  if (
    fyStartYm &&
    ISO_YM_RE.test(fyStartYm) &&
    Object.prototype.hasOwnProperty.call(cfg.useBudgetByFy, fyStartYm)
  ) {
    return { useBudget: cfg.useBudgetByFy[fyStartYm], isExplicit: true };
  }
  if (typeof cfg.defaultUseBudget === "boolean") {
    return { useBudget: cfg.defaultUseBudget, isExplicit: true };
  }
  if (scope === "nbtofind") {
    return { useBudget: Boolean(legacyNbUseBudget), isExplicit: false };
  }
  return { useBudget: false, isExplicit: false };
}

/**
 * Resolves effective monthly targets across all months in `fyMonths`, along with
 * per-FY `useBudgetByFy` flags and per-month `effectiveByYm` / `customTargetsByYm`.
 */
export function resolveEffectiveMonthlyTargets({
  fyMonths = [],
  targetsConfig = null,
  budgetR26 = [],
  existingDashR88 = [],
  legacyNbTargetsByYm = null,
  legacyNbUseBudget = false,
  scope = "dashboard",
} = {}) {
  const cfg = normalizeTargetsConfig(targetsConfig);
  const totalMonths = Array.isArray(fyMonths) ? fyMonths.length : 0;
  const targetValues = new Array(totalMonths);
  const useBudgetByFy = {};
  const customTargetsByYm = { ...cfg.customTargetsByYm };
  const effectiveByYm = {};

  for (let m = 0; m < totalMonths; m++) {
    const mEntry = fyMonths[m];
    const ym = String(typeof mEntry === "string" ? mEntry : (mEntry?.ym || mEntry?.isoMonth || "")).trim();
    const fyStartYm = resolveFyStartYmForMonth(fyMonths, m);
    const { useBudget, isExplicit } = resolveFyUseBudgetMode({
      targetsConfig: cfg,
      fyStartYm,
      legacyNbUseBudget,
      scope,
    });

    if (fyStartYm && !Object.prototype.hasOwnProperty.call(useBudgetByFy, fyStartYm)) {
      useBudgetByFy[fyStartYm] = useBudget;
    }

    if (useBudget) {
      const bVal = parseFiniteTargetNumber(budgetR26?.[m]);
      const eff = bVal !== null ? bVal : 0;
      targetValues[m] = eff;
      if (ym && ISO_YM_RE.test(ym)) effectiveByYm[ym] = eff;
      continue;
    }

    let customVal = null;
    if (ym && ISO_YM_RE.test(ym)) {
      if (Object.prototype.hasOwnProperty.call(cfg.customTargetsByYm, ym)) {
        customVal = cfg.customTargetsByYm[ym];
      } else if (
        legacyNbTargetsByYm &&
        typeof legacyNbTargetsByYm === "object" &&
        !PROTOTYPE_KEYS.has(ym) &&
        Object.prototype.hasOwnProperty.call(legacyNbTargetsByYm, ym)
      ) {
        customVal = parseFiniteTargetNumber(legacyNbTargetsByYm[ym]);
      }
    }

    if (customVal === null && (scope !== "nbtofind" || isExplicit)) {
      customVal = parseFiniteTargetNumber(existingDashR88?.[m]);
    }

    const eff = customVal !== null ? customVal : scope === "nbtofind" && !isExplicit ? "" : 0;
    targetValues[m] = eff;
    if (ym && ISO_YM_RE.test(ym)) {
      const numEff = typeof eff === "number" && Number.isFinite(eff) ? eff : 0;
      effectiveByYm[ym] = numEff;
      if (customVal !== null && !Object.prototype.hasOwnProperty.call(customTargetsByYm, ym)) {
        customTargetsByYm[ym] = customVal;
      }
    }
  }

  return {
    targetValues,
    useBudgetByFy,
    customTargetsByYm,
    effectiveByYm,
  };
}

/**
 * Returns true if ANY FY uses (or may use) budget figures for targets, so the
 * calculation DAG knows Budget edits can affect NBtoFind and/or Dashboard.
 */
export function hasAnyBudgetTargetFy({
  targetsConfig = null,
  fyStartYms = [],
  legacyNbUseBudget = false,
} = {}) {
  const cfg = normalizeTargetsConfig(targetsConfig);
  if (cfg.defaultUseBudget === true) return true;
  for (const val of Object.values(cfg.useBudgetByFy)) {
    if (val === true) return true;
  }
  if (!legacyNbUseBudget) return false;
  if (!Array.isArray(fyStartYms) || fyStartYms.length === 0) return true;
  return fyStartYms.some(
    (fyYm) =>
      fyYm &&
      ISO_YM_RE.test(fyYm) &&
      !Object.prototype.hasOwnProperty.call(cfg.useBudgetByFy, fyYm) &&
      cfg.defaultUseBudget === null
  );
}

/**
 * Computes the legacy boolean `"Yes" | "No"` flag for `pulse_nb_to_find.use_budget_for_targets`
 * (and Sheet Cell A12) from the per-FY `targetsConfig`.
 */
export function computeDerivedNbA12Flag({
  targetsConfig = null,
  fyStartYms = [],
  prevLegacyUseBudget = "No",
} = {}) {
  const cfg = normalizeTargetsConfig(targetsConfig);
  const legacyBool = String(prevLegacyUseBudget || "").trim().toLowerCase() === "yes";
  if (!Array.isArray(fyStartYms) || fyStartYms.length === 0) {
    if (typeof cfg.defaultUseBudget === "boolean") return cfg.defaultUseBudget ? "Yes" : "No";
    for (const v of Object.values(cfg.useBudgetByFy)) {
      if (v === true) return "Yes";
    }
    return legacyBool ? "Yes" : "No";
  }
  for (const fyYm of fyStartYms) {
    const { useBudget } = resolveFyUseBudgetMode({
      targetsConfig: cfg,
      fyStartYm: fyYm,
      legacyNbUseBudget: legacyBool,
      scope: "nbtofind",
    });
    if (useBudget) return "Yes";
  }
  return "No";
}
