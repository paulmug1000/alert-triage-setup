import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant, canAccessPma } from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { resolvePortalCache } from "../../../services/cacheService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { buildLeadSourceAnalysisPayload } from "../../../services/leadSourceAnalysisService.js";
import { isAdminOrClientManager } from "../../../services/bookingAdjustmentsService.js";

const LEAD_SOURCE_L1_TTL_SECS = 60;
const LEAD_SOURCE_REDIS_TTL_SECS = 86400;

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }

  installSheetIdBoundary(req, res, sessionUser);
  const rl = await checkRateLimit("portal-lead-source-analysis", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const reqClientId = String(req.query.clientId || req.body?.clientId || "").trim();
  const rawClientSheetId = String(req.query.clientSheetId || req.body?.clientSheetId || "").trim();
  const clientName = String(req.query.clientName || req.body?.clientName || "").trim();
  const bypassCache = req.query.bypassCache === "true" || req.body?.bypassCache === true;
  const isAutoRefresh = req.query.autoRefresh === "true" || req.body?.autoRefresh === true;

  if (!reqClientId && !rawClientSheetId) {
    return res.status(400).json({ success: false, error: "clientId is required" });
  }

  let sheets = null;
  let auth = await resolveAuthorizedApiTenant(sessionUser, {
    clientId: reqClientId,
    clientSheetId: rawClientSheetId,
    clientName,
    sheets,
  });
  if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
    sheets = await getSheetsClient();
    auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId: rawClientSheetId,
      clientName,
      sheets,
    });
  }
  if (!auth.authorized) {
    return res.status(auth.status || 403).json({
      success: false,
      error: sessionUser?.isAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
    });
  }

  const cleanClientId = auth.clientSheetId || auth.clientId || "";
  const liveGate = await assertClientPortalLive(sessionUser, auth.clientName || clientName, res);
  if (!liveGate.allowed) return;

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

  const cacheKey = `pulse:portal:leadsource:${cleanClientId}`;

  try {
    const result = await resolvePortalCache({
      cacheKey,
      bypassCache,
      isAutoRefresh,
      isReadOnly: Boolean(sessionUser.isReadOnly),
      l1TtlSecs: LEAD_SOURCE_L1_TTL_SECS,
      redisTtlSecs: LEAD_SOURCE_REDIS_TTL_SECS,
      isValidPayload: (p) => Boolean(p && p.enabled === true && p.schemaVersion === 3 && p.bookings && p.reductions && p.pipeline && p.pipelineTrends),
      fetchFreshFn: async () =>
        buildLeadSourceAnalysisPayload({
          clientSheetId: cleanClientId,
          clientName: auth.clientName || clientName,
        }),
    });

    if (!result?.data?.enabled) {
      return res.status(403).json({
        success: false,
        enabled: false,
        error: "Lead source, bookings and pipeline analysis is not enabled for this client.",
      });
    }

    // Cache-safe role redaction: clone before stripping excludedItems / gating exclusion controls
    const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
    const isExternalClientUser = !canAccessPma(sessionUser);
    const canManageExclusions = isAdminOrClientManager(sessionUser);
    const clonedData = JSON.parse(JSON.stringify(result.data));
    clonedData.canManageExclusions = canManageExclusions;
    if (!canManageExclusions) {
      if (clonedData.bookings) clonedData.bookings.excludedItems = [];
      if (clonedData.reductions) clonedData.reductions.excludedItems = [];
      if (clonedData.pipeline) clonedData.pipeline.excludedItems = [];
    }
    if (!isSysAdmin) {
      const redactItems_ = (list) => {
        for (const it of Array.isArray(list) ? list : []) {
          if (!it || typeof it !== "object") continue;
          if (it.sourceOrigin === "sheet_bridge") it.sourceOrigin = "pulse_sync";
          if (it.source_origin === "sheet_bridge") it.source_origin = "pulse_sync";
          if (isExternalClientUser) {
            if (it.sourceOrigin === "pma") it.sourceOrigin = "Pulse";
            if (it.source_origin === "pma") it.source_origin = "Pulse";
          }
          if (typeof it.created_by === "string" && /sheet_bridge/i.test(it.created_by)) {
            it.created_by = "";
          }
          for (const field of ["notes", "excludeReason", "ignore_reason", "reasonLabel", "reason_label", "sourceOriginLabel"]) {
            if (typeof it[field] === "string") it[field] = sanitizeSpreadsheetTerms(it[field]);
          }
        }
      };
      redactItems_(clonedData.bookings?.items);
      redactItems_(clonedData.bookings?.excludedItems);
      redactItems_(clonedData.reductions?.items);
      redactItems_(clonedData.reductions?.excludedItems);
      redactItems_(clonedData.pipeline?.items);
      redactItems_(clonedData.pipeline?.excludedItems);
    }

    return res.status(200).json({
      success: true,
      fromCache: result.fromCache,
      fromMemory: result.fromMemory,
      fromRedis: result.fromRedis,
      staleRevalidating: result.staleRevalidating,
      data: clonedData,
      cachedAt: result.cachedAt,
    });
  } catch (err) {
    console.error("❌ /api/portal/lead-source-analysis error:", err);
    return res.status(500).json({
      success: false,
      error: sessionUser?.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Request failed."),
    });
  }
}
