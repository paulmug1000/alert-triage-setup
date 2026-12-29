/**
 * ============================================================================
 * SPREADSHEET SOURCE TEST API ROUTE: /api/integrations/test-source
 * ============================================================================
 * 
 * Tests live connection for non-third-party spreadsheet integrations:
 * - Google Sheet (KeyInfo!X14:X15)
 * - Microsoft Excel via Azure Graph API (KeyInfo!X33:X41)
 */

import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { getSheetsClient, extractSheetIdFromUrl, withRetry } from "../../../services/sheetsClient.js";
import { getIntegrationTokens, refreshStoredIntegrationToken, isOAuthReconnectError } from "../../../services/vaultService.js";
import { assertSetupClientSheetBinding, isReadOnlySession } from "../../../services/userPermissions.js";
import { assertPortalClientIntegrationConnectAllowed } from "../../../services/setupService.js";
import { assertExternalCrmSpreadsheet, inspectGoogleSpreadsheet, refreshGoogleSheetTokens } from "../../../services/googleSheetService.js";
import { assertSafeGraphId, refreshExcelTokens } from "../../../services/excelIntegrationService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { readSpreadsheetCrmConfigDirect } from "../../../services/tenantKeyInfoService.js";

export const config = {
  maxDuration: 120,
};

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }
  if (String(req.headers["sec-fetch-site"] || "").toLowerCase() === "cross-site") {
    return res.status(403).json({ success: false, error: "Forbidden: Cross-site request blocked." });
  }
  if ((req.method === "POST" || req.headers.origin || req.headers.referer) && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot test integration sources." });
  }
  if (sessionUser.isSenior || sessionUser.role === "Senior (Restricted)") {
    return res.status(403).json({ success: false, error: "Restricted users cannot test or modify integrations." });
  }

  const rl = await checkRateLimit("int-test-source", sessionUser.email || getTrustedClientIp(req), 30, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many test requests. Please retry shortly." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const { clientId: rawClientId = "", clientKey = "", masterSheetId: rawMasterSheetId = "", tool = "", category = "crm" } = req.method === "POST" ? req.body : req.query;
  const reqClientId = String(rawClientId || "").trim();

  if (!reqClientId && !clientKey && !rawMasterSheetId) {
    return res.status(400).json({ success: false, error: "Missing clientId, clientKey, or masterSheetId parameter" });
  }

  const sheets = await getSheetsClient();
  let authorizedClientName = clientKey || "";
  let masterSheetId = rawMasterSheetId || "";
  let boundClientSheetId = "";

  try {
    const auth = await assertSetupClientSheetBinding(sessionUser, {
      clientId: reqClientId,
      clientName: clientKey,
      masterSheetId,
      sheets,
    });
    if (!auth.authorized) {
      const msg = sessionUser?.isAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied to this client.");
      return res.status(auth.status || 403).json({ success: false, error: msg });
    }
    if (auth.clientName) authorizedClientName = auth.clientName;
    if (!masterSheetId && auth.masterSheetId) masterSheetId = auth.masterSheetId;
    if (auth.clientSheetId) boundClientSheetId = auth.clientSheetId;
  } catch (authErr) {
    return res.status(403).json({ success: false, error: "Access denied to this client." });
  }

  const effectiveClientKey = authorizedClientName || clientKey;
  const toolClean = String(tool || "").trim().toLowerCase();
  const connectGate = await assertPortalClientIntegrationConnectAllowed(sessionUser, {
    clientName: effectiveClientKey,
    masterSheetId,
    clientSheetId: boundClientSheetId,
    tool: toolClean.includes("excel") ? "excel" : "googlesheet",
  });
  if (!connectGate.allowed) {
    return res.status(connectGate.status || 403).json({ success: false, error: connectGate.error });
  }
  const sbCtx = await resolveSupabaseSheetContext({
    clientName: authorizedClientName || clientKey,
    spreadsheetId: masterSheetId,
  }).catch(() => null);
  const directCrmCfg = sbCtx && sbCtx.masterMode === "supabase"
    ? await readSpreadsheetCrmConfigDirect(sbCtx).catch(() => null)
    : null;

  try {
    if (toolClean.includes("sheet")) {
      // 1. Google Sheet source check (X11: URL, X12: Tab, with fallback to legacy X14:X15)
      let url = "";
      let tabName = "";
      if (directCrmCfg) {
        url = directCrmCfg.googleSheet?.url || directCrmCfg.googleSheet?.x11Url || directCrmCfg.googleSheet?.x14Url || "";
        tabName = directCrmCfg.googleSheet?.tab || directCrmCfg.googleSheet?.x12Tab || directCrmCfg.googleSheet?.x15Tab || "";
      } else {
        const kiRes = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: masterSheetId,
            range: "KeyInfo!X11:X15"
          })
        );
        const rows = kiRes.data.values || [];
        const x11Url = (rows[0] && rows[0][0]) ? String(rows[0][0]).trim() : "";
        const x12Tab = (rows[1] && rows[1][0]) ? String(rows[1][0]).trim() : "";
        const x14Url = (rows[3] && rows[3][0]) ? String(rows[3][0]).trim() : "";
        const x15Tab = (rows[4] && rows[4][0]) ? String(rows[4][0]).trim() : "";

        url = x11Url || x14Url;
        tabName = x12Tab || x15Tab;
      }

      if (!url) {
        return res.status(200).json({
          success: false,
          error: sessionUser.isAdmin ? "No Google Sheet URL configured in KeyInfo (X11)." : "No external Google Sheet URL configured."
        });
      }

      const targetSheetId = extractSheetIdFromUrl(url);
      if (!targetSheetId) {
        return res.status(200).json({
          success: false,
          error: sessionUser.isAdmin ? `Could not parse spreadsheet ID from URL: ${url}` : "Invalid Google Sheet URL format."
        });
      }

      // Enforce blocklist against internal Pulse control-plane and tenant spreadsheets (CRIT-03)
      try {
        await assertExternalCrmSpreadsheet(sheets, targetSheetId);
      } catch (blockErr) {
        return res.status(403).json({
          success: false,
          error: blockErr.message || "Access denied to internal spreadsheet."
        });
      }

      // Obtain OAuth token from Vault if connected via Google Sign-In / Picker (drive.file)
      let gsAccessToken = null;
      if (effectiveClientKey || masterSheetId) {
        const grant = await getIntegrationTokens({ clientKey: effectiveClientKey, masterSheetId, tool: "googlesheet" }).catch(() => null);
        if (grant?.reconnectRequired) {
          return res.status(200).json({
            success: false,
            reconnectRequired: true,
            error: "Google OAuth authorisation has expired or been revoked. Re-authorisation required."
          });
        }
        if (grant && grant.tokens?.accessToken && !grant.tokens.accessToken.startsWith("manual_")) {
          const isExpiring = !grant.expiresAt || Date.now() > (grant.expiresAt - 300000);
          if (isExpiring && grant.tokens.refreshToken) {
            try {
              const refreshed = await refreshStoredIntegrationToken({
                clientKey: grant.clientKey || effectiveClientKey,
                masterSheetId,
                tool: "googlesheet",
                refreshFn: (latest) => refreshGoogleSheetTokens(latest.tokens.refreshToken)
              });
              gsAccessToken = refreshed.accessToken;
            } catch (refErr) {
              console.warn("Could not refresh Google Sheet token in test-source:", refErr.message);
              if (isOAuthReconnectError(refErr)) {
                return res.status(200).json({
                  success: false,
                  reconnectRequired: true,
                  error: sessionUser.isAdmin
                    ? `Google OAuth token refresh failed (${refErr.message}). Re-authorisation required.`
                    : "Google OAuth token refresh failed. Re-authorisation required."
                });
              }
              gsAccessToken = grant.tokens.accessToken;
            }
          } else {
            gsAccessToken = grant.tokens.accessToken;
          }
        }
      }

      try {
        const inspection = await inspectGoogleSpreadsheet({
          url,
          sheetId: targetSheetId,
          accessToken: gsAccessToken,
          tabName: tabName || null,
          clientKey: effectiveClientKey,
          isAdmin: Boolean(sessionUser.isAdmin),
          allowServiceAccountFallback: false
        });
        const availableTabs = (inspection.tabs || []).map(t => t.title || "");
        if (tabName && !availableTabs.includes(tabName)) {
          return res.status(200).json({
            success: false,
            error: `Tab "${tabName}" not found in remote sheet. Available tabs: ${availableTabs.slice(0, 5).join(", ")}${availableTabs.length > 5 ? "..." : ""}`
          });
        }
        const resolvedTab = tabName || inspection.selectedTab || availableTabs[0] || "Sheet1";
        const isSysAdmin = Boolean(sessionUser?.isAdmin);
        return res.status(200).json({
          success: true,
          verified: true,
          tool: "Google Sheet",
          sheetTitle: inspection.title || "Connected Sheet",
          tabName: resolvedTab,
          headerCount: (inspection.headers || []).length,
          ...(isSysAdmin ? { hasSystemId: Boolean(inspection.hasSystemId) } : {}),
          message: isSysAdmin
            ? `Successfully connected to remote Google Sheet "${inspection.title || targetSheetId}" (Tab: "${resolvedTab}", ${(inspection.headers || []).length} columns detected${inspection.hasSystemId ? ", System ID header present" : ""}).`
            : `Successfully connected to Google Sheet "${inspection.title || "Connected Sheet"}" ("${resolvedTab}", ${(inspection.headers || []).length} columns detected).`
        });
      } catch (accessErr) {
        return res.status(200).json({
          success: false,
          error: sessionUser.isAdmin ? accessErr.message : "Failed to access external Google Sheet. Please check sharing permissions."
        });
      }
    }

    if (toolClean.includes("excel")) {
      // 2. Microsoft Excel / Azure Graph API check
      let tenantId = "";
      let clientId = "";
      let clientSecret = "";
      let driveId = "";
      let fileId = "";
      let sheetName = "";
      let rangeAddress = "";
      if (directCrmCfg) {
        tenantId = directCrmCfg.excel?.azureTenantId || "";
        clientId = directCrmCfg.excel?.azureClientId || "";
        clientSecret = directCrmCfg.excel?.azureClientSecret || "";
        driveId = directCrmCfg.excel?.driveId || "";
        fileId = directCrmCfg.excel?.fileId || "";
        sheetName = directCrmCfg.excel?.worksheetName || "";
        rangeAddress = directCrmCfg.excel?.range || "";
      } else {
        const kiRes = await withRetry(() =>
          sheets.spreadsheets.values.get({
            spreadsheetId: masterSheetId,
            range: "KeyInfo!X33:X41"
          })
        );
        const rows = kiRes.data.values || [];
        tenantId = (rows[0] && rows[0][0]) ? String(rows[0][0]).trim() : "";
        clientId = (rows[1] && rows[1][0]) ? String(rows[1][0]).trim() : "";
        clientSecret = (rows[2] && rows[2][0]) ? String(rows[2][0]).trim() : "";
        driveId = (rows[3] && rows[3][0]) ? String(rows[3][0]).trim() : "";
        fileId = (rows[4] && rows[4][0]) ? String(rows[4][0]).trim() : "";
        sheetName = (rows[5] && rows[5][0]) ? String(rows[5][0]).trim() : "";
        rangeAddress = (rows[6] && rows[6][0]) ? String(rows[6][0]).trim() : "";
      }

      if (!driveId || !fileId || !sheetName) {
        const missing = [];
        if (!driveId) missing.push(sessionUser.isAdmin ? "Drive ID (X36)" : "Drive ID");
        if (!fileId) missing.push(sessionUser.isAdmin ? "File ID (X37)" : "File ID");
        if (!sheetName) missing.push(sessionUser.isAdmin ? "Worksheet Name (X38)" : "Worksheet Name");
        return res.status(200).json({
          success: false,
          error: sessionUser.isAdmin
            ? `Missing Excel configuration in KeyInfo: ${missing.join(", ")}`
            : `Missing Excel configuration: ${missing.join(", ")}`
        });
      }

      // Step 1: Obtain Microsoft OAuth token (refresh if expired/expiring, or fallback to Azure App Credentials in Vault / KeyInfo)
      let accessToken = null;
      let vaultAzureSecret = "";
      if (effectiveClientKey || masterSheetId) {
        const grant = await getIntegrationTokens({ clientKey: effectiveClientKey, masterSheetId, tool: "excel" }).catch(() => null);
        vaultAzureSecret = String(grant?.tokens?.azureClientSecret || "").trim();
        if (grant?.reconnectRequired) {
          return res.status(200).json({
            success: false,
            reconnectRequired: true,
            error: "Microsoft 365 OAuth authorisation has expired or been revoked. Re-authorisation required."
          });
        }
        if (grant && grant.tokens?.accessToken && !grant.tokens.accessToken.startsWith("manual_")) {
          const isExpiring = !grant.expiresAt || Date.now() > (grant.expiresAt - 300000);
          if (isExpiring && grant.tokens.refreshToken) {
            try {
              const refreshed = await refreshStoredIntegrationToken({
                clientKey: grant.clientKey || effectiveClientKey,
                masterSheetId,
                tool: "excel",
                refreshFn: (latest) =>
                  refreshExcelTokens(
                    latest.tokens.refreshToken,
                    latest?.metadata?.azureTenantId || grant.metadata?.azureTenantId
                  )
              });
              accessToken = refreshed.accessToken;
            } catch (refErr) {
              console.warn("Could not refresh Excel token in test-source:", refErr.message);
              if (isOAuthReconnectError(refErr)) {
                return res.status(200).json({
                  success: false,
                  reconnectRequired: true,
                  error: sessionUser.isAdmin
                    ? `Microsoft 365 OAuth token refresh failed (${refErr.message}). Re-authorisation required.`
                    : "Microsoft 365 OAuth token refresh failed. Re-authorisation required."
                });
              }
              accessToken = grant.tokens.accessToken;
            }
          } else {
            accessToken = grant.tokens.accessToken;
          }
        }
      }

      const effectiveClientSecret = vaultAzureSecret || clientSecret;
      if (!accessToken) {
        if (!tenantId || !clientId || !effectiveClientSecret) {
          return res.status(200).json({
            success: false,
            error: sessionUser.isAdmin
              ? "No Microsoft authorization found. Please connect Excel via OAuth or populate Azure credentials in KeyInfo (X33-X35)."
              : sanitizeSpreadsheetTerms("No Microsoft authorization found. Please connect Excel via OAuth or populate Azure credentials.")
          });
        }

        const safeTenantId = assertSafeGraphId(tenantId, "tenantId");
        const tokenUrl = `https://login.microsoftonline.com/${safeTenantId}/oauth2/v2.0/token`;
        const tokenBody = new URLSearchParams({
          client_id: clientId,
          scope: "https://graph.microsoft.com/.default",
          client_secret: effectiveClientSecret,
          grant_type: "client_credentials"
        });

        const tokenRes = await fetch(tokenUrl, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: tokenBody.toString(),
          redirect: "manual",
        });
        if (tokenRes.status >= 300 && tokenRes.status < 400) {
          return res.status(200).json({
            success: false,
            error: "Microsoft identity endpoint returned an unexpected redirect.",
          });
        }

        const tokenData = await tokenRes.json();
        if (!tokenRes.ok || !tokenData.access_token) {
          return res.status(200).json({
            success: false,
            error: sessionUser.isAdmin
              ? `Microsoft Azure authentication failed: ${tokenData.error_description || tokenData.error || tokenRes.statusText}`
              : "Microsoft Azure authentication failed. Please check your Microsoft credentials."
          });
        }
        accessToken = tokenData.access_token;
      }

      // Step 2: Query Graph API workbook worksheet range or usedRange (validate IDs against path traversal - HIGH-04)
      const safeDriveId = assertSafeGraphId(driveId, "driveId");
      const safeFileId = assertSafeGraphId(fileId, "fileId");
      const cleanAddress = (rangeAddress || "").trim();
      let graphUrl;
      if (!cleanAddress || cleanAddress.toLowerCase() === "usedrange") {
        graphUrl = `https://graph.microsoft.com/v1.0/drives/${safeDriveId}/items/${safeFileId}/workbook/worksheets/${encodeURIComponent(sheetName)}/usedRange?$select=address,values`;
      } else {
        if (!/^[A-Za-z]{1,3}\d{1,7}(:[A-Za-z]{1,3}\d{1,7})?$/.test(cleanAddress)) {
          return res.status(400).json({
            success: false,
            error: "Invalid Excel range address format (expected A1 or A1:Z500)."
          });
        }
        graphUrl = `https://graph.microsoft.com/v1.0/drives/${safeDriveId}/items/${safeFileId}/workbook/worksheets/${encodeURIComponent(sheetName)}/range(address='${encodeURIComponent(cleanAddress)}')`;
      }

      const graphRes = await fetch(graphUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
        redirect: "manual",
      });
      if (graphRes.status >= 300 && graphRes.status < 400) {
        return res.status(200).json({
          success: false,
          error: "Microsoft Graph API returned an unexpected redirect.",
        });
      }
      const graphData = await graphRes.json();

      if (!graphRes.ok) {
        return res.status(200).json({
          success: false,
          error: sessionUser.isAdmin
            ? `Microsoft Graph API error: ${graphData.error?.message || graphRes.statusText}`
            : "Microsoft Graph API error while reading workbook."
        });
      }

      const rowsCount = Array.isArray(graphData.values) ? graphData.values.length : 0;
      const isSysAdmin = Boolean(sessionUser?.isAdmin);
      return res.status(200).json({
        success: true,
        verified: true,
        tool: "Excel",
        sheetName,
        ...(isSysAdmin ? { rangeAddress } : {}),
        rowsCount,
        message: isSysAdmin
          ? `Successfully verified Microsoft Excel workbook via Azure Graph API (Worksheet: "${sheetName}", Range: "${rangeAddress}", ${rowsCount} rows accessible).`
          : `Successfully verified Microsoft Excel workbook (worksheet: "${sheetName}", ${rowsCount} rows accessible).`
      });
    }

    return res.status(400).json({
      success: false,
      error: `Unsupported source tool: "${tool}". Only Google Sheet and Excel are supported for non-API source verification.`
    });
  } catch (err) {
    console.error("Error in /api/integrations/test-source:", err);
    return res.status(500).json({
      success: false,
      error: sessionUser?.isAdmin
        ? (err.message || "Failed to test spreadsheet source connection")
        : "Failed to verify external connection."
    });
  }
}
