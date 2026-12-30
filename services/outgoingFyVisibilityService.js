/**
 * ============================================================================
 * OUTGOING FY VISIBILITY SERVICE (`services/outgoingFyVisibilityService.js`)
 * ============================================================================
 * Manages per-financial-year pin/hide state (`fy_visibility` & `raw_scalars._fyVisibility`)
 * on `public.pulse_outgoing_items` while preserving a single master list per client.
 *
 * Pre-`0053` cutover safe: dual-writes `raw_scalars._fyVisibility` and conditionally
 * updates `fy_visibility` based on `checkOutgoingFyVisibilitySchemaStatus`.
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/outgoingFyVisibilityService.js must never run in browser code."
  );
}

import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { extractSheetIdFromUrl } from "./sheetUtils.js";
import { memoryCache, invalidatePmaClientCache } from "./cacheService.js";
import { redisClient } from "./redisClient.js";
import { canViewSalariesAndDividends, isRestrictedPayrollOrDividendCategory } from "./userPermissions.js";
import {
  checkOutgoingFyVisibilitySchemaStatus,
  invalidateOutgoingFyVisibilitySchemaStatusCache,
  isMissingOutgoingFyVisibilitySchemaError,
} from "./outgoingFyVisibilitySchemaStatus.js";
import {
  ISO_FY_YM_RE,
  PROTOTYPE_KEYS,
  applyFyVisibilityPatch,
  extractOutgoingFyVisibility,
  sanitizeFyVisibilityMap,
} from "../utils/outgoingFyVisibilityHelpers.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_VIS_SECTIONS = new Set(["contractor", "expense"]);

function isRestrictedOutgoingRow_(row) {
  if (!row) return false;
  if (String(row.section || "").trim().toLowerCase() === "dividend") return true;
  const rn = Number(row.sheet_row_num);
  if (Number.isInteger(rn) && ((rn >= 60 && rn <= 77) || (rn >= 113 && rn <= 119))) return true;
  return (
    isRestrictedPayrollOrDividendCategory(row.name) ||
    isRestrictedPayrollOrDividendCategory(row.category_name)
  );
}

/**
 * Builds DB column patches for `raw_scalars` (and `fy_visibility` when Migration 0053 is live).
 */
export function buildOutgoingFyVisibilityDbColumns(existingRow, nextVisMap, schemaReady = false) {
  const cleanMap = sanitizeFyVisibilityMap(nextVisMap);
  const existingScalars =
    existingRow?.raw_scalars && typeof existingRow.raw_scalars === "object"
      ? { ...existingRow.raw_scalars }
      : {};
  if (Object.keys(cleanMap).length > 0) {
    existingScalars._fyVisibility = cleanMap;
  } else {
    delete existingScalars._fyVisibility;
  }
  return {
    raw_scalars: existingScalars,
    ...(schemaReady ? { fy_visibility: cleanMap } : {}),
  };
}

/**
 * Updates `fy_visibility` / `raw_scalars._fyVisibility` for 1..250 contractor/expense items
 * belonging to the resolved client workspace.
 */
/**
 * Shared guard for Portal Outgoings mutation routes (Rule 15):
 * Blocks `Senior (Restricted)` users from creating, modifying, renaming,
 * categorizing, or deleting payroll/salary/director/dividend items or categories.
 */
export async function assertSeniorOutgoingsMutationAllowed(
  sessionUser,
  {
    clientId = "",
    clientSheetId = "",
    clientName = "",
    outgoingItemUuid = "",
    sheetRow = null,
    categoryUuid = "",
    candidateNames = [],
    supabase: injectedSb = null,
  } = {}
) {
  if (canViewSalariesAndDividends(sessionUser)) {
    return { allowed: true };
  }

  for (const rawName of Array.isArray(candidateNames) ? candidateNames : []) {
    const clean = String(rawName || "").trim();
    if (clean && isRestrictedPayrollOrDividendCategory(clean)) {
      return {
        allowed: false,
        status: 403,
        error: "Forbidden: Senior users cannot modify salaries or dividends.",
      };
    }
  }

  const cleanItemUuid = String(outgoingItemUuid || "").trim();
  const cleanCatUuid = String(categoryUuid || "").trim();
  const parsedRow =
    sheetRow !== null && sheetRow !== undefined && sheetRow !== "" ? Number(sheetRow) : NaN;
  const hasRow = Number.isInteger(parsedRow) && parsedRow > 0;
  if (!cleanItemUuid && !cleanCatUuid && !hasRow) {
    return { allowed: true };
  }

  const supabase = injectedSb || getSupabaseAdmin();
  if (!supabase) return { allowed: false, status: 500, error: "Database unavailable while verifying permissions." };

  const cleanSheetId = unwrapSheetId(clientSheetId) || extractSheetIdFromUrl(clientSheetId) || "";
  const sbCtx = await resolveSupabaseSheetContext({
    clientId: String(clientId || "").trim() || undefined,
    clientName: String(clientName || "").trim(),
    spreadsheetId: cleanSheetId,
  }).catch(() => null);
  if (!sbCtx?.clientId) {
    return { allowed: false, status: 403, error: "Unable to verify workspace permissions." };
  }

  if (cleanItemUuid && UUID_REGEX.test(cleanItemUuid)) {
    const { data: itemRow, error: itemErr } = await supabase
      .from("pulse_outgoing_items")
      .select("id, section, name, category_name, sheet_row_num")
      .eq("client_id", sbCtx.clientId)
      .eq("id", cleanItemUuid)
      .maybeSingle();
    if (itemErr) {
      return { allowed: false, status: 500, error: "Failed verifying category permissions." };
    }
    if (!itemRow) {
      return { allowed: false, status: 404, error: "Target outgoing item not found." };
    }
    if (isRestrictedOutgoingRow_(itemRow)) {
      return {
        allowed: false,
        status: 403,
        error: "Forbidden: Senior users cannot modify salaries or dividends.",
      };
    }
  }
  if (hasRow) {
    if ((parsedRow >= 60 && parsedRow <= 77) || (parsedRow >= 113 && parsedRow <= 119)) {
      return {
        allowed: false,
        status: 403,
        error: "Forbidden: Senior users cannot modify salaries or dividends.",
      };
    }
    const { data: itemRows, error: rowErr } = await supabase
      .from("pulse_outgoing_items")
      .select("id, section, name, category_name, sheet_row_num")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", parsedRow)
      .limit(5);
    if (rowErr) {
      return { allowed: false, status: 500, error: "Failed verifying category permissions." };
    }
    for (const row of itemRows || []) {
      if (isRestrictedOutgoingRow_(row)) {
        return {
          allowed: false,
          status: 403,
          error: "Forbidden: Senior users cannot modify salaries or dividends.",
        };
      }
    }
  }

  if (cleanCatUuid && UUID_REGEX.test(cleanCatUuid)) {
    const { data: catRow, error: catErr } = await supabase
      .from("pulse_outgoing_items")
      .select("id, section, name, category_name, sheet_row_num")
      .eq("client_id", sbCtx.clientId)
      .eq("id", cleanCatUuid)
      .maybeSingle();
    if (catErr) {
      return { allowed: false, status: 500, error: "Failed verifying category permissions." };
    }
    if (isRestrictedOutgoingRow_(catRow)) {
      return {
        allowed: false,
        status: 403,
        error: "Forbidden: Senior users cannot modify salaries or dividends.",
      };
    }
  }

  return { allowed: true };
}

export async function setOutgoingItemsFyVisibilityDirect({
  clientId = "",
  clientSheetId = "",
  clientName = "",
  fyStartYm = "",
  fyStartYms = [],
  visibility = "pinned",
  items = [],
  rejectRestrictedForSenior = false,
}) {
  const cleanVis = String(visibility || "").trim().toLowerCase();
  if (cleanVis !== "pinned" && cleanVis !== "hidden") {
    throw Object.assign(new Error('visibility must be "pinned" or "hidden".'), { statusCode: 400 });
  }

  const rawYms = [
    ...(Array.isArray(fyStartYms) ? fyStartYms : []),
    fyStartYm,
  ];
  const targetFyYms = [];
  const seenYms = new Set();
  for (const raw of rawYms) {
    const ym = String(raw || "").trim();
    if (!ISO_FY_YM_RE.test(ym) || PROTOTYPE_KEYS.has(ym) || seenYms.has(ym)) continue;
    seenYms.add(ym);
    targetFyYms.push(ym);
  }
  if (targetFyYms.length === 0 || targetFyYms.length > 12) {
    throw Object.assign(
      new Error("Between 1 and 12 valid financial year start months (YYYY-MM) are required."),
      { statusCode: 400 }
    );
  }

  if (!Array.isArray(items) || items.length === 0) {
    throw Object.assign(new Error("At least one item is required."), { statusCode: 400 });
  }
  if (items.length > 250) {
    throw Object.assign(new Error("Cannot update visibility for more than 250 items in one request."), {
      statusCode: 400,
    });
  }

  const cleanClientSheetId = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || String(clientSheetId || "").trim());
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanClientSheetId || "",
    clientId: String(clientId || "").trim(),
    clientName: String(clientName || "").trim(),
  });
  if (!sbCtx?.clientId) {
    throw Object.assign(new Error("Client relational workspace could not be resolved."), { statusCode: 404 });
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    throw new Error("Supabase admin client unavailable.");
  }

  const requestedUuids = [];
  const requestedSheetRows = [];
  for (const it of items) {
    const uuid = String(it?.outgoingItemUuid || it?.id || "").trim();
    if (uuid && UUID_REGEX.test(uuid)) {
      requestedUuids.push(uuid);
      continue;
    }
    const rn = parseInt(it?.sheetRow ?? it?.rowNumber ?? "", 10);
    if (Number.isInteger(rn) && rn > 0) {
      requestedSheetRows.push(rn);
    }
  }
  const uniqUuids = [...new Set(requestedUuids)];
  const uniqRows = [...new Set(requestedSheetRows)];
  if (uniqUuids.length === 0 && uniqRows.length === 0) {
    throw Object.assign(new Error("No valid item identifiers were provided."), { statusCode: 400 });
  }

  const [byUuidRes, byRowRes] = await Promise.all([
    uniqUuids.length > 0
      ? supabase
          .from("pulse_outgoing_items")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .in("id", uniqUuids)
      : Promise.resolve({ data: [], error: null }),
    uniqRows.length > 0
      ? supabase
          .from("pulse_outgoing_items")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .in("sheet_row_num", uniqRows)
      : Promise.resolve({ data: [], error: null }),
  ]);

  if (byUuidRes.error) {
    throw new Error(`Failed loading outgoing items by ID: ${byUuidRes.error.message}`);
  }
  if (byRowRes.error) {
    throw new Error(`Failed loading outgoing items by row: ${byRowRes.error.message}`);
  }

  const matchedMap = new Map();
  for (const row of [...(byUuidRes.data || []), ...(byRowRes.data || [])]) {
    if (!row?.id) continue;
    const sec = String(row.section || "").trim().toLowerCase();
    if (!ALLOWED_VIS_SECTIONS.has(sec)) continue;
    if (row.is_system_row) continue;
    if (row.row_type === "header") continue;
    if (rejectRestrictedForSenior && isRestrictedOutgoingRow_(row)) {
      throw Object.assign(new Error("Forbidden: Senior users cannot modify payroll or dividend items."), {
        statusCode: 403,
      });
    }
    matchedMap.set(row.id, row);
  }

  const matchedRows = [...matchedMap.values()];
  if (matchedRows.length === 0) {
    return {
      handled: true,
      success: true,
      updatedCount: 0,
      items: [],
    };
  }

  let { schemaReady } = await checkOutgoingFyVisibilitySchemaStatus(supabase);
  const updatedSummaries = [];

  for (let i = 0; i < matchedRows.length; i += 20) {
    const chunk = matchedRows.slice(i, i + 20);
    await Promise.all(
      chunk.map(async (row) => {
        const nextVisMap = applyFyVisibilityPatch(extractOutgoingFyVisibility(row), targetFyYms, cleanVis);
        let patch = buildOutgoingFyVisibilityDbColumns(row, nextVisMap, schemaReady);
        let res = await supabase
          .from("pulse_outgoing_items")
          .update(patch)
          .eq("client_id", sbCtx.clientId)
          .eq("id", row.id);
        if (res?.error && schemaReady && isMissingOutgoingFyVisibilitySchemaError(res.error)) {
          invalidateOutgoingFyVisibilitySchemaStatusCache();
          schemaReady = false;
          patch = buildOutgoingFyVisibilityDbColumns(row, nextVisMap, false);
          res = await supabase
            .from("pulse_outgoing_items")
            .update(patch)
            .eq("client_id", sbCtx.clientId)
            .eq("id", row.id);
        }
        if (res?.error) {
          throw new Error(`Failed updating FY visibility for "${row.name || row.id}": ${res.error.message}`);
        }
        updatedSummaries.push({
          outgoingItemUuid: row.id,
          ...(rejectRestrictedForSenior ? {} : { sheetRow: row.sheet_row_num != null ? Number(row.sheet_row_num) : null }),
          name: String(row.name || "").trim(),
          section: row.section,
          fyVisibility: nextVisMap,
        });
      })
    );
  }

  const invClientId = sbCtx.clientSheetId || cleanClientSheetId || "";
  for (const id of [invClientId, cleanClientSheetId].filter(Boolean)) {
    memoryCache.del(`pma_expenses_${id}`);
    memoryCache.del(`pulse:pma:outgoings:${id}`);
    if (redisClient?.isOpen) {
      redisClient.del(`pma_expenses_${id}`).catch(() => {});
      redisClient.del(`pulse:pma:outgoings:${id}`).catch(() => {});
    }
  }
  await invalidatePmaClientCache(invClientId || cleanClientSheetId, sbCtx.masterSheetId || null, [
    "outgoings",
    "expenses",
    "views",
  ]).catch(() => {});

  return {
    handled: true,
    success: true,
    updatedCount: updatedSummaries.length,
    items: updatedSummaries,
  };
}
