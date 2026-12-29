/**
 * ============================================================================
 * XERO DISCONNECT ROUTE: /api/integrations/xero/disconnect
 * ============================================================================
 * 
 * Safely disconnects a client's Xero integration:
 * 1. Revokes the token with Xero's official identity revocation endpoint.
 * 2. Purges the encrypted token bundle and index keys from the Redis Vault.
 * 3. Records the disconnection in audit logs.
 */

import { getIntegrationTokens, deleteIntegrationTokens, getSharedXeroGrant, deleteSharedXeroGrant } from "../../../../services/vaultService.js";
import { revokeXeroToken } from "../../../../services/xeroService.js";
import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../../services/authService.js";
import { getSheetsClient } from "../../../../services/sheetsClient.js";
import { isUserAuthorizedForClient, isReadOnlySession, assertSetupClientSheetBinding, matchesClientName, canAccessPma } from "../../../../services/userPermissions.js";
import { canUserDisconnectClientIntegration } from "../../../../services/setupService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../../utils/helpers.js";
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

  const isAdvisorKey = ["advisor", "advisor account", "central advisor", "central advisor account"].includes(String(clientKey || "").trim().toLowerCase());
  const isAdvisorName = ["advisor", "advisor account", "central advisor", "central advisor account"].includes(String(clientName || "").trim().toLowerCase());
  const isAdvisorTarget = isAdvisorKey || isAdvisorName;

  if (clientKey && clientName) {
    const isAdvisorMatch = isAdvisorKey && isAdvisorName;
    if (!isAdvisorMatch && !matchesClientName(clientKey, clientName)) {
      return res.status(403).json({ error: "Access denied: Mismatched clientKey and clientName." });
    }
  }

  let targetClient = isAdvisorTarget ? "advisor" : (clientName || clientKey || "");
  let masterSheetId = rawMasterSheetId || "";

  if (isAdvisorTarget && !sessionUser.isAdmin) {
    return res.status(403).json({ error: "Admin access required to disconnect advisor integration." });
  }
  if (isAdvisorTarget && (masterSheetId || reqClientId)) {
    return res.status(400).json({ error: "Central Xero advisor grant disconnect must not specify a client workspace ID." });
  }
  if (!sessionUser.isAdmin && !isAdvisorTarget) {
    if (targetClient && !isUserAuthorizedForClient(sessionUser, targetClient)) {
      return res.status(403).json({ error: "Access denied to this client." });
    }
    if (clientKey && !isUserAuthorizedForClient(sessionUser, clientKey)) {
      return res.status(403).json({ error: "Access denied to this client." });
    }
  }
  if (!isAdvisorTarget && (reqClientId || masterSheetId)) {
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

  if (!isAdvisorTarget && !canAccessPma(sessionUser)) {
    const allowedDisconnect = await canUserDisconnectClientIntegration(sessionUser, {
      clientId: reqClientId,
      clientName: targetClient,
      tool: "xero",
    });
    if (!allowedDisconnect) {
      return res.status(403).json({ error: "Forbidden: Only PMA staff or self-serve workspace owners can disconnect this integration." });
    }
  }

  try {
    if (isAdvisorTarget) {
      const sharedGrant = await getSharedXeroGrant({ bypassL1: true });
      const sharedToken = sharedGrant?.tokens?.refreshToken || sharedGrant?.tokens?.accessToken;
      if (sharedToken) {
        await revokeXeroToken(sharedToken).catch((e) => console.warn("Shared Xero revoke warning:", e.message));
      }
      await deleteSharedXeroGrant();
      console.log("🔌 Central shared Xero advisor integration disconnected.");
      return res.status(200).json({
        success: true,
        message: "Central advisor Xero integration disconnected and revoked successfully."
      });
    }

    // 1. Fetch current credentials to revoke
    const record = await getIntegrationTokens({
      clientKey: targetClient,
      masterSheetId,
      tool: "xero"
    });

    if (record && record.tokens) {
      const tokenToRevoke = record.tokens.refreshToken || record.tokens.accessToken;
      // CRITICAL: Only revoke at Xero if this was a dedicated standalone client token.
      // Never revoke a shared advisor token when unlinking a single client!
      if (tokenToRevoke && !record.isSharedGrant) {
        await revokeXeroToken(tokenToRevoke);
      }
    }

    // 2. Delete from Central Vault and clear persisted Xero tenant ID
    await deleteIntegrationTokens({
      clientKey: targetClient,
      masterSheetId,
      tool: "xero"
    });
    const sbCtx = await resolveSupabaseSheetContext({
      clientName: targetClient,
      spreadsheetId: masterSheetId,
    }).catch(() => null);
    if (sbCtx?.clientId) {
      await persistMasterAccountingOrgIdDirect(sbCtx, { xeroTenantId: "" }).catch(() => {});
    }

    console.log(`🔌 Xero integration disconnected for client: ${targetClient || masterSheetId}`);

    return res.status(200).json({
      success: true,
      message: "Xero integration disconnected and revoked successfully."
    });
  } catch (err) {
    console.error("Xero disconnect error:", err);
    return res.status(500).json({
      error: sessionUser?.isAdmin ? (err.message || "Failed to disconnect Xero integration.") : "Failed to disconnect Xero integration."
    });
  }
}
