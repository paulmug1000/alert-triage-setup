/**
 * ============================================================================
 * UNIFIED CRM SOURCE / PIPELINE PICKER API: /api/integrations/crm-sources
 * ============================================================================
 * POST { action: "list", clientId?, clientKey, tool, parentId? }
 * POST { action: "link", clientId?, clientKey, tool, primaryId, primaryName?,
 *        secondaryId?, secondaryName? }
 *
 * Lists live boards/lists/projects/databases/bases/tables/pipelines for all
 * 11 non-spreadsheet OAuth CRM tools and saves the user's selection.
 */

import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import {
  isUserAuthorizedForClient,
  assertSetupClientSheetBinding,
  isReadOnlySession,
  canAccessPma,
  resolveMasterSheetIdByClientName,
} from "../../../services/userPermissions.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  assertPortalClientIntegrationConnectAllowed,
  normalizeIntegrationToolKey,
} from "../../../services/setupService.js";
import { getIntegrationTokens } from "../../../services/vaultService.js";
import { canUserManageSelfServeOnboarding } from "../../../services/workspaceMembershipService.js";
import {
  isCrmPickerTool,
  listCrmSourcesForClient,
  saveCrmSourceSelection,
} from "../../../services/crmSourcePickerService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed. Use POST." });
  }
  if (!assertTrustedOrigin(req, res)) return;
  res.setHeader("Cache-Control", "no-store");

  const rl = await checkRateLimit("crm-sources", getTrustedClientIp(req), 40, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please slow down." });
  }

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }

  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot configure integrations." });
  }
  if (sessionUser.isSenior || sessionUser.role === "Senior (Restricted)") {
    return res.status(403).json({ success: false, error: "Forbidden: Senior (Restricted) users cannot modify integrations." });
  }

  const {
    action = "list",
    clientId: rawClientId = "",
    clientKey: rawClientKey = "",
    masterSheetId: rawMasterSheetId = "",
    tool: rawTool = "",
    parentId = "",
    primaryId = "",
    primaryName = "",
    secondaryId = "",
    secondaryName = "",
  } = req.body || {};

  const reqClientId = String(rawClientId || "").trim();
  let clientKey = String(rawClientKey || "").trim();
  const tool = normalizeIntegrationToolKey(rawTool);

  if (!reqClientId && !clientKey) {
    return res.status(400).json({ success: false, error: "Missing required clientId or clientKey parameter." });
  }
  if (!isCrmPickerTool(tool)) {
    return res.status(400).json({ success: false, error: "Unsupported CRM tool for source selection." });
  }
  if (action !== "list" && action !== "link") {
    return res.status(400).json({ success: false, error: "Invalid action. Expected 'list' or 'link'." });
  }

  let resolvedMasterSheetId = String(rawMasterSheetId || "").trim();
  let boundClientId = reqClientId;
  let boundClientSheetId = "";
  try {
    const sheets = await getSheetsClient().catch(() => null);
    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId: reqClientId,
      clientName: clientKey,
      masterSheetId: resolvedMasterSheetId,
      sheets,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({ success: false, error: bindAuth.error || "Access denied to this client." });
    }
    clientKey = bindAuth.clientName || clientKey;
    boundClientId = bindAuth.clientId || reqClientId;
    boundClientSheetId = bindAuth.clientSheetId || "";
    resolvedMasterSheetId =
      bindAuth.masterSheetId ||
      resolvedMasterSheetId ||
      (sheets ? await resolveMasterSheetIdByClientName(sheets, clientKey).catch(() => "") : "");

    const connectGate = await assertPortalClientIntegrationConnectAllowed(sessionUser, {
      clientName: clientKey,
      masterSheetId: resolvedMasterSheetId,
      clientSheetId: boundClientSheetId,
      tool,
    });
    if (!connectGate.allowed) {
      return res.status(connectGate.status || 403).json({ success: false, error: connectGate.error });
    }

    if (!sessionUser.isAdmin && (!clientKey || !isUserAuthorizedForClient(sessionUser, clientKey))) {
      return res.status(403).json({ success: false, error: "Access denied to this client." });
    }

    // Non-PMA grant-owner check: prevent another client user from hijacking a different user's OAuth grant
    // (Self-serve workspace owners & collaborators may select/save sources on their shared workspace grant.)
    if (!canAccessPma(sessionUser)) {
      const existingGrant = await getIntegrationTokens({
        clientKey,
        masterSheetId: resolvedMasterSheetId,
        tool,
      }).catch(() => null);
      const grantOwner = String(existingGrant?.metadata?.authorizedByPulseEmail || "").toLowerCase().trim();
      const callerEmail = String(sessionUser.email || "").toLowerCase().trim();
      if (grantOwner && callerEmail !== grantOwner) {
        let isSelfServeMember = false;
        if (boundClientId) {
          const access = await canUserManageSelfServeOnboarding(sessionUser, boundClientId, {
            requiredScope: "crm",
          }).catch(() => null);
          isSelfServeMember = Boolean(access?.allowed && access?.isSelfServe);
        }
        if (!isSelfServeMember) {
          return res.status(403).json({
            success: false,
            error: "Please authorise with your own account before configuring this integration.",
          });
        }
      }
    }
  } catch (authErr) {
    return res.status(403).json({ success: false, error: "Failed to verify client authorization." });
  }

  try {
    if (action === "list") {
      const result = await listCrmSourcesForClient({
        clientId: boundClientId,
        clientName: clientKey,
        masterSheetId: resolvedMasterSheetId,
        tool,
        parentId: String(parentId || "").trim(),
      });
      if (!result.ok) {
        return res.status(result.status || 400).json({
          success: false,
          reconnectRequired: Boolean(result.reconnectRequired),
          error: sessionUser.isAdmin
            ? result.error
            : sanitizeSpreadsheetTerms(result.error || "Failed to load CRM options."),
        });
      }
      return res.status(200).json({
        success: true,
        ...result,
      });
    }

    const saved = await saveCrmSourceSelection({
      clientId: boundClientId,
      clientName: clientKey,
      masterSheetId: resolvedMasterSheetId,
      tool,
      primaryId,
      primaryName,
      secondaryId,
      secondaryName,
      userEmail: sessionUser.email || "System",
    });

    return res.status(200).json({
      success: true,
      message: saved.sourceSummary
        ? `Saved ${saved.sourceSummary}.`
        : "Pipeline source saved successfully.",
      ...saved,
    });
  } catch (err) {
    console.error(`CRM source picker (${action}/${tool}) error:`, err);
    return res.status(500).json({
      success: false,
      error: sessionUser.isAdmin
        ? err?.message || "Failed to process CRM source selection."
        : sanitizeSpreadsheetTerms("Failed to process CRM source selection. Please try again."),
    });
  }
}
