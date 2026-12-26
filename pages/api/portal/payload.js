import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant } from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { resolvePortalCache } from "../../../services/cacheService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  assertTrustedOrigin,
  sanitizeSpreadsheetTerms,
  redactPortalPayloadForUser,
  redactPortalPerformanceForUser,
} from "../../../utils/helpers.js";
import {
  fetchAndBuildPortalHomeAndPerformance,
  getCachedPortalHomeAndPerformance,
  PORTAL_L1_TTL_SECS,
  PORTAL_REDIS_TTL_SECS,
} from "../../../services/portalDataService.js";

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
  const rl = await checkRateLimit("portal-payload", sessionUser.email || getTrustedClientIp(req), 120, 60);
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

  // Universal Fail-Closed Authorization Guard: Supabase-first, defer getSheetsClient() past cache hits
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
  const cleanClientId = auth.clientSheetId;
  const liveGate = await assertClientPortalLive(sessionUser, auth.clientName || clientName, res);
  if (!liveGate.allowed) return;

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

  const cacheKey = `pulse:portal:payload:${cleanClientId}`;
  let bundledPerformanceData = null;

  try {
    const result = await resolvePortalCache({
      cacheKey,
      bypassCache,
      isAutoRefresh,
      isReadOnly: Boolean(sessionUser.isReadOnly),
      l1TtlSecs: PORTAL_L1_TTL_SECS,
      redisTtlSecs: PORTAL_REDIS_TTL_SECS,
      isValidPayload: (p) =>
        Boolean(
          p &&
          p._horizonV === 2 &&
          (p.hasBudget !== undefined || p.clientInfo?.hasBudget !== undefined) &&
          (p.hasLeadSourceAnalysis !== undefined || p.clientInfo?.hasLeadSourceAnalysis !== undefined) &&
          (p.hasNBToFindMenu !== undefined || p.clientInfo?.hasNBToFindMenu !== undefined) &&
          p.currMonth?.belowOperatingProfit !== undefined
        ),
      fetchFreshFn: async () => {
        const freshSheets = sheets || (await getSheetsClient());
        const built = await fetchAndBuildPortalHomeAndPerformance(
          freshSheets,
          cleanClientId,
          auth.clientName || clientName,
          { saveToCache: true, bypassCache }
        );
        bundledPerformanceData = built.performanceData;
        return built.payload;
      },
    });

    // If payload came from cache, also attach cached performanceData so the Home Page renders in 1 round-trip
    if (!bundledPerformanceData) {
      const cachedPerf = await getCachedPortalHomeAndPerformance(cleanClientId, { perfOnly: true });
      if (
        cachedPerf?.performanceData &&
        (!Array.isArray(cachedPerf.performanceData.years) ||
          cachedPerf.performanceData.years.length === 0 ||
          cachedPerf.performanceData.years[0]?.nbToFindMeta !== undefined)
      ) {
        bundledPerformanceData = cachedPerf.performanceData;
      }
    }

    const isSysAdmin = Boolean(
      !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin")
    );
    const safePayload = redactPortalPayloadForUser(result.data, sessionUser);
    const safePerformanceData = bundledPerformanceData
      ? redactPortalPerformanceForUser(bundledPerformanceData, sessionUser)
      : null;

    return res.status(200).json({
      success: true,
      ...(auth.clientId ? { clientId: auth.clientId } : {}),
      fromCache: result.fromCache,
      fromMemory: result.fromMemory,
      fromRedis: result.fromRedis,
      staleRevalidating: result.staleRevalidating,
      payload: safePayload && auth.clientId ? { ...safePayload, clientId: auth.clientId } : safePayload,
      ...(isSysAdmin ? { meta: { sheetBridgeMode: result.data?.sheetBridgeMode || auth.sheetBridgeMode || "live" } } : {}),
      ...(safePerformanceData
        ? {
            performanceData: auth.clientId
              ? { ...safePerformanceData, clientId: auth.clientId }
              : safePerformanceData,
          }
        : {}),
      cachedAt: result.cachedAt,
    });
  } catch (err) {
    console.error("❌ /api/portal/payload error:", err);
    return res.status(500).json({ success: false, error: sessionUser?.isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Request failed.") });
  }
}
