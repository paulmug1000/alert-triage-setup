import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { resolveAuthorizedApiTenant } from "../../../services/userPermissions.js";
import { canUserSelfManageAccountingOnWorkspace } from "../../../services/workspaceMembershipService.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { resolvePortalCache } from "../../../services/cacheService.js";
import { buildPortalInvoicesPayload } from "../../../services/portalInvoicesService.js";
import { compactPortalInvoicesForWire } from "../../../utils/portalPayloadCompact.js";
import { assertTrustedOrigin, getTodayLocalIsoDate, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

const INVOICES_CACHE_TTL_SECS = 60;
const INVOICES_REDIS_TTL_SECS = 86400;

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
  const rl = await checkRateLimit("portal-invoices", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please wait a moment and try again.",
    });
  }

  const reqClientId = String(req.query.clientId || req.body?.clientId || "").trim();
  const rawClientSheetId = String(req.query.clientSheetId || req.body?.clientSheetId || "").trim();
  const clientName = String(req.query.clientName || req.body?.clientName || "").trim();
  const bypassCache = (req.query.bypassCache === "true" || req.body?.bypassCache === true) && !sessionUser.isReadOnly;
  const isAutoRefresh = req.query.autoRefresh === "true" || req.body?.autoRefresh === true;

  if (!reqClientId && !rawClientSheetId) {
    return res.status(400).json({ success: false, error: "clientId is required" });
  }

  let sheets = null;
  let auth = await resolveAuthorizedApiTenant(sessionUser, {
    clientId: reqClientId,
    clientSheetId: rawClientSheetId,
    clientName,
    sheets: null,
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

  const clientSheetId = auth.clientSheetId;
  const verifiedClientName = auth.clientName || clientName;
  const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
  if (!liveGate.allowed) return;

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

  const cacheKey = `pulse:portal:invoices:${clientSheetId}`;

  try {
    const result = await resolvePortalCache({
      cacheKey,
      bypassCache,
      isAutoRefresh,
      isReadOnly: Boolean(sessionUser.isReadOnly),
      l1TtlSecs: INVOICES_CACHE_TTL_SECS,
      redisTtlSecs: INVOICES_REDIS_TTL_SECS,
      isValidPayload: (p) =>
        Boolean(p && p._schemaV === 6 && p.todayYmd === getTodayLocalIsoDate() && Array.isArray(p.invoices)),
      fetchFreshFn: () =>
        buildPortalInvoicesPayload({
          sheets,
          clientSheetId,
          clientName: verifiedClientName,
        }),
    });

    const canManageIgnored = await canUserSelfManageAccountingOnWorkspace(sessionUser, {
      clientId: auth.clientId || reqClientId,
      clientName: verifiedClientName,
    });
    const responseData = canManageIgnored
      ? result.data
      : { ...result.data, ignoredItems: [], learnedMatchingBundle: { enabled: false, rows: [] } };
    const omitJobsById = req.query.omitJobsMap === "1" || req.body?.omitJobsMap === true;

    return res.status(200).json({
      success: true,
      ...(auth.clientId ? { clientId: auth.clientId } : {}),
      fromCache: result.fromCache,
      fromMemory: result.fromMemory,
      fromRedis: result.fromRedis,
      staleRevalidating: result.staleRevalidating,
      data: compactPortalInvoicesForWire(responseData, { omitJobsById }),
      cachedAt: result.cachedAt,
    });
  } catch (err) {
    console.error("❌ /api/portal/invoices error:", err);
    return res.status(500).json({
      success: false,
      error: sessionUser?.isAdmin
        ? (err?.message || "Failed to load invoices.")
        : sanitizeSpreadsheetTerms(err?.message || "Failed to load invoices."),
    });
  }
}
