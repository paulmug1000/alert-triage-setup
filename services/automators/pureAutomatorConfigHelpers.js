/**
 * ============================================================================
 * PURE AUTOMATOR TYPED CONFIG HELPER (PHASE 11 STAGE 2)
 * ============================================================================
 * Resolves typed tenant settings (`tenant_key_info`) directly for the Stage 3
 * pure automators (`3A` Outgoings, `3B` Invoices, `3C` Expenses, `3D` CRM)
 * without ever reading or writing retired config grid columns
 * (`master_key_info_grid`, `data_chg_alert_grid`).
 * ============================================================================
 */

import { patchMasterGridsFromTenantKeyInfo } from "../tenantKeyInfoService.js";
import { DEFAULT_STALE_PUSH_DAYS, parseStalePushDays } from "../../utils/helpers.js";
import { resolveExpectedPaymentDateMode } from "../../utils/invoicePaymentDateEngine.js";

function cloneGrid2D_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

/**
 * Resolves typed automation config & in-memory compatibility views from
 * `repo.tenantKeyInfo` (zero SQL config grid column access).
 */
export function resolvePureAutomatorConfig(
  repo,
  { keyInfoGrid = null, alertGrid = null, domain = "invoices" } = {}
) {
  const tki = repo?.tenantKeyInfo && typeof repo.tenantKeyInfo === "object" ? repo.tenantKeyInfo : null;
  const hasExplicitKi = Array.isArray(keyInfoGrid) && keyInfoGrid.length > 0;
  const hasExplicitDca = Array.isArray(alertGrid) && alertGrid.length > 0;

  let effectiveKi = hasExplicitKi ? cloneGrid2D_(keyInfoGrid) : [];
  let effectiveDca = hasExplicitDca ? cloneGrid2D_(alertGrid) : [];

  if ((!hasExplicitKi || !hasExplicitDca) && tki) {
    const patched = patchMasterGridsFromTenantKeyInfo(tki, {});
    if (!hasExplicitKi) {
      effectiveKi = Array.isArray(patched.masterKeyInfoGrid) ? patched.masterKeyInfoGrid : [];
    }
    if (!hasExplicitDca) {
      effectiveDca = Array.isArray(patched.dataChgAlertGrid) ? cloneGrid2D_(patched.dataChgAlertGrid) : [];
    }
  }

  // Seed rolling 7-day BM2:BM4 execution history from sync_schedules.flags.rolling_exec_history
  const histMap = repo?.scheduleFlags?.rolling_exec_history;
  if (histMap && typeof histMap === "object") {
    /** @type {Array<[string, number]>} */
    const bmSlots = [
      ["invoice", 1], // BM2
      ["crm", 2],     // BM3
      ["expense", 3], // BM4
    ];
    for (const [key, r0] of bmSlots) {
      const val = histMap[key];
      if (!val) continue;
      while (effectiveDca.length <= r0) effectiveDca.push([]);
      while (effectiveDca[r0].length <= 64) effectiveDca[r0].push("");
      if (!effectiveDca[r0][64]) effectiveDca[r0][64] = val;
    }
  }

  const autoCfg = tki?.automation_config || {};
  const invCfg = autoCfg.invoices || {};
  const expCfg = autoCfg.expenses || {};
  const crmCfg = autoCfg.crm || {};
  const domainCfg =
    domain === "expenses" ? expCfg : domain === "crm" ? crmCfg : invCfg;

  const stalePushDays = parseStalePushDays(domainCfg?.stalePushDays, DEFAULT_STALE_PUSH_DAYS);
  const expectedPaymentDateMode = resolveExpectedPaymentDateMode(tki);

  return {
    repo,
    tki,
    keyInfoGrid: effectiveKi,
    alertGrid: effectiveDca,
    invCfg,
    expCfg,
    crmCfg,
    stalePushDays,
    expectedPaymentDateMode,
  };
}

/**
 * Reads typed integer >= 0 (e.g. defaultDaysToPay where 0 is valid) or fallback.
 */
export function readNonNegIntOpt(typedVal, fallbackVal) {
  if (typedVal !== undefined && typedVal !== null && String(typedVal).trim() !== "") {
    const n = parseInt(String(typedVal).trim(), 10);
    if (!Number.isNaN(n) && n >= 0) return n;
  }
  const fb = parseInt(String(fallbackVal ?? "").trim(), 10);
  return !Number.isNaN(fb) && fb >= 0 ? fb : null;
}

/**
 * Reads typed integer > 0 (e.g. retainer day 1..31) or fallback.
 */
export function readPosIntOpt(typedVal, fallbackVal) {
  if (typedVal !== undefined && typedVal !== null && String(typedVal).trim() !== "") {
    const n = parseInt(String(typedVal).trim(), 10);
    if (!Number.isNaN(n) && n > 0) return n;
  }
  const fb = parseInt(String(fallbackVal ?? "").trim(), 10);
  return !Number.isNaN(fb) && fb > 0 ? fb : null;
}
