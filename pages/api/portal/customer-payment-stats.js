import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  isReadOnlySession,
  installSheetIdBoundary,
} from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { invalidatePmaClientCache } from "../../../services/cacheService.js";
import { getSupabaseAdmin, isSupabaseConfigured, isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  loadClientCustomerPaymentStats,
  invalidateCustomerPaymentStatsCache,
} from "../../../services/customerPaymentStatsService.js";
import { loadTenantKeyInfo, upsertTenantKeyInfo } from "../../../services/tenantKeyInfoService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const canManageSetting = Boolean(
    !isReadOnlySession(sessionUser) &&
      (sessionUser.isAdmin || sessionUser.role === "Admin" || sessionUser.role === "ClientManager")
  );

  const rl = await checkRateLimit("portal-customer-pay-stats", sessionUser.email || getTrustedClientIp(req), 90, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  if (req.method === "GET") {
    const { clientId = "", clientSheetId = "", clientName = "", bypassCache = "" } = req.query || {};
    if (!String(clientId || "").trim() && !String(clientSheetId || "").trim() && !String(clientName || "").trim()) {
      return res.status(400).json({ success: false, error: "Missing required workspace identifier." });
    }
    try {
      let sheets = null;
      let auth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId,
        clientSheetId,
        clientName,
        sheets: null,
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
      const verifiedName = auth.clientName || clientName || "";
      const liveGate = await assertClientPortalLive(sessionUser, verifiedName, res);
      if (!liveGate.allowed) return;

      if (!auth.clientId || !isSupabaseConfigured()) {
        return res.status(200).json({
          success: true,
          statsByCustomer: {},
          defaultDaysToPay: 30,
          useHistoricalCustomerDaysOnPlaceholders: false,
        });
      }

      const supabase = getSupabaseAdmin();
      const [statsByCustomer, tki] = await Promise.all([
        loadClientCustomerPaymentStats(supabase, {
          clientId: auth.clientId,
          bypassCache: bypassCache === "true" || bypassCache === "1",
        }).catch(() => ({})),
        loadTenantKeyInfo(auth.clientId, { supabase }).catch(() => null),
      ]);

      return res.status(200).json({
        success: true,
        statsByCustomer: statsByCustomer || {},
        defaultDaysToPay: Number.isFinite(Number(tki?.default_days_to_pay)) ? Number(tki.default_days_to_pay) : 30,
        useHistoricalCustomerDaysOnPlaceholders: Boolean(
          tki?.key_info_extra?.useHistoricalCustomerDaysOnPlaceholders === true
        ),
      });
    } catch (err) {
      console.error("Error in GET /api/portal/customer-payment-stats:", err);
      const rawMsg = err?.message || "Failed to load customer payment history.";
      return res.status(500).json({
        success: false,
        error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
      });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({
        success: false,
        error: "Pulse is read-only when logged in with a one-time password.",
      });
    }
    if (!canManageSetting) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: Only admins and client managers can update this setting.",
      });
    }

    const {
      clientId = "",
      clientSheetId = "",
      clientName = "",
      useHistoricalCustomerDaysOnPlaceholders,
    } = req.body || {};

    if (!String(clientId || "").trim() && !String(clientSheetId || "").trim() && !String(clientName || "").trim()) {
      return res.status(400).json({ success: false, error: "Missing required workspace identifier." });
    }
    if (typeof useHistoricalCustomerDaysOnPlaceholders !== "boolean") {
      return res.status(400).json({
        success: false,
        error: "useHistoricalCustomerDaysOnPlaceholders must be a boolean.",
      });
    }

    try {
      let sheets = null;
      let auth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId,
        clientSheetId,
        clientName,
        sheets: null,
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
      const verifiedName = auth.clientName || clientName || "";
      const liveGate = await assertClientPortalLive(sessionUser, verifiedName, res);
      if (!liveGate.allowed) return;

      const supabase = getSupabaseAdmin();
      const existing = await loadTenantKeyInfo(auth.clientId, { supabase });
      const nextExtra = {
        ...(existing?.key_info_extra && typeof existing.key_info_extra === "object"
          ? existing.key_info_extra
          : {}),
        useHistoricalCustomerDaysOnPlaceholders,
      };
      const upRes = await upsertTenantKeyInfo(
        { clientId: auth.clientId, clientName: verifiedName },
        { key_info_extra: nextExtra },
        { supabase }
      );
      if (!upRes?.ok) {
        throw new Error(upRes?.reason || "Failed to persist payment history setting.");
      }
      invalidateCustomerPaymentStatsCache(auth.clientId);
      await invalidatePmaClientCache(auth.clientSheetId || auth.clientId, null, ["cash", "views"]).catch(() => {});

      return res.status(200).json({
        success: true,
        useHistoricalCustomerDaysOnPlaceholders,
      });
    } catch (err) {
      console.error("Error in POST /api/portal/customer-payment-stats:", err);
      const rawMsg = err?.message || "Failed to update payment history setting.";
      return res.status(500).json({
        success: false,
        error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
      });
    }
  }

  return res.status(405).json({ success: false, error: "Method not allowed. Use GET or POST." });
}
