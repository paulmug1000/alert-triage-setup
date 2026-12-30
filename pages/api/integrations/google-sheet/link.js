/**
 * ============================================================================
 * GOOGLE SHEET LINK API ROUTE: /api/integrations/google-sheet/link
 * ============================================================================
 * 
 * Links a verified Google Sheet and worksheet tab to the client's Master Sheet
 * (KeyInfo!X14:X15) and auto-completes task p2_connect_crm in Setup Mode.
 */

import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../../services/authService.js";
import { isUserAuthorizedForClient, assertSetupClientSheetBinding, isReadOnlySession, matchesClientName, resolveMasterSheetIdByClientName } from "../../../../services/userPermissions.js";
import { getSheetsClient, extractSheetIdFromUrl } from "../../../../services/sheetsClient.js";
import { assertExternalCrmSpreadsheet, linkGoogleSheetToClient } from "../../../../services/googleSheetService.js";
import { updateClientChecklistTask, assertPortalClientIntegrationConnectAllowed } from "../../../../services/setupService.js";
import { saveIntegrationTokens, getIntegrationTokens } from "../../../../services/vaultService.js";
import { notifyStaffOnClientConnection } from "../../../../services/connectionNotifier.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../../utils/helpers.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const rl = await checkRateLimit("gsheet-int", getTrustedClientIp(req), 30, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please slow down." });
  }

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }

  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot link spreadsheets." });
  }
  if (sessionUser.role === "Senior (Restricted)" || sessionUser.isSenior) {
    return res.status(403).json({ success: false, error: "Forbidden: Senior (Restricted) users cannot link integrations." });
  }

  const { clientId: rawClientId = "", clientKey: rawClientKey = "", clientName: rawClientName = "", clientSheetId: rawClientSheetId = "", masterSheetId, url, tabName, headerRowNum = 1, keyHeaders = "", spreadsheetTitle = "" } = req.body || {};
  const reqClientId = String(rawClientId || "").trim();
  const bodyClientName = String(rawClientName || "").trim();
  if (rawClientKey && bodyClientName && !matchesClientName(String(rawClientKey), bodyClientName)) {
    return res.status(403).json({ success: false, error: "Access denied: Mismatched clientKey and clientName." });
  }
  let clientKey = String(rawClientKey || bodyClientName || "").trim();
  const userRl = await checkRateLimit("gsheet-link-user", sessionUser.email || getTrustedClientIp(req), 30, 60);
  if (!userRl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please slow down." });
  }

  if ((!reqClientId && !clientKey) || !url) {
    return res.status(400).json({
      success: false,
      error: "Missing required clientId/clientKey or url parameters"
    });
  }

  let resolvedMasterSheetId = masterSheetId || "";
  try {
    const sheets = await getSheetsClient();
    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId: reqClientId,
      clientName: clientKey,
      masterSheetId: resolvedMasterSheetId,
      clientSheetId: String(rawClientSheetId || "").trim(),
      sheets,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({ success: false, error: bindAuth.error || "Access denied to this client." });
    }
    clientKey = bindAuth.clientName || clientKey;
    const connectGate = await assertPortalClientIntegrationConnectAllowed(sessionUser, {
      clientName: clientKey,
      masterSheetId: resolvedMasterSheetId || bindAuth.masterSheetId || "",
      clientSheetId: bindAuth.clientSheetId || "",
      tool: "googlesheet",
    });
    if (!connectGate.allowed) {
      return res.status(connectGate.status || 403).json({ success: false, error: connectGate.error });
    }
    if (!sessionUser.isAdmin && (!clientKey || !isUserAuthorizedForClient(sessionUser, clientKey))) {
      return res.status(403).json({ success: false, error: "Access denied to this client." });
    }
    if (!resolvedMasterSheetId) {
      resolvedMasterSheetId = bindAuth.masterSheetId || (await resolveMasterSheetIdByClientName(sheets, clientKey));
    }
    if (!resolvedMasterSheetId) {
      return res.status(400).json({
        success: false,
        error: "Could not resolve master configuration for this client."
      });
    }
  } catch (authErr) {
    return res.status(403).json({ success: false, error: "Failed to verify sheet authorization." });
  }

  try {
    const existingGrant = await getIntegrationTokens({ clientKey, masterSheetId: resolvedMasterSheetId, tool: "googlesheet" });
    if (!sessionUser.isAdmin && (!existingGrant?.tokens?.accessToken || existingGrant.tokens.accessToken.startsWith("manual_"))) {
      return res.status(403).json({
        success: false,
        reconnectRequired: true,
        error: "Please connect and authorise your Google account before linking a spreadsheet."
      });
    }
    if (existingGrant?.tokens?.accessToken && !existingGrant.tokens.accessToken.startsWith("manual_")) {
      const grantOwner = String(existingGrant.metadata?.authorizedByPulseEmail || existingGrant.metadata?.userEmail || "").toLowerCase().trim();
      const callerEmail = String(sessionUser.email || "").toLowerCase().trim();
      if (!grantOwner || callerEmail !== grantOwner) {
        const linkedSheetId = String(existingGrant.metadata?.spreadsheetId || "").trim();
        const requestedSheetId = extractSheetIdFromUrl(url) || String(url || "").trim();
        if (!linkedSheetId || requestedSheetId !== linkedSheetId) {
          return res.status(403).json({
            success: false,
            error: "Please authorise with your own Google account before linking a different spreadsheet."
          });
        }
      }
    }

    const sheetsForExternalCheck = await getSheetsClient();
    await assertExternalCrmSpreadsheet(sheetsForExternalCheck, url);

    const linkResult = await linkGoogleSheetToClient({
      clientKey,
      masterSheetId: resolvedMasterSheetId,
      url,
      tabName: tabName || "Sheet1",
      headerRowNum,
      keyHeaders,
      spreadsheetTitle
    });

    // Update Vault metadata or create connected status record
    const resolvedTitle = String(spreadsheetTitle || existingGrant?.metadata?.spreadsheetTitle || "").trim();
    if (existingGrant) {
      await saveIntegrationTokens({
        clientKey,
        clientName: existingGrant.clientName || clientKey,
        masterSheetId: resolvedMasterSheetId || existingGrant.masterSheetId,
        tool: "googlesheet",
        tokens: existingGrant.tokens,
        metadata: {
          ...(existingGrant.metadata || {}),
          tabName: tabName || "Sheet1",
          url: url.trim(),
          spreadsheetId: linkResult.spreadsheetId,
          spreadsheetTitle: resolvedTitle,
          headerRowNum,
          keyHeaders,
          accountName: existingGrant.metadata?.userEmail ? `Google Account (${existingGrant.metadata.userEmail})` : `Sheet: ${tabName || "Sheet1"}`
        }
      });
    } else {
      await saveIntegrationTokens({
        clientKey,
        clientName: clientKey,
        masterSheetId: resolvedMasterSheetId,
        tool: "googlesheet",
        tokens: {
          accessToken: "manual_link",
          refreshToken: "",
          expiresIn: 31536000
        },
        metadata: {
          tabName: tabName || "Sheet1",
          url: url.trim(),
          spreadsheetId: linkResult.spreadsheetId,
          spreadsheetTitle: resolvedTitle,
          headerRowNum,
          keyHeaders,
          accountName: `Sheet: ${tabName || "Sheet1"}`,
          tenantName: tabName || "Sheet1"
        }
      });
    }

    // Notify staff upon verified spreadsheet link
    notifyStaffOnClientConnection({
      clientName: clientKey,
      tool: "googlesheet",
      tenantName: existingGrant?.metadata?.userEmail || resolvedTitle || tabName || "Google Sheet",
      masterSheetId: resolvedMasterSheetId
    }).catch(err => console.error("Notification email error:", err.message));

    // Auto-complete Setup task p2_connect_crm
    try {
      const sheets = await getSheetsClient();
      await updateClientChecklistTask(sheets, {
        clientName: clientKey,
        taskId: "p2_connect_crm",
        isCompleted: true,
        metadata: `Google Sheet Linked (${tabName || "Sheet1"})`,
        userEmail: sessionUser.email || "System"
      });
    } catch (taskErr) {
      console.warn("Note updating p2_connect_crm task:", taskErr.message);
    }

    return res.status(200).json({
      success: true,
      message: `Successfully linked Google Sheet CRM (Tab: "${tabName || "Sheet1"}") to ${clientKey}.`,
      ...linkResult
    });
  } catch (err) {
    console.error("Error linking Google Sheet CRM:", err);
    return res.status(500).json({
      success: false,
      error: sessionUser?.isAdmin ? (err.message || "Failed to link Google Sheet CRM") : "Failed to link Google Sheet CRM."
    });
  }
}
