/**
 * ============================================================================
 * FREEAGENT DISCONNECT ROUTE: /api/integrations/freeagent/disconnect
 * ============================================================================
 *
 * Disconnects a client's FreeAgent integration by purging encrypted tokens
 * from the Central Vault and clearing `freeagentSubdomain` in Supabase.
 * (FreeAgent API v2 does not expose a separate RFC 7009 revocation endpoint.)
 */

import { deleteIntegrationTokens } from "../../../../services/vaultService.js";
import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../../services/authService.js";
import { getSheetsClient } from "../../../../services/sheetsClient.js";
import {
  isUserAuthorizedForClient,
  isReadOnlySession,
  assertSetupClientSheetBinding,
  matchesClientName,
  canAccessPma,
} from "../../../../services/userPermissions.js";
import { canUserDisconnectClientIntegration } from "../../../../services/setupService.js";
import { assertTrustedOrigin } from "../../../../utils/helpers.js";
import { resolveSupabaseSheetContext } from "../../../../services/masterEngineService.js";
import { persistMasterAccountingOrgIdDirect } from "../../../../services/tenantKeyInfoService.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const rl = await checkRateLimit("int-disconnect", getTrustedClientIp(req), 30, 60);
  if (!rl.allowed) {
    return res.status(429).json({ error: "Too many requests. Please slow down." });
  }

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ error: "Active session required." });
  }

  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ error: "Read-only session cannot disconnect integrations." });
  }
  if (sessionUser.role === "Senior (Restricted)" || sessionUser.isSenior) {
    return res.status(403).json({ error: "Forbidden: Senior (Restricted) users cannot disconnect integrations." });
  }

  const { clientId: rawClientId = "", clientKey, clientName, masterSheetId: rawMasterSheetId } = req.body || {};
  const reqClientId = String(rawClientId || "").trim();

  if (!reqClientId && !clientKey && !rawMasterSheetId && !clientName) {
    return res.status(400).json({ error: "Missing required clientId, clientKey, clientName, or masterSheetId parameter." });
  }

  if (clientKey && clientName && !matchesClientName(clientKey, clientName)) {
    return res.status(403).json({ error: "Access denied: Mismatched clientKey and clientName." });
  }

  let targetClient = clientName || clientKey || "";
  let masterSheetId = rawMasterSheetId || "";

  if (!sessionUser.isAdmin) {
    if (targetClient && !isUserAuthorizedForClient(sessionUser, targetClient)) {
      return res.status(403).json({ error: "Access denied to this client." });
    }
    if (clientKey && !isUserAuthorizedForClient(sessionUser, clientKey)) {
      return res.status(403).json({ error: "Access denied to this client." });
    }
  }
  if (reqClientId || masterSheetId) {
    const sheets = await getSheetsClient();
    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId: reqClientId,
      clientName: targetClient,
      masterSheetId,
      sheets,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({ error: "Access denied to this client." });
    }
    targetClient = bindAuth.clientName || targetClient;
    masterSheetId = masterSheetId || bindAuth.masterSheetId || "";
  }

  if (!canAccessPma(sessionUser)) {
    const allowedDisconnect = await canUserDisconnectClientIntegration(sessionUser, {
      clientId: reqClientId,
      clientName: targetClient,
      tool: "freeagent",
    });
    if (!allowedDisconnect) {
      return res.status(403).json({ error: "Forbidden: Only PMA staff or self-serve workspace owners can disconnect this integration." });
    }
  }

  try {
    await deleteIntegrationTokens({
      clientKey: targetClient,
      masterSheetId,
      tool: "freeagent",
    });

    const sbCtx = await resolveSupabaseSheetContext({
      clientName: targetClient,
      spreadsheetId: masterSheetId,
    }).catch(() => null);
    if (sbCtx?.clientId) {
      await persistMasterAccountingOrgIdDirect(sbCtx, { freeagentSubdomain: "" }).catch(() => {});
    }

    return res.status(200).json({
      success: true,
      message: "FreeAgent integration disconnected successfully.",
    });
  } catch (err) {
    console.error("FreeAgent disconnect error:", err);
    return res.status(500).json({
      error: sessionUser?.isAdmin
        ? (err.message || "Failed to disconnect FreeAgent integration.")
        : "Failed to disconnect FreeAgent integration.",
    });
  }
}
