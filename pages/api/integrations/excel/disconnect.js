/**
 * ============================================================================
 * MICROSOFT EXCEL CRM DISCONNECT ROUTE: /api/integrations/excel/disconnect
 * ============================================================================
 */

import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../../services/authService.js";
import { isUserAuthorizedForClient, assertSetupClientSheetBinding, isReadOnlySession, matchesClientName, resolveMasterSheetIdByClientName, canAccessPma } from "../../../../services/userPermissions.js";
import { getSheetsClient, withRetry } from "../../../../services/sheetsClient.js";
import { deleteIntegrationTokens, invalidateIntegrationsCache } from "../../../../services/vaultService.js";
import { updateClientChecklistTask, canUserDisconnectClientIntegration } from "../../../../services/setupService.js";
import { redisClient } from "../../../../services/redisClient.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../../utils/helpers.js";
import { resolveSupabaseSheetContext } from "../../../../services/masterEngineService.js";
import { clearSpreadsheetCrmIntegrationDirect } from "../../../../services/tenantKeyInfoService.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const rl = await checkRateLimit("int-disconnect", getTrustedClientIp(req), 30, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please slow down." });
  }

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }

  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot disconnect integrations." });
  }
  if (sessionUser.role === "Senior (Restricted)" || sessionUser.isSenior) {
    return res.status(403).json({ success: false, error: "Forbidden: Senior (Restricted) users cannot disconnect integrations." });
  }

  const { clientId: rawClientId = "", pulseClientId: rawPulseClientId = "", clientKey, clientName, masterSheetId } = req.body || {};
  const reqClientId = String(rawPulseClientId || rawClientId || "").trim();
  let targetClient = clientKey || clientName || "";
  if (!reqClientId && !targetClient && !masterSheetId) {
    return res.status(400).json({ success: false, error: "Missing clientId or clientKey parameter" });
  }

  if (clientKey && clientName && !matchesClientName(clientKey, clientName)) {
    return res.status(403).json({ success: false, error: "Access denied: Mismatched clientKey and clientName." });
  }

  if (!sessionUser.isAdmin && targetClient && !isUserAuthorizedForClient(sessionUser, targetClient)) {
    return res.status(403).json({ success: false, error: "Access denied to this client." });
  }

  try {
    const sheets = await getSheetsClient();
    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId: reqClientId,
      clientName: targetClient,
      masterSheetId: masterSheetId || "",
      sheets,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({ success: false, error: bindAuth.error || "Access denied to this client." });
    }
    const verifiedClientName = bindAuth.clientName || targetClient;
    if (!canAccessPma(sessionUser)) {
      const allowedDisconnect = await canUserDisconnectClientIntegration(sessionUser, {
        clientId: bindAuth.clientId || reqClientId,
        clientName: verifiedClientName,
        tool: "excel",
      });
      if (!allowedDisconnect) {
        return res.status(403).json({ success: false, error: "Forbidden: Only PMA staff or self-serve workspace owners can disconnect this integration." });
      }
    }
    targetClient = verifiedClientName || targetClient;
    const resolvedMasterSheetId = masterSheetId || bindAuth.masterSheetId || (await resolveMasterSheetIdByClientName(sheets, verifiedClientName));

    // 1. Clear Excel config (X33:X41) in Supabase / Master Sheet if available
    if (resolvedMasterSheetId || targetClient) {
      const sbCtx = await resolveSupabaseSheetContext({
        clientName: verifiedClientName,
        spreadsheetId: resolvedMasterSheetId,
      }).catch(() => null);
      if (sbCtx && sbCtx.masterMode === "supabase") {
        await clearSpreadsheetCrmIntegrationDirect(sbCtx, { type: "excel" });
      } else if (resolvedMasterSheetId) {
        await withRetry(() =>
          sheets.spreadsheets.values.batchUpdate({
            spreadsheetId: resolvedMasterSheetId,
            requestBody: {
              valueInputOption: "USER_ENTERED",
              data: [
                { range: "KeyInfo!X33", values: [[""]] },
                { range: "KeyInfo!X34", values: [[""]] },
                { range: "KeyInfo!X35", values: [[""]] },
                { range: "KeyInfo!X36", values: [[""]] },
                { range: "KeyInfo!X37", values: [[""]] },
                { range: "KeyInfo!X38", values: [[""]] },
                { range: "KeyInfo!X39", values: [[""]] },
                { range: "KeyInfo!X40", values: [[""]] },
                { range: "KeyInfo!X41", values: [[""]] }
              ]
            }
          })
        );
      }
    }

    // 2. Remove vault record
    await deleteIntegrationTokens({ clientKey: targetClient, masterSheetId: resolvedMasterSheetId, tool: "excel" });

    // 3. Reset task in setup checklist
    try {
      await updateClientChecklistTask(sheets, {
        clientName: targetClient,
        taskId: "p2_connect_crm",
        isCompleted: false,
        metadata: "Disconnected",
        userEmail: sessionUser.email || "System"
      });
    } catch (e) {}

    // 4. Invalidate Redis setup cache
    const cleanClient = String(targetClient || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    const redisKey = `pulse:setup:${cleanClient}`;
    if (redisClient?.isOpen) {
      try {
        const raw = await redisClient.get(redisKey);
        if (raw) {
          const prev = JSON.parse(raw);
          delete prev.excel;
          await redisClient.set(redisKey, JSON.stringify(prev));
        }
      } catch (e) {}
    }

    await invalidateIntegrationsCache();

    return res.status(200).json({
      success: true,
      message: `Disconnected Microsoft Excel CRM for ${targetClient}.`
    });
  } catch (err) {
    console.error("Error disconnecting Microsoft Excel CRM:", err);
    return res.status(500).json({
      success: false,
      error: sessionUser?.isAdmin ? (err.message || "Failed to disconnect Microsoft Excel CRM") : "Failed to disconnect Microsoft Excel CRM."
    });
  }
}
