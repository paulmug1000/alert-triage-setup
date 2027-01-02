// @ts-check
/**
 * ============================================================================
 * PMA MATCHING & TRIAGE LEARNING API (`pages/api/pma/matching-learning.js`)
 * ============================================================================
 * GET  /api/pma/matching-learning?clientId=...&clientName=...
 * POST /api/pma/matching-learning
 *      Actions: toggle_smart_matching | save_rule | set_state |
 *               delete_affinity | seed_from_history
 *
 * Strictly restricted to PMA Admin & Client Manager sessions (`403` for
 * Portal-only, Standard, Senior, and read-only mutations).
 * Enforces Rule 13 (spreadsheet jargon sanitization for non-SysAdmin) and
 * Rule 15 (origin, live session, rate limit, tenant binding).
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "../../../services/supabaseClient.js";
import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import {
  resolveAuthorizedApiTenant,
  isReadOnlySession,
  isPulseOnlyUser,
} from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { loadTenantKeyInfo, invalidateTenantKeyInfoCache } from "../../../services/tenantKeyInfoService.js";
import { invalidateClientSettingsCaches_ } from "../../../services/clientSettingsService.js";
import { invalidatePmaClientCache } from "../../../services/cacheService.js";
import { logPmaActivity } from "../../../services/pmaLogger.js";
import {
  listClientMatchingAffinities,
  saveExplicitMatchingAffinityRule,
  setMatchingAffinityState,
  deleteMatchingAffinity,
  seedClientMatchingAffinitiesFromHistory,
  invalidateClientMatchingLearningCache,
} from "../../../services/matchingLearningService.js";
import { isSmartMatchingEnabled } from "../../../utils/matchingLearningEngine.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms, sanitizeNonAdminServerErrorMessage } from "../../../utils/helpers.js";

function isSysAdminUser_(u) {
  return Boolean(u && !u.isReadOnly && (u.isAdmin || u.role === "Admin"));
}

function canManageLearnedMappings_(u) {
  if (!u || isPulseOnlyUser(u) || u.isPortalOnly) return false;
  if (u.isAdmin || u.role === "Admin") return true;
  if (u.role === "ClientManager" || u.role === "Client Manager") return true;
  return false;
}

function scrubRowForRole_(row, isSysAdmin) {
  if (!row || typeof row !== "object" || isSysAdmin) return row;
  return {
    ...row,
    source_display: sanitizeSpreadsheetTerms(String(row.source_display || "")),
    context_display: sanitizeSpreadsheetTerms(String(row.context_display || "")),
    target_display: sanitizeSpreadsheetTerms(String(row.target_display || "")),
    target_client_name: sanitizeSpreadsheetTerms(String(row.target_client_name || "")),
    target_series_name: sanitizeSpreadsheetTerms(String(row.target_series_name || "")),
    metadata:
      row.metadata && typeof row.metadata === "object" && row.metadata.ignoreReason
        ? { ...row.metadata, ignoreReason: sanitizeSpreadsheetTerms(String(row.metadata.ignoreReason)) }
        : row.metadata,
  };
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required." });
  }
  installSheetIdBoundary(req, res, sessionUser);

  if (!canManageLearnedMappings_(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Only admins and client managers can manage learned mappings.",
    });
  }

  const isSysAdmin = isSysAdminUser_(sessionUser);
  const fmtErr = (msg, fallback) =>
    isSysAdmin ? String(msg || fallback) : sanitizeNonAdminServerErrorMessage(String(msg || ""), fallback);

  if (req.method === "POST" && isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Read-only sessions cannot modify learned mappings.",
    });
  }

  const rl = await checkRateLimit(
    "pma-matching-learning",
    sessionUser.email || getTrustedClientIp(req),
    req.method === "POST" ? 40 : 90,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please wait a moment and try again.",
    });
  }

  if (!isSupabaseConfigured()) {
    return res.status(503).json({ success: false, error: "Database service unavailable." });
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return res.status(503).json({ success: false, error: "Database service unavailable." });
  }

  const src = req.method === "GET" ? req.query || {} : req.body || {};
  const reqClientId = String(src.clientId || "").trim();
  const reqClientName = String(src.clientName || "").trim();
  const reqClientSheetId = String(src.clientSheetId || "").trim();
  const reqMasterSheetId = String(src.masterSheetId || "").trim();
  const reqReconSheetId = String(src.reconSheetId || "").trim();

  if (!reqClientId && !reqClientName && !reqClientSheetId && !reqMasterSheetId) {
    return res.status(400).json({ success: false, error: "Client identifier is required." });
  }

  const auth = await resolveAuthorizedApiTenant(sessionUser, {
    clientId: reqClientId,
    clientName: reqClientName,
    clientSheetId: reqClientSheetId,
    masterSheetId: reqMasterSheetId,
    reconSheetId: reqReconSheetId,
    sheets: null,
  });
  if (!auth.authorized) {
    return res.status(auth.status || 403).json({
      success: false,
      error: fmtErr(auth.error, "Access denied."),
    });
  }

  const clientId = String(auth.clientId || reqClientId || "").trim();
  const clientName = String(auth.clientName || reqClientName || "").trim();
  if (!clientId) {
    return res.status(404).json({ success: false, error: "Client record not found." });
  }

  try {
    if (req.method === "GET") {
      const [tki, listRes] = await Promise.all([
        loadTenantKeyInfo(clientId, { includeConnectorState: false, supabase }).catch(() => null),
        listClientMatchingAffinities(supabase, clientId),
      ]);

      return res.status(200).json({
        success: true,
        smartMatchingEnabled: isSmartMatchingEnabled(tki),
        schemaReady: Boolean(listRes.schemaReady),
        affinities: (listRes.affinities || []).map((r) => scrubRowForRole_(r, isSysAdmin)),
        summaryCounts: listRes.summaryCounts || {
          total: 0,
          confirmed: 0,
          high: 0,
          emerging: 0,
          suppressed: 0,
          paused: 0,
          pinned: 0,
        },
      });
    }

    const body = req.body || {};
    const action = String(body.action || "").trim();

    if (action === "toggle_smart_matching") {
      if (body.enabled === undefined || body.enabled === null || body.enabled === "") {
        return res.status(400).json({ success: false, error: "Enabled value is required." });
      }
      const enabled =
        typeof body.enabled === "boolean"
          ? body.enabled
          : isSmartMatchingEnabled({ smartMatchingEnabled: body.enabled });
      const { data: existingTki, error: tkiReadErr } = await supabase
        .from("tenant_key_info")
        .select("client_id, automation_config")
        .eq("client_id", clientId)
        .maybeSingle();
      if (tkiReadErr) {
        throw new Error(tkiReadErr.message || "Failed reading client settings.");
      }
      if (!existingTki?.client_id) {
        return res.status(404).json({ success: false, error: "Client settings record not found." });
      }
      const prevAuto =
        existingTki.automation_config && typeof existingTki.automation_config === "object"
          ? existingTki.automation_config
          : {};
      const nextAuto = { ...prevAuto, smartMatchingEnabled: enabled };
      const { data: updatedRow, error: updErr } = await supabase
        .from("tenant_key_info")
        .update({ automation_config: nextAuto })
        .eq("client_id", clientId)
        .select("client_id")
        .maybeSingle();
      if (updErr) {
        throw new Error(updErr.message || "Failed updating smart matching setting.");
      }
      if (!updatedRow?.client_id) {
        return res.status(404).json({ success: false, error: "Client settings record not found." });
      }
      invalidateTenantKeyInfoCache(clientName, clientId);
      invalidateClientMatchingLearningCache(clientId);
      await invalidateClientSettingsCaches_({
        clientName,
        clientId,
        masterSheetId: auth.masterSheetId || reqMasterSheetId,
        clientSheetId: auth.clientSheetId || reqClientSheetId,
      }).catch(() => {});
      await logPmaActivity(null, {
        clientName,
        category: "SETTINGS",
        action: "Smart matching toggled",
        summary: `Smart matching and learning turned ${enabled ? "on" : "off"}`,
        details: { smartMatchingEnabled: enabled },
        actorEmail: sessionUser.email || "",
      }).catch(() => {});
      return res.status(200).json({ success: true, smartMatchingEnabled: enabled });
    }

    if (action === "save_rule") {
      const row = await saveExplicitMatchingAffinityRule(
        supabase,
        { clientId, clientName },
        body.rule || body,
        { userEmail: sessionUser.email || "" }
      );
      await invalidatePmaClientCache(auth.clientSheetId || clientId, auth.masterSheetId || null, ["invoices", "outgoings", "jobs"]).catch(() => {});
      return res.status(200).json({
        success: true,
        affinity: scrubRowForRole_(row, isSysAdmin),
      });
    }

    if (action === "set_state") {
      const id = String(body.id || "").trim();
      const row = await setMatchingAffinityState(
        supabase,
        { clientId },
        id,
        {
          ...(typeof body.isActive === "boolean" ? { isActive: body.isActive } : {}),
          ...(typeof body.isPinned === "boolean" ? { isPinned: body.isPinned } : {}),
          userEmail: sessionUser.email || "",
        }
      );
      await invalidatePmaClientCache(auth.clientSheetId || clientId, auth.masterSheetId || null, ["invoices", "outgoings", "jobs"]).catch(() => {});
      return res.status(200).json({
        success: true,
        affinity: scrubRowForRole_(row, isSysAdmin),
      });
    }

    if (action === "delete_affinity") {
      const id = String(body.id || "").trim();
      const out = await deleteMatchingAffinity(supabase, { clientId }, id);
      await invalidatePmaClientCache(auth.clientSheetId || clientId, auth.masterSheetId || null, ["invoices", "outgoings", "jobs"]).catch(() => {});
      return res.status(200).json({ success: true, ...out });
    }

    if (action === "seed_from_history") {
      const dryRun = body.dryRun !== false;
      const result = await seedClientMatchingAffinitiesFromHistory(supabase, {
        clientId,
        clientName,
        dryRun,
        userEmail: sessionUser.email || "pma:seed",
      });
      if (!dryRun) {
        await invalidatePmaClientCache(auth.clientSheetId || clientId, auth.masterSheetId || null, ["invoices", "outgoings", "jobs"]).catch(() => {});
      }
      return res.status(200).json({
        success: true,
        applied: result.applied,
        dryRun: result.dryRun,
        upsertedCount: result.upsertedCount,
        skippedExisting: result.skippedExisting,
        stats: result.stats,
        previewCount: Array.isArray(result.candidates) ? result.candidates.length : 0,
      });
    }

    return res.status(400).json({ success: false, error: "Unknown action." });
  } catch (err) {
    const status = Number(err?.statusCode) >= 400 && Number(err?.statusCode) < 600 ? Number(err.statusCode) : 500;
    console.error("[api/pma/matching-learning] error:", err?.message || err);
    return res.status(status).json({
      success: false,
      error: status >= 500 && !isSysAdmin
        ? "Failed to process learned mappings request."
        : fmtErr(err?.message, "Failed to process learned mappings request."),
    });
  }
}
