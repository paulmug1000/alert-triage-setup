/**
 * ============================================================================
 * PORTAL COMMISSIONS API: /api/portal/commissions
 * ============================================================================
 * Client Portal endpoint for Job & Retainer Commissions and instalment status.
 *
 * Security & Multi-Tenant Hardening (`AGENTS.md` Rules 13 & 15):
 *   - `resolveLiveSessionUser`
 *   - `assertTrustedOrigin` + `!isReadOnlySession` on mutations
 *   - `checkRateLimit`
 *   - `resolveAuthorizedApiTenant` + `assertClientPortalLive`
 *   - `Senior (Restricted)`: blocked from mutations and full ledger (`403`);
 *     when `mode=job_totals`, returns ONLY aggregate `{ totalUnweightedCommission,
 *     totalEffectiveCommission }` per job via `redactCommissionsPayloadForUser`.
 * ============================================================================
 */

import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { waitUntil } from "@vercel/functions";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  canViewSalariesAndDividends,
  isReadOnlySession,
  resolveAuthorizedApiTenant,
} from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  resolveSupabaseSheetContext,
  flushImmediateAndScheduleBackgroundClientRecomputes,
  markClientRecentDirectEdit,
} from "../../../services/masterEngineService.js";
import { markClientRelationalInputsDirty } from "../../../services/calcEngine/pureRelationalCalcEngine.js";
import { scheduleOrRunInteractivePureRecalc } from "../../../services/deferredCommitAndRecalcCoordinator.js";
import { invalidatePmaClientCache, resolvePortalCache } from "../../../services/cacheService.js";
import { clearPortalFeatureFlagsMemoryCache } from "../../../services/portalDataService.js";
import { logPulseActivity } from "../../../services/pulseLogger.js";
import {
  deleteClientJobCommission,
  loadClientCommissionsPayload,
  loadClientJobCommissionTotalsMap,
  overrideClientCommissionInstalments,
  redactCommissionsPayloadForUser,
  upsertClientJobCommission,
} from "../../../services/commissionsService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

  const method = String(req.method || "GET").toUpperCase();
  if (!["GET", "POST", "DELETE"].includes(method)) {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  if (method !== "GET" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }

  installSheetIdBoundary(req, res, sessionUser);
  if (method !== "GET" && isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot modify commissions." });
  }

  const rl = await checkRateLimit("portal-commissions", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const reqClientId = String(req.query.clientId || body.clientId || "").trim();
  const rawClientSheetId = String(req.query.clientSheetId || body.clientSheetId || "").trim();
  const clientName = String(req.query.clientName || body.clientName || "").trim();

  if (!reqClientId && !rawClientSheetId) {
    return res.status(400).json({ success: false, error: "clientId is required" });
  }

  let auth = await resolveAuthorizedApiTenant(sessionUser, {
    clientId: reqClientId,
    clientSheetId: rawClientSheetId,
    clientName,
    sheets: null,
  });
  if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
    const sheets = await getSheetsClient();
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
  const resolvedClientName = auth.clientName || clientName;
  const liveGate = await assertClientPortalLive(sessionUser, resolvedClientName, res);
  if (!liveGate.allowed) return;

  let resolvedClientUuid = auth.clientId || "";
  if (!resolvedClientUuid) {
    const sbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: clientSheetId,
      clientName: resolvedClientName,
    });
    resolvedClientUuid = sbCtx?.clientId || "";
  }
  if (!resolvedClientUuid) {
    return res.status(404).json({ success: false, error: "Client record not found." });
  }

  const bypassCache =
    (req.query.bypassCache === "true" || body.bypassCache === true) && !isReadOnlySession(sessionUser);
  const isAutoRefresh = req.query.autoRefresh === "true";
  const commCachePrefix = `pulse:portal:commissions:${clientSheetId || resolvedClientUuid}`;

  const canViewDetails = canViewSalariesAndDividends(sessionUser);
  if (!canViewDetails) {
    if (method !== "GET" || String(req.query.mode || "").trim() !== "job_totals") {
      return res.status(403).json({
        success: false,
        error: "Detailed commissions are restricted for your role.",
      });
    }
    try {
      const result = await resolvePortalCache({
        cacheKey: `${commCachePrefix}:totals`,
        bypassCache,
        isAutoRefresh,
        isReadOnly: isReadOnlySession(sessionUser),
        minBypassAgeMs: 15000,
        l1TtlSecs: 60,
        redisTtlSecs: 86400,
        isValidPayload: (p) => Boolean(p && typeof p === "object"),
        fetchFreshFn: async () => loadClientJobCommissionTotalsMap({ clientId: resolvedClientUuid }),
      });
      return res.status(200).json({
        success: true,
        ...redactCommissionsPayloadForUser(result.data, sessionUser),
        fromCache: Boolean(result.fromCache),
        staleRevalidating: Boolean(result.staleRevalidating),
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: sanitizeSpreadsheetTerms(err.message || "Failed to load commission totals."),
      });
    }
  }

  if (method === "GET") {
    try {
      if (String(req.query.mode || "").trim() === "job_totals") {
        const result = await resolvePortalCache({
          cacheKey: `${commCachePrefix}:totals`,
          bypassCache,
          isAutoRefresh,
          isReadOnly: isReadOnlySession(sessionUser),
          minBypassAgeMs: sessionUser?.isAdmin ? 0 : 15000,
          l1TtlSecs: 60,
          redisTtlSecs: 86400,
          isValidPayload: (p) => Boolean(p && typeof p === "object"),
          fetchFreshFn: async () => loadClientJobCommissionTotalsMap({ clientId: resolvedClientUuid }),
        });
        return res.status(200).json({
          success: true,
          ...redactCommissionsPayloadForUser(result.data, sessionUser),
          fromCache: Boolean(result.fromCache),
          staleRevalidating: Boolean(result.staleRevalidating),
        });
      }
      const result = await resolvePortalCache({
        cacheKey: `${commCachePrefix}:full`,
        bypassCache,
        isAutoRefresh,
        isReadOnly: isReadOnlySession(sessionUser),
        minBypassAgeMs: sessionUser?.isAdmin ? 0 : 15000,
        l1TtlSecs: 60,
        redisTtlSecs: 86400,
        isValidPayload: (p) => Boolean(p && typeof p === "object" && Array.isArray(p.agreements)),
        fetchFreshFn: async () =>
          loadClientCommissionsPayload({
            clientId: resolvedClientUuid,
            clientName: resolvedClientName,
          }),
      });
      return res.status(200).json({
        success: true,
        ...redactCommissionsPayloadForUser(result.data, sessionUser),
        fromCache: Boolean(result.fromCache),
        staleRevalidating: Boolean(result.staleRevalidating),
      });
    } catch (err) {
      console.error("Error in GET /api/portal/commissions:", err);
      return res.status(Number(err?.statusCode) || 500).json({
        success: false,
        error: sessionUser?.isAdmin
          ? (err.message || "Failed to load commissions")
          : sanitizeSpreadsheetTerms(err.message || "Failed to load commissions"),
      });
    }
  }

  const action =
    method === "DELETE"
      ? "delete_commission"
      : String(body.action || "upsert_commission").trim();

  let actionRes = null;
  let logAction = "Commission Updated";
  try {
    if (action === "delete_commission") {
      const commissionId = String(body.commissionId || body.id || req.query.commissionId || req.query.id || "").trim();
      actionRes = await deleteClientJobCommission({
        clientId: resolvedClientUuid,
        clientName: resolvedClientName,
        commissionId,
      });
      logAction = "Commission Deleted";
    } else if (action === "override_instalments") {
      actionRes = await overrideClientCommissionInstalments({
        clientId: resolvedClientUuid,
        clientName: resolvedClientName,
        overrides: body.overrides,
        payrollSplitMonthYm: body.payrollSplitMonthYm || "",
      });
      logAction = "Commission Instalments Updated";
    } else if (action === "upsert_commission") {
      actionRes = await upsertClientJobCommission({
        clientId: resolvedClientUuid,
        clientName: resolvedClientName,
        payload: body.commission || body,
        userEmail: sessionUser.email || "",
      });
      logAction = body?.commission?.id || body?.id ? "Commission Updated" : "Commission Added";
    } else {
      return res.status(400).json({ success: false, error: `Unsupported action: ${action}` });
    }

    const commDirtyDomains = actionRes?.syncRes?.dirtyDomains || actionRes?.dirtyDomains || [];
    const hasSyncRes = Boolean(actionRes?.syncRes);
    const shouldRecalc = !hasSyncRes || commDirtyDomains.length > 0;
    const commScopes = ["commissions", "salaries", "outgoings", "cash", "views"];
    const scheduleBridge_ = () => {
      if (!resolvedClientName || !Array.isArray(commDirtyDomains) || commDirtyDomains.length === 0) return;
      const bridgeTabs = [];
      if (commDirtyDomains.includes("salaries")) bridgeTabs.push("Salaries");
      if (commDirtyDomains.includes("outgoings")) bridgeTabs.push("Outgoings", "OutgNotes");
      if (commDirtyDomains.includes("cash")) bridgeTabs.push("Cash");
      if (bridgeTabs.length > 0) {
        const bridgePromise = import("../../../services/clientSheetBridgeService.js")
          .then(({ scheduleOutboundSheetBridgeSync }) =>
            scheduleOutboundSheetBridgeSync(resolvedClientName, bridgeTabs)
          )
          .catch(() => {});
        try {
          waitUntil(bridgePromise);
        } catch {}
      }
    };
    try {
      if (shouldRecalc) {
        await markClientRelationalInputsDirty(resolvedClientUuid);
        const effDomains = commDirtyDomains.length > 0 ? commDirtyDomains : ["confirmed", "pipeline", "salaries", "outgoings"];
        await scheduleOrRunInteractivePureRecalc({
          clientId: resolvedClientUuid,
          clientName: resolvedClientName,
          dirtyDomains: effDomains,
          awaitRecalc: !hasSyncRes,
          skipCommissionsSync: hasSyncRes,
          onPersisted: () => {
            scheduleBridge_();
            return invalidatePmaClientCache(clientSheetId || resolvedClientUuid, null, commScopes).catch(() => {});
          },
        });
      }
    } finally {
      await invalidatePmaClientCache(clientSheetId || resolvedClientUuid, null, commScopes).catch(() => {});
      clearPortalFeatureFlagsMemoryCache(resolvedClientUuid);
      if (clientSheetId) clearPortalFeatureFlagsMemoryCache(clientSheetId);
    }
    const [payload] = await Promise.all([
      loadClientCommissionsPayload({
        clientId: resolvedClientUuid,
        clientName: resolvedClientName,
      }),
      resolvedClientName ? markClientRecentDirectEdit(resolvedClientName).catch(() => {}) : Promise.resolve(),
    ]);

    scheduleBridge_();

    logPulseActivity(null, {
      clientName: resolvedClientName,
      category: "COMMISSIONS",
      action: logAction,
      summary: `${logAction} in Pulse Portal`,
      details: { clientId: resolvedClientUuid, action },
      user: sessionUser.email || sessionUser.name || "Portal User",
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      result: actionRes,
      ...redactCommissionsPayloadForUser(payload, sessionUser),
    });
  } catch (err) {
    console.error("Error in /api/portal/commissions:", err);
    return res.status(Number(err?.statusCode) || 400).json({
      success: false,
      error: sessionUser?.isAdmin
        ? (err.message || "Failed to update commissions")
        : sanitizeSpreadsheetTerms(err.message || "Failed to update commissions"),
    });
  } finally {
    await flushImmediateAndScheduleBackgroundClientRecomputes(null, resolvedClientName || clientSheetId).catch(() => {});
  }
}
