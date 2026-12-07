/**
 * ============================================================================
 * PULSE PHASE 2 (HORIZON EXTENSION): PORTAL SAVED SCENARIOS SERVICE
 * ============================================================================
 * Server-only CRUD + RBAC + redaction layer for `public.pulse_scenarios`.
 *
 * Visibility & Security (`AGENTS.md` Rule 15):
 *   - Shared by default (`is_private = false`).
 *   - Only `Admin` or `ClientManager` may mark a scenario private (`is_private = true`).
 *   - Private scenarios are visible/editable/deletable ONLY by their creator or Admins.
 *   - `Senior (Restricted)` sessions receive cloned objects with individual employee
 *     salaries stripped (`annualSalary` removed from `roleHires`, `delStaff`/`nonDelStaff`
 *     raw overrides cleared) and pre-compiled aggregate `precompiledStaffDeltaByYm`
 *     so scenario P&L & Cash Runway remain accurate without salary leakage.
 *   - All text inputs sanitized via `sanitizeFormulaInput`; prototype keys stripped.
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { canViewSalariesAndDividends } from "./userPermissions.js";
import { sanitizeFormulaInput } from "../utils/helpers.js";
import { precompileRoleHiresByYm } from "./scenarioCashRunwayHelper.js";

if (typeof window !== "undefined") {
  throw new Error("services/portalScenariosService.js is server-only and must not run in browser code.");
}

const SCENARIO_COLUMNS =
  "id, client_id, client_name, name, description, is_private, is_pinned, config, created_by_email, updated_by_email, created_at, updated_at";

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const YM_RE = /^\d{4}-\d{2}$/;

function normEmail_(email) {
  return String(email || "").trim().toLowerCase();
}

function canManagePrivacy_(sessionUser) {
  const role = String(sessionUser?.role || "").trim();
  return Boolean(sessionUser?.isAdmin || role === "Admin" || role === "ClientManager");
}

function stripPrototypeKeysDeep_(val, depth = 0) {
  if (depth > 8 || val === null || val === undefined) return val;
  if (Array.isArray(val)) {
    return val.map((item) => stripPrototypeKeysDeep_(item, depth + 1));
  }
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      out[k] = stripPrototypeKeysDeep_(v, depth + 1);
    }
    return out;
  }
  return val;
}

function collectYmsFromRangeList_(roleHires = [], extraYms = []) {
  const ymSet = new Set(extraYms.filter((y) => YM_RE.test(String(y || ""))));
  let minYm = "";
  let maxYm = "";
  for (const h of roleHires || []) {
    const s = String(h?.startYm || "").trim();
    const e = String(h?.endYm || "").trim();
    if (YM_RE.test(s)) {
      if (!minYm || s < minYm) minYm = s;
      if (!maxYm || s > maxYm) maxYm = s;
    }
    if (YM_RE.test(e) && (!maxYm || e > maxYm)) maxYm = e;
  }
  if (minYm && maxYm) {
    const [sy, sm] = minYm.split("-").map(Number);
    const [ey, em] = maxYm.split("-").map(Number);
    const total = (ey - sy) * 12 + (em - sm) + 1;
    const cap = Math.min(144, Math.max(1, total));
    for (let i = 0; i < cap; i++) {
      const d = new Date(Date.UTC(sy, sm - 1 + i, 1));
      ymSet.add(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
    }
  }
  return [...ymSet].sort();
}

/**
 * Clones and redacts a stored `pulse_scenarios` row for the requesting `sessionUser`.
 */
export function redactScenarioRowForUser(row, sessionUser, { knownYms = [] } = {}) {
  if (!row || typeof row !== "object") return null;
  const cloned = stripPrototypeKeysDeep_(row);
  if (canViewSalariesAndDividends(sessionUser)) {
    return cloned;
  }

  const cfg = cloned.config && typeof cloned.config === "object" ? { ...cloned.config } : {};
  const hires = Array.isArray(cfg.roleHires) ? cfg.roleHires : [];
  const allYms = collectYmsFromRangeList_(hires, knownYms);
  const precompiledStaffDeltaByYm = precompileRoleHiresByYm(hires, allYms);

  // Also include any raw per-FY salary adjustments as aggregated YM deltas if horizonYms match,
  // while stripping raw per-month adjs.delStaff / adjs.nonDelStaff and individual annualSalary fields.
  const cleanAdjsByYear = {};
  if (cfg.adjsByYear && typeof cfg.adjsByYear === "object") {
    for (const [yKey, yAdj] of Object.entries(cfg.adjsByYear)) {
      if (PROTOTYPE_KEYS.has(yKey) || !yAdj || typeof yAdj !== "object") continue;
      cleanAdjsByYear[yKey] = {
        ...yAdj,
        delStaff: new Array(12).fill(0),
        nonDelStaff: new Array(12).fill(0),
      };
    }
  }

  const cleanRec = Array.isArray(cfg.recurringAdjustments)
    ? cfg.recurringAdjustments.filter((r) => r && r.category !== "delStaff" && r.category !== "nonDelStaff")
    : [];

  return {
    ...cloned,
    config: {
      ...cfg,
      adjsByYear: cleanAdjsByYear,
      roleHires: hires.map((h) => ({
        id: h?.id || "",
        title: "Staffing adjustment",
        category: h?.category === "overhead" ? "overhead" : "delivery",
        startYm: h?.startYm || "",
        endYm: h?.endYm || "",
        headcount: Number(h?.headcount ?? 1) || 1,
        enabled: h?.enabled !== false,
      })),
      recurringAdjustments: cleanRec,
      precompiledStaffDeltaByYm,
      _staffRedacted: true,
    },
  };
}

/**
 * Sanitizes and bounds incoming `config` payload before database persistence.
 */
export function sanitizeScenarioConfigInput(rawConfig = {}) {
  const safe = stripPrototypeKeysDeep_(rawConfig && typeof rawConfig === "object" ? rawConfig : {});

  const confirmedJobIds = Array.isArray(safe.confirmedJobIds)
    ? safe.confirmedJobIds.slice(0, 2000).map((id) => sanitizeFormulaInput(String(id ?? "").trim())).filter(Boolean)
    : [];
  const disabledJobIds = Array.isArray(safe.disabledJobIds)
    ? safe.disabledJobIds.slice(0, 2000).map((id) => sanitizeFormulaInput(String(id ?? "").trim())).filter(Boolean)
    : [];

  const adjsByYear = {};
  if (safe.adjsByYear && typeof safe.adjsByYear === "object") {
    for (const [yKey, val] of Object.entries(safe.adjsByYear).slice(0, 25)) {
      if (PROTOTYPE_KEYS.has(yKey) || !val || typeof val !== "object") continue;
      const cleanVec = (arr) =>
        Array.from({ length: 12 }, (_, i) => {
          const n = Number(arr?.[i]);
          return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
        });
      adjsByYear[String(yKey)] = {
        nbChecked: Array.from({ length: 12 }, (_, i) => val.nbChecked?.[i] !== false),
        rev: cleanVec(val.rev),
        delStaff: cleanVec(val.delStaff),
        delExp: cleanVec(val.delExp),
        nonDelStaff: cleanVec(val.nonDelStaff),
        nonDelExp: cleanVec(val.nonDelExp),
      };
    }
  }

  const roleHires = Array.isArray(safe.roleHires)
    ? safe.roleHires.slice(0, 50).map((h, idx) => ({
        id: sanitizeFormulaInput(String(h?.id || `role_${idx + 1}`).slice(0, 64)),
        title: sanitizeFormulaInput(String(h?.title || "New role").slice(0, 120)),
        category: h?.category === "overhead" ? "overhead" : "delivery",
        annualSalary: Math.max(0, Number(h?.annualSalary) || 0),
        headcount: Math.max(0, Math.min(500, Number(h?.headcount ?? 1) || 1)),
        employerNicPct: Math.max(0, Math.min(100, Number(h?.employerNicPct ?? 13.8))),
        employerPensionPct: Math.max(0, Math.min(100, Number(h?.employerPensionPct ?? 3))),
        startYm: YM_RE.test(String(h?.startYm || "").trim()) ? String(h.startYm).trim() : "",
        endYm: YM_RE.test(String(h?.endYm || "").trim()) ? String(h.endYm).trim() : "",
        enabled: h?.enabled !== false,
      }))
    : [];

  const recurringAdjustments = Array.isArray(safe.recurringAdjustments)
    ? safe.recurringAdjustments.slice(0, 100).map((r, idx) => {
        const allowedCats = new Set(["rev", "delStaff", "delExp", "nonDelStaff", "nonDelExp"]);
        const category = allowedCats.has(r?.category) ? r.category : "rev";
        const lag = Number(r?.cashLagMonths);
        return {
          id: sanitizeFormulaInput(String(r?.id || `rec_${idx + 1}`).slice(0, 64)),
          label: sanitizeFormulaInput(String(r?.label || "Recurring item").slice(0, 120)),
          category,
          monthlyAmount: Number.isFinite(Number(r?.monthlyAmount))
            ? Math.round(Number(r.monthlyAmount) * 100) / 100
            : 0,
          startYm: YM_RE.test(String(r?.startYm || "").trim()) ? String(r.startYm).trim() : "",
          endYm: YM_RE.test(String(r?.endYm || "").trim()) ? String(r.endYm).trim() : "",
          ...(Number.isInteger(lag) && lag >= 0 && lag <= 6 ? { cashLagMonths: lag } : {}),
          enabled: r?.enabled !== false,
        };
      })
    : [];

  const revCashLagMonths = Math.max(0, Math.min(6, Math.round(Number(safe.revCashLagMonths ?? 1))));

  return {
    confirmedJobIds,
    disabledJobIds,
    adjsByYear,
    roleHires,
    recurringAdjustments,
    revCashLagMonths,
    includePipelineInCash: safe.includePipelineInCash !== false,
  };
}

export async function listClientScenarios({ clientId, sessionUser, knownYms = [], supabase: sbOverride = null } = {}) {
  const supabase = sbOverride || getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");
  if (!clientId) throw new Error("clientId is required.");

  const { data, error } = await supabase
    .from("pulse_scenarios")
    .select(SCENARIO_COLUMNS)
    .eq("client_id", clientId)
    .order("is_pinned", { ascending: false })
    .order("updated_at", { ascending: false })
    .limit(200);

  if (error) throw new Error(`Failed loading scenarios: ${error.message}`);

  const callerEmail = normEmail_(sessionUser?.email);
  const isSysAdmin = Boolean(sessionUser?.isAdmin || sessionUser?.role === "Admin");

  const visible = (data || []).filter((row) => {
    if (!row.is_private) return true;
    if (isSysAdmin) return true;
    return Boolean(callerEmail && normEmail_(row.created_by_email) === callerEmail);
  });

  return visible.map((row) => redactScenarioRowForUser(row, sessionUser, { knownYms }));
}

export async function saveClientScenario({
  clientId,
  clientName = "",
  sessionUser,
  payload = {},
  knownYms = [],
  supabase: sbOverride = null,
} = {}) {
  const supabase = sbOverride || getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");
  if (!clientId) throw new Error("clientId is required.");

  const callerEmail = normEmail_(sessionUser?.email);
  const isSysAdmin = Boolean(sessionUser?.isAdmin || sessionUser?.role === "Admin");
  const isManagerOrAdmin = canManagePrivacy_(sessionUser);
  const isSenior = !canViewSalariesAndDividends(sessionUser);

  const scenarioId = payload?.id ? String(payload.id).trim() : "";
  if (scenarioId && !UUID_RE.test(scenarioId)) {
    const err = new Error("Invalid scenario id.");
    err.status = 400;
    throw err;
  }

  let existing = null;
  if (scenarioId) {
    const { data: exRow, error: exErr } = await supabase
      .from("pulse_scenarios")
      .select(SCENARIO_COLUMNS)
      .eq("id", scenarioId)
      .eq("client_id", clientId)
      .maybeSingle();
    if (exErr) throw new Error(`Failed loading scenario: ${exErr.message}`);
    if (!exRow) {
      const err = new Error("Scenario not found.");
      err.status = 404;
      throw err;
    }
    if (exRow.is_private && !isSysAdmin && normEmail_(exRow.created_by_email) !== callerEmail) {
      const err = new Error("Access denied to private scenario.");
      err.status = 403;
      throw err;
    }
    existing = exRow;
  }

  const rawName = payload?.name !== undefined ? String(payload.name) : existing?.name || "";
  const cleanName = sanitizeFormulaInput(rawName).trim().slice(0, 120);
  if (!cleanName) {
    const err = new Error("Scenario name is required.");
    err.status = 400;
    throw err;
  }

  const rawDesc =
    payload?.description !== undefined ? String(payload.description) : existing?.description || "";
  const cleanDesc = sanitizeFormulaInput(rawDesc).trim().slice(0, 500);

  let nextConfig =
    payload?.config !== undefined
      ? sanitizeScenarioConfigInput(payload.config)
      : existing?.config || sanitizeScenarioConfigInput({});

  // If a Senior (Restricted) user updates an existing shared scenario, preserve hidden
  // roleHires and per-FY staff adjustments so restricted saves never wipe stored staffing plans.
  if (existing && isSenior && payload?.config !== undefined) {
    const prevCfg = existing.config && typeof existing.config === "object" ? existing.config : {};
    nextConfig = {
      ...nextConfig,
      roleHires: Array.isArray(prevCfg.roleHires) ? prevCfg.roleHires : nextConfig.roleHires,
      adjsByYear: Object.fromEntries(
        Object.entries(nextConfig.adjsByYear || {}).map(([yk, yAdj]) => [
          yk,
          {
            ...yAdj,
            delStaff: Array.isArray(prevCfg.adjsByYear?.[yk]?.delStaff)
              ? prevCfg.adjsByYear[yk].delStaff
              : new Array(12).fill(0),
            nonDelStaff: Array.isArray(prevCfg.adjsByYear?.[yk]?.nonDelStaff)
              ? prevCfg.adjsByYear[yk].nonDelStaff
              : new Array(12).fill(0),
          },
        ])
      ),
    };
  }

  const nextPrivate = isManagerOrAdmin
    ? (payload?.isPrivate !== undefined ? Boolean(payload.isPrivate) : Boolean(existing?.is_private))
    : false;
  const nextPinned =
    payload?.isPinned !== undefined ? Boolean(payload.isPinned) : Boolean(existing?.is_pinned);

  if (existing) {
    const { data: updated, error: upErr } = await supabase
      .from("pulse_scenarios")
      .update({
        name: cleanName,
        description: cleanDesc,
        is_private: nextPrivate,
        is_pinned: nextPinned,
        config: nextConfig,
        updated_by_email: callerEmail,
      })
      .eq("id", existing.id)
      .eq("client_id", clientId)
      .select(SCENARIO_COLUMNS)
      .single();
    if (upErr) throw new Error(`Failed updating scenario: ${upErr.message}`);
    return redactScenarioRowForUser(updated, sessionUser, { knownYms });
  }

  const { data: inserted, error: insErr } = await supabase
    .from("pulse_scenarios")
    .insert({
      client_id: clientId,
      client_name: sanitizeFormulaInput(String(clientName || "").slice(0, 120)),
      name: cleanName,
      description: cleanDesc,
      is_private: nextPrivate,
      is_pinned: nextPinned,
      config: nextConfig,
      created_by_email: callerEmail,
      updated_by_email: callerEmail,
    })
    .select(SCENARIO_COLUMNS)
    .single();

  if (insErr) throw new Error(`Failed creating scenario: ${insErr.message}`);
  return redactScenarioRowForUser(inserted, sessionUser, { knownYms });
}

export async function deleteClientScenario({ clientId, scenarioId, sessionUser, supabase: sbOverride = null } = {}) {
  const supabase = sbOverride || getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");
  if (!clientId) throw new Error("clientId is required.");
  const cleanId = String(scenarioId || "").trim();
  if (!UUID_RE.test(cleanId)) {
    const err = new Error("Invalid scenario id.");
    err.status = 400;
    throw err;
  }

  const { data: existing, error: exErr } = await supabase
    .from("pulse_scenarios")
    .select(SCENARIO_COLUMNS)
    .eq("id", cleanId)
    .eq("client_id", clientId)
    .maybeSingle();

  if (exErr) throw new Error(`Failed loading scenario: ${exErr.message}`);
  if (!existing) {
    const err = new Error("Scenario not found.");
    err.status = 404;
    throw err;
  }

  const callerEmail = normEmail_(sessionUser?.email);
  const isSysAdmin = Boolean(sessionUser?.isAdmin || sessionUser?.role === "Admin");
  const isCreator = Boolean(callerEmail && normEmail_(existing.created_by_email) === callerEmail);
  const isClientManager = String(sessionUser?.role || "").trim() === "ClientManager";

  if (existing.is_private) {
    if (!isSysAdmin && !isCreator) {
      const err = new Error("Access denied to private scenario.");
      err.status = 403;
      throw err;
    }
  } else if (!isSysAdmin && !isClientManager && !isCreator) {
    const err = new Error("Only the creator, a manager, or an admin can delete this scenario.");
    err.status = 403;
    throw err;
  }

  const { error: delErr } = await supabase
    .from("pulse_scenarios")
    .delete()
    .eq("id", cleanId)
    .eq("client_id", clientId);

  if (delErr) throw new Error(`Failed deleting scenario: ${delErr.message}`);
  return { deleted: true, id: cleanId };
}
