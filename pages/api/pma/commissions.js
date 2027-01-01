/**
 * ============================================================================
 * PMA COMMISSIONS API: /api/pma/commissions
 * ============================================================================
 * Pure-relational PMA endpoint for Job & Retainer Commissions, instalment
 * schedule overrides, client commission defaults, and CRM payee aliases.
 *
 * Security & Multi-Tenant Hardening (`AGENTS.md` Rules 13 & 15):
 *   - `resolveLiveSessionUser` + `canAccessPma`
 *   - `installSheetIdBoundary`
 *   - `assertTrustedOrigin` + `!isReadOnlySession` + Admin/ClientManager on mutations
 *   - `checkRateLimit`
 *   - `assertSetupClientSheetBinding`
 *   - Zero `sheetsClient` / `googleapis` imports
 * ============================================================================
 */

import { waitUntil } from "@vercel/functions";
import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import {
  deleteClientCommissionPayeeAlias,
  deleteClientJobCommission,
  loadClientCommissionsPayload,
  overrideClientCommissionInstalments,
  redactCommissionsPayloadForUser,
  saveClientCommissionsSettings,
  upsertClientCommissionPayeeAlias,
  upsertClientJobCommission,
} from "../../../services/commissionsService.js";
import { markClientRelationalInputsDirty } from "../../../services/calcEngine/pureRelationalCalcEngine.js";
import { scheduleOrRunInteractivePureRecalc } from "../../../services/deferredCommitAndRecalcCoordinator.js";
import {
  flushImmediateAndScheduleBackgroundClientRecomputes,
  markClientRecentDirectEdit,
} from "../../../services/masterEngineService.js";
import { getClients } from "../../../services/workspaces.js";
import { assertSetupClientSheetBinding, canAccessPma, isReadOnlySession } from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { logPmaActivity } from "../../../services/pmaLogger.js";
import { invalidatePmaClientCache, resolvePortalCache } from "../../../services/cacheService.js";
import { clearPortalFeatureFlagsMemoryCache } from "../../../services/portalDataService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }
  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access restricted to Pulse Portal" });
  }

  installSheetIdBoundary(req, res, sessionUser);

  if (req.method === "GET") {
    const rl = await checkRateLimit("pma-view", sessionUser.email || getTrustedClientIp(req), 120, 60);
    if (!rl.allowed) {
      return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
    }

    let { clientId = "", clientName = "", clientSheetId = "" } = req.query;
    if (!clientId && !clientSheetId && clientName) {
      try {
        const all = await getClients();
        const match = all.find((c) => c.clientName?.toLowerCase() === String(clientName).toLowerCase().trim());
        if (match) clientId = match.clientId || match.id || "";
      } catch { }
    }
    if (!clientId && !clientSheetId) {
      return res.status(400).json({ success: false, error: "Missing required clientId parameter." });
    }

    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId,
      clientName,
      clientSheetId,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({
        success: false,
        error: sessionUser.isAdmin ? (bindAuth.error || "Access denied to this client.") : "Access denied to this client.",
      });
    }

    try {
      const resolvedId = bindAuth.clientId || clientId;
      const resolvedName = bindAuth.clientName || clientName;
      const bypassCache = req.query.bypassCache === "true" && !isReadOnlySession(sessionUser);
      const isAutoRefresh = req.query.autoRefresh === "true";
      const result = await resolvePortalCache({
        cacheKey: `pulse:portal:commissions:${bindAuth.clientSheetId || resolvedId}:full`,
        bypassCache,
        isAutoRefresh,
        isReadOnly: isReadOnlySession(sessionUser),
        minBypassAgeMs: sessionUser.isAdmin ? 0 : 15000,
        l1TtlSecs: 60,
        redisTtlSecs: 86400,
        isValidPayload: (p) => Boolean(p && typeof p === "object" && Array.isArray(p.agreements)),
        fetchFreshFn: async () =>
          loadClientCommissionsPayload({
            clientId: resolvedId,
            clientName: resolvedName,
          }),
      });
      return res.status(200).json({
        success: true,
        ...redactCommissionsPayloadForUser(result.data, sessionUser),
        fromCache: Boolean(result.fromCache),
        staleRevalidating: Boolean(result.staleRevalidating),
      });
    } catch (err) {
      console.error("Error in GET /api/pma/commissions:", err);
      return res.status(Number(err?.statusCode) || 500).json({
        success: false,
        error: sessionUser.isAdmin
          ? (err.message || "Failed to load commissions")
          : sanitizeSpreadsheetTerms(err.message || "Failed to load commissions"),
      });
    }
  }

  if (req.method !== "POST" && req.method !== "DELETE") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  if (!assertTrustedOrigin(req, res)) return;
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot modify commissions." });
  }
  const canEdit = Boolean(
    !isReadOnlySession(sessionUser) &&
    (sessionUser.isAdmin || sessionUser.role === "Admin" || sessionUser.role === "ClientManager")
  );
  if (!canEdit) {
    return res.status(403).json({
      success: false,
      error: "Only administrators and client managers can manage commissions.",
    });
  }

  const rl = await checkRateLimit("pma-edit", sessionUser.email || getTrustedClientIp(req), 60, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  let clientId = String(body.clientId || req.query.clientId || "").trim();
  let clientName = String(body.clientName || req.query.clientName || "").trim();
  let clientSheetId = String(body.clientSheetId || req.query.clientSheetId || "").trim();

  if (!clientId && !clientSheetId && clientName) {
    try {
      const all = await getClients();
      const match = all.find((c) => c.clientName?.toLowerCase() === clientName.toLowerCase().trim());
      if (match) clientId = match.clientId || match.id || "";
    } catch { }
  }
  if (!clientId && !clientSheetId) {
    return res.status(400).json({ success: false, error: "Missing required clientId parameter." });
  }

  const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
    clientId,
    clientName,
    clientSheetId,
  });
  if (!bindAuth.authorized) {
    return res.status(bindAuth.status || 403).json({
      success: false,
      error: sessionUser.isAdmin ? (bindAuth.error || "Access denied to this client.") : "Access denied to this client.",
    });
  }
  clientId = bindAuth.clientId || clientId;
  clientName = bindAuth.clientName || clientName;
  clientSheetId = clientSheetId || bindAuth.clientSheetId;

  const action =
    req.method === "DELETE"
      ? String(body.action || req.query.action || (req.query.aliasId || body.aliasId ? "delete_alias" : "delete_commission")).trim()
      : String(body.action || "upsert_commission").trim();

  let actionRes = null;
  let logActionLabel = "Commissions Updated";
  let logSummary = `Updated commissions for ${clientName || clientId}`;

  try {
    if (action === "delete_commission") {
      const commissionId = String(body.commissionId || body.id || req.query.commissionId || req.query.id || "").trim();
      actionRes = await deleteClientJobCommission({ clientId, clientName, commissionId });
      logActionLabel = "Commission Deleted";
      logSummary = `Deleted commission agreement ${commissionId} for ${clientName || clientId}`;
    } else if (action === "override_instalments") {
      actionRes = await overrideClientCommissionInstalments({
        clientId,
        clientName,
        overrides: body.overrides,
        payrollSplitMonthYm: body.payrollSplitMonthYm || "",
      });
      logActionLabel = "Commission Instalments Updated";
      logSummary = `Updated ${actionRes.updatedCount} commission instalment(s) for ${clientName || clientId}`;
    } else if (action === "save_settings") {
      actionRes = await saveClientCommissionsSettings({
        clientId,
        clientName,
        settings: body.settings || body,
      });
      logActionLabel = "Commission Settings Saved";
      logSummary = `Saved commission defaults for ${clientName || clientId}`;
    } else if (action === "upsert_alias") {
      actionRes = await upsertClientCommissionPayeeAlias({
        clientId,
        clientName,
        aliasRaw: body.aliasRaw,
        payeeType: body.payeeType,
        employeeId: body.employeeId,
        outgoingItemId: body.outgoingItemId,
        expenseItemId: body.expenseItemId || null,
        externalPayeeName: body.externalPayeeName || "",
        costType: body.costType || "",
        newContractorName: body.newContractorName,
        newContractorVat: body.newContractorVat,
        newContractorDeliveryPct: body.newContractorDeliveryPct,
        newContractorCategory: body.newContractorCategory,
        userEmail: sessionUser.email || "",
      });
      logActionLabel = "Commission Alias Linked";
      logSummary = `Linked CRM commission payee alias '${body.aliasRaw || ""}' for ${clientName || clientId}`;
    } else if (action === "delete_alias") {
      const aliasId = String(body.aliasId || req.query.aliasId || "").trim();
      actionRes = await deleteClientCommissionPayeeAlias({ clientId, aliasId });
      logActionLabel = "Commission Alias Deleted";
      logSummary = `Removed commission payee alias ${aliasId} for ${clientName || clientId}`;
    } else if (action === "upsert_commission") {
      actionRes = await upsertClientJobCommission({
        clientId,
        clientName,
        payload: body.commission || body,
        userEmail: sessionUser.email || "",
      });
      logActionLabel = body?.commission?.id || body?.id ? "Commission Updated" : "Commission Added";
      logSummary = `${logActionLabel} for ${clientName || clientId}`;
    } else {
      return res.status(400).json({ success: false, error: `Unsupported action: ${action}` });
    }

    const commDirtyDomains = actionRes?.syncRes?.dirtyDomains || actionRes?.dirtyDomains || [];
    const hasSyncRes = Boolean(actionRes?.syncRes);
    const shouldRecalc = !hasSyncRes || commDirtyDomains.length > 0;
    const cacheScopes = [
      "commissions",
      "salaries",
      "outgoings",
      "cash",
      "views",
      ...(action === "save_settings" ? ["jobs", "retainers"] : []),
    ];
    const scheduleBridge_ = () => {
      if (!clientName || !Array.isArray(commDirtyDomains) || commDirtyDomains.length === 0) return;
      const bridgeTabs = [];
      if (commDirtyDomains.includes("salaries")) bridgeTabs.push("Salaries");
      if (commDirtyDomains.includes("outgoings")) bridgeTabs.push("Outgoings", "OutgNotes");
      if (commDirtyDomains.includes("cash")) bridgeTabs.push("Cash");
      if (bridgeTabs.length > 0) {
        const bridgePromise = import("../../../services/clientSheetBridgeService.js")
          .then(({ scheduleOutboundSheetBridgeSync }) => scheduleOutboundSheetBridgeSync(clientName, bridgeTabs))
          .catch(() => {});
        try {
          waitUntil(bridgePromise);
        } catch {}
      }
    };
    try {
      if (shouldRecalc) {
        await markClientRelationalInputsDirty(clientId);
        const effDomains = commDirtyDomains.length > 0 ? commDirtyDomains : ["confirmed", "pipeline", "salaries", "outgoings"];
        await scheduleOrRunInteractivePureRecalc({
          clientId,
          clientName,
          dirtyDomains: effDomains,
          awaitRecalc: !hasSyncRes,
          skipCommissionsSync: hasSyncRes,
          onPersisted: () => {
            scheduleBridge_();
            return invalidatePmaClientCache(clientSheetId || clientId, null, cacheScopes).catch(() => {});
          },
        });
      }
    } finally {
      await invalidatePmaClientCache(clientSheetId || clientId, null, cacheScopes).catch(() => {});
      clearPortalFeatureFlagsMemoryCache(clientId);
      if (clientSheetId) clearPortalFeatureFlagsMemoryCache(clientSheetId);
    }
    const [payload] = await Promise.all([
      loadClientCommissionsPayload({ clientId, clientName }),
      clientName ? markClientRecentDirectEdit(clientName).catch(() => {}) : Promise.resolve(),
    ]);

    scheduleBridge_();

    logPmaActivity({
      clientName,
      category: "COMMISSIONS",
      action: logActionLabel,
      summary: logSummary,
      details: { clientId, action },
      userEmail: sessionUser.email || "",
      user: sessionUser.name || sessionUser.email || "PMA User",
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      result: actionRes,
      ...redactCommissionsPayloadForUser(payload, sessionUser),
    });
  } catch (err) {
    console.error("Error in /api/pma/commissions:", err);
    return res.status(Number(err?.statusCode) || 400).json({
      success: false,
      error: sessionUser.isAdmin
        ? (err.message || "Failed to update commissions")
        : sanitizeSpreadsheetTerms(err.message || "Failed to update commissions"),
    });
  } finally {
    if (clientName) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(null, clientName).catch(() => {});
    }
  }
}
