import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  installSheetIdBoundary,
} from "../../../services/userPermissions.js";
import { assertClientPortalLive, assertPortalCashOrTaxesAllowed } from "../../../services/setupService.js";
import { resolvePortalCache } from "../../../services/cacheService.js";
import { getSupabaseAdmin, isSupabaseConfigured, isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  buildClientWeeklyCashflow,
  getTodayLondonYmd,
  WEEKLY_CASHFLOW_SCHEMA_V,
} from "../../../services/weeklyCashflowEngine.js";
import { sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ success: false, error: "Method not allowed. Use GET." });
  }

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("portal-cash-weekly", sessionUser.email || getTrustedClientIp(req), 90, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const { clientId = "", clientSheetId = "", clientName = "", bypassCache = "" } = req.query || {};
  const shouldBypass = (bypassCache === "true" || bypassCache === "1") && !sessionUser?.isReadOnly;
  const isAutoRefresh = req.query?.autoRefresh === "true";

  if (!String(clientId || "").trim() && !String(clientSheetId || "").trim() && !String(clientName || "").trim()) {
    return res.status(400).json({ success: false, error: "Missing required workspace identifier." });
  }

  try {
    let sheets = null;
    let auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId,
      clientSheetId,
      clientName,
      sheets,
    });
    if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
      sheets = await getSheetsClient();
      auth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId,
        clientSheetId,
        clientName,
        sheets,
      });
    }
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: isSysAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
      });
    }

    const verifiedClientName = auth.clientName || clientName || "";
    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;
    const featureGate = await assertPortalCashOrTaxesAllowed(sessionUser, {
      clientId: auth.clientId,
      clientName: verifiedClientName,
      feature: "cash",
    });
    if (!featureGate.allowed) {
      return res.status(featureGate.status || 403).json({ success: false, error: featureGate.error });
    }

    const isSeniorUser = Boolean(
      sessionUser.isSenior ||
        sessionUser.role === "Senior (Restricted)" ||
        String(sessionUser.role || "").toLowerCase().includes("senior")
    );

    if (!auth.clientId || !isSupabaseConfigured()) {
      return res.status(200).json({ success: true, data: null });
    }

    const supabase = getSupabaseAdmin();
    const cacheKey = `pulse:portal:cashweekly:${auth.clientSheetId || auth.clientId}:${isSeniorUser ? "senior" : "full"}`;
    const result = await resolvePortalCache({
      cacheKey,
      bypassCache: shouldBypass,
      isAutoRefresh,
      isReadOnly: Boolean(sessionUser?.isReadOnly),
      minBypassAgeMs: isSysAdmin ? 0 : 15000,
      l1TtlSecs: 60,
      redisTtlSecs: 86400,
      isValidPayload: (p) =>
        Boolean(
          p &&
            typeof p === "object" &&
            p._schemaV === WEEKLY_CASHFLOW_SCHEMA_V &&
            p.todayYmd === getTodayLondonYmd()
        ),
      fetchFreshFn: async () =>
        buildClientWeeklyCashflow(supabase, {
          clientId: auth.clientId,
          clientName: verifiedClientName,
          isSeniorUser,
        }),
    });

    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    return res.status(200).json({
      success: true,
      data: result.data ? structuredClone(result.data) : null,
      fromCache: Boolean(result.fromCache),
      staleRevalidating: Boolean(result.staleRevalidating),
      cachedAt: result.cachedAt || null,
    });
  } catch (err) {
    console.error("Error in GET /api/portal/cash-weekly:", err);
    const rawMsg = err?.message || "Failed to load 13-week cashflow forecast.";
    return res.status(500).json({
      success: false,
      error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
