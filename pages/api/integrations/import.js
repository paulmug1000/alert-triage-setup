/**
 * ============================================================================
 * INTEGRATION IMPORT API ROUTE: /api/integrations/import
 * ============================================================================
 * 
 * Secure endpoint to import existing third-party OAuth credentials from a
 * client's Master Google Sheet into the Pulse Central Vault (Redis).
 * 
 * Flow for Xero:
 * 1. Validates Bearer authorization via PULSE_INTERNAL_SECRET.
 * 2. Takes { tool: 'xero', spreadsheetId, clientName, refreshToken, tenantId }.
 * 3. Immediately tests and refreshes the token against Xero's identity endpoint.
 * 4. Resolves the organization name via Xero /connections.
 * 5. Encrypts and persists credentials (AES-256-GCM) into Redis Vault.
 * 6. Returns a fresh, ready-to-use access token to the Master Sheet.
 */

import crypto from "crypto";
import { saveIntegrationTokens } from "../../../services/vaultService.js";
import { refreshXeroTokens, getXeroConnections } from "../../../services/xeroService.js";
import { refreshQBTokens, getQBCompanyInfo, assertValidQBRealmId } from "../../../services/quickbooksService.js";
import { refreshMondayTokens, getMondayAccountInfo } from "../../../services/mondayService.js";
import { refreshPipedriveTokens, getPipedriveAccountInfo } from "../../../services/pipedriveService.js";
import { getClickUpWorkspaceInfo } from "../../../services/clickupService.js";
import { refreshCapsuleTokens, getCapsuleAccountInfo } from "../../../services/capsuleService.js";
import { refreshCloseTokens, getCloseAccountInfo } from "../../../services/closeService.js";
import { refreshHubSpotTokens, getHubSpotAccountInfo } from "../../../services/hubspotService.js";
import { refreshAttioTokens, getAttioWorkspaceInfo } from "../../../services/attioService.js";
import { refreshZohoTokens, getZohoAccountInfo, assertValidZohoAccountsServer, assertValidZohoApiDomain } from "../../../services/zohoService.js";
import { refreshNotionTokens, getNotionWorkspaceInfo } from "../../../services/notionService.js";
import { refreshAirtableTokens, getAirtableAccountInfo } from "../../../services/airtableService.js";
import { refreshAsanaTokens, getAsanaAccountInfo } from "../../../services/asanaService.js";
import { resolveLiveSessionUser, safeCompareSecret, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import { unwrapSheetId } from "../../../services/sheetTokenService.js";
import { redisClient } from "../../../services/redisClient.js";
import { getSheetsClient, extractSheetIdFromUrl } from "../../../services/sheetsClient.js";
import { resolveClientNameBySheetId, resolveClientById, isUuidString, matchesClientName, isReadOnlySession } from "../../../services/userPermissions.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";

export const config = {
  maxDuration: 300,
};

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  const rl = await checkRateLimit("int-import", getTrustedClientIp(req), 60, 300);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many import requests. Please retry shortly." });
  }

  // 1. Verify Authentication BEFORE parsing spreadsheetId or touching Google Sheets / Redis
  const authHeader = req.headers.authorization || "";
  const tokenMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const providedSecret = tokenMatch ? tokenMatch[1].trim() : (req.body?.secret || "");

  const expectedSecret = process.env.PULSE_INTERNAL_SECRET || "";
  const isMasterSecretValid = Boolean(expectedSecret && providedSecret && safeCompareSecret(providedSecret, expectedSecret));

  const headerOrDedicatedSecret = String(
    req.headers["x-pulse-client-secret"] ||
    req.headers["x-client-secret"] ||
    req.body?.pulseClientSecret ||
    ""
  ).trim();
  const legacyBodyPulseSecret =
    !headerOrDedicatedSecret && String(req.body?.clientSecret || "").trim().startsWith("pcs_")
      ? String(req.body.clientSecret).trim()
      : "";
  const providedClientSecret = headerOrDedicatedSecret || legacyBodyPulseSecret;

  let sessionUser = null;
  let isAdmin = false;
  if (!providedClientSecret && !isMasterSecretValid) {
    if (!assertTrustedOrigin(req, res)) return;
    sessionUser = await resolveLiveSessionUser(req, res);
    isAdmin = Boolean(sessionUser?.isAdmin && !isReadOnlySession(sessionUser));
    if (!isAdmin) {
      return res.status(sessionUser ? 403 : 401).json({
        success: false,
        error: sessionUser ? "Forbidden: Non-read-only Admin access required." : "Unauthorized: Valid internal secret or admin session required."
      });
    }
  }

  if (!isAdmin && !providedClientSecret && !isMasterSecretValid) {
    console.warn("🚨 Integration Import: Missing client-specific secret.");
    return res.status(401).json({
      success: false,
      error: "Unauthorized: Client-specific secret (X-Pulse-Client-Secret) is required."
    });
  }

  const resolveCustomOAuthCreds = (bodyObj) => {
    if (!(isAdmin || isMasterSecretValid) || !bodyObj) return { customClientId: "", customClientSecret: "" };
    const customClientId = String(bodyObj.oauthClientId || bodyObj.clientId || "").trim();
    const rawOAuthSec = String(bodyObj.oauthClientSecret || "").trim();
    const fallbackSec = String(bodyObj.clientSecret || "").trim();
    const customClientSecret = rawOAuthSec || (!fallbackSec.startsWith("pcs_") ? fallbackSec : "");
    return { customClientId, customClientSecret };
  };

  const { tool = "xero", pulseClientId = "", spreadsheetId: rawSpreadsheetId, clientName, refreshToken, tenantId } = req.body || {};
  const cleanPulseClientId = String(pulseClientId || "").trim();
  let uuidResolvedEntry = null;
  if (cleanPulseClientId) {
    if (!isUuidString(cleanPulseClientId)) {
      return res.status(403).json({
        success: false,
        error: isAdmin || isMasterSecretValid ? "Forbidden: Invalid pulseClientId." : "Unauthorized: Invalid credentials.",
      });
    }
    uuidResolvedEntry = await resolveClientById(cleanPulseClientId);
    if (!uuidResolvedEntry || !uuidResolvedEntry.clientName) {
      return res.status(403).json({
        success: false,
        error: isAdmin || isMasterSecretValid ? "Forbidden: Unrecognized pulseClientId." : "Unauthorized: Invalid credentials.",
      });
    }
  }
  const unwrappedSpreadsheetId = rawSpreadsheetId ? unwrapSheetId(String(rawSpreadsheetId).trim()) : "";
  const spreadsheetId =
    (unwrappedSpreadsheetId ? (extractSheetIdFromUrl(unwrappedSpreadsheetId) || unwrappedSpreadsheetId) : "") ||
    uuidResolvedEntry?.masterSheetId ||
    "";

  if (!spreadsheetId) {
    return res.status(400).json({ success: false, error: "Missing required pulseClientId or spreadsheetId parameter." });
  }

  let isAuthorized = isAdmin;
  const redisSecretKey = `pulse:client_secret:${spreadsheetId}`;
  const sheets = await getSheetsClient();
  const resolvedSheetClient = await resolveClientNameBySheetId(sheets, spreadsheetId);

  if (!resolvedSheetClient) {
    return res.status(isAuthorized || isMasterSecretValid ? 403 : 401).json({
      success: false,
      error: isAuthorized || isMasterSecretValid ? "Forbidden: Unrecognized spreadsheet ID." : "Unauthorized: Invalid credentials.",
    });
  }
  if (uuidResolvedEntry && !matchesClientName(uuidResolvedEntry.clientName, resolvedSheetClient)) {
    return res.status(isAuthorized || isMasterSecretValid ? 403 : 401).json({
      success: false,
      error: isAuthorized || isMasterSecretValid ? "Forbidden: pulseClientId does not match spreadsheet ID." : "Unauthorized: Invalid credentials.",
    });
  }
  if (clientName && !matchesClientName(clientName, resolvedSheetClient)) {
    return res.status(isAuthorized || isMasterSecretValid ? 403 : 401).json({
      success: false,
      error: isAuthorized || isMasterSecretValid ? "Forbidden: Client name does not match spreadsheet ID." : "Unauthorized: Invalid credentials.",
    });
  }

  if (!isAuthorized) {
    if (!providedClientSecret && isMasterSecretValid) {
      isAuthorized = true;
    } else {
      if (!redisClient?.isOpen) {
        return res.status(503).json({ success: false, error: "Authentication store unavailable." });
      }
      let registeredHash = null;
      try {
        registeredHash = await redisClient.get(redisSecretKey);
      } catch (redisErr) {
        console.error("❌ Integration Import: Error checking client secret in Redis:", redisErr.message);
        return res.status(503).json({ success: false, error: "Authentication store error." });
      }

      const providedHash = crypto.createHash("sha256").update(providedClientSecret).digest("hex");
      if (registeredHash) {
        const isMatch = safeCompareSecret(providedHash, registeredHash) || safeCompareSecret(providedClientSecret, registeredHash);
        if (isMatch) {
          isAuthorized = true;
          if (registeredHash.startsWith("pcs_")) {
            await redisClient.set(redisSecretKey, providedHash).catch(() => { });
          }
        } else {
          return res.status(401).json({
            success: false,
            error: isMasterSecretValid ? "Unauthorized: Invalid client-specific secret." : "Unauthorized: Invalid credentials.",
          });
        }
      } else {
        if (isMasterSecretValid && resolvedSheetClient) {
          try {
            await redisClient.set(redisSecretKey, providedHash);
            isAuthorized = true;
          } catch (regErr) {
            return res.status(503).json({ success: false, error: "Failed to persist client secret." });
          }
        } else {
          return res.status(401).json({
            success: false,
            error: isMasterSecretValid ? "Unauthorized: Valid ecosystem secret and registered Master Sheet required for initial client registration." : "Unauthorized: Invalid credentials.",
          });
        }
      }
    }
  }

  if (!isAuthorized) {
    console.warn("🚨 Integration Import: Unauthorized attempt.");
    return res.status(401).json({ success: false, error: "Unauthorized: Invalid internal secret or admin session required." });
  }

  const attachAccessToken = (payload, tokenVal) => (
    sessionUser ? payload : { ...payload, accessToken: tokenVal }
  );

  try {
    const cleanTool = String(tool).trim().toLowerCase();
    const authoritativeClientName = resolvedSheetClient || clientName;

    if (cleanTool === "xero") {
      if (!refreshToken) {
        return res.status(400).json({ success: false, error: "Missing required refreshToken parameter for Xero." });
      }
      console.log(`📥 Integration Import: Importing existing Xero tokens for sheet: ${spreadsheetId}...`);

      // 2. Validate token directly with Xero
      const refreshed = await refreshXeroTokens(refreshToken);

      // 3. Resolve organization metadata (must verify connection with Xero API; fail closed on error or mismatch)
      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      let activeTenantId = String(tenantId || "").trim();
      if (activeTenantId && !UUID_RE.test(activeTenantId)) {
        return res.status(400).json({ success: false, error: "Invalid Xero tenantId format." });
      }

      const connections = await getXeroConnections(refreshed.accessToken);
      if (!Array.isArray(connections) || connections.length === 0) {
        return res.status(401).json({
          success: false,
          error: "Provided Xero credentials could not be verified with any Xero organisation.",
        });
      }
      const selected = activeTenantId
        ? connections.find((c) => String(c.tenantId || "").toLowerCase() === activeTenantId.toLowerCase())
        : connections[0];
      if (!selected) {
        return res.status(403).json({
          success: false,
          error: "Provided Xero tenantId is not authorised under these credentials.",
        });
      }
      activeTenantId = selected.tenantId;
      const tenantName = selected.tenantName || "";

      // 4. Encrypt and persist into Redis Vault
      const effectiveClientKey = authoritativeClientName || tenantName || spreadsheetId;
      const effectiveClientName = authoritativeClientName || tenantName || effectiveClientKey;

      await saveIntegrationTokens({
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        masterSheetId: spreadsheetId,
        tool: "xero",
        tokens: {
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken,
          expiresIn: refreshed.expiresIn
        },
        metadata: {
          tenantId: activeTenantId,
          tenantName: tenantName,
          importedAt: new Date().toISOString()
        }
      });

      console.log(`✅ Integration Import: Successfully migrated Xero for "${effectiveClientName}" [${spreadsheetId}]. Org: "${tenantName}".`);

      return res.status(200).json(attachAccessToken({
        success: true,
        tool: "xero",
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        tenantId: activeTenantId,
        tenantName: tenantName,
        expiresIn: refreshed.expiresIn,
        message: `Successfully imported Xero connection into Pulse Central Vault.`
      }, refreshed.accessToken));
    }

    if (cleanTool === "quickbooks" || cleanTool === "qb") {
      if (!refreshToken) {
        return res.status(400).json({ success: false, error: "Missing required refreshToken parameter for QuickBooks." });
      }
      console.log(`📥 Integration Import: Importing existing QuickBooks tokens for sheet: ${spreadsheetId}...`);

      const { realmId = "", qbCompanyId = "" } = req.body;
      const { customClientId, customClientSecret } = resolveCustomOAuthCreds(req.body);
      const rawRealmId = String(realmId || qbCompanyId || "").trim();
      if (!rawRealmId) {
        return res.status(400).json({ success: false, error: "Missing required QuickBooks realmId parameter." });
      }
      let activeRealmId = "";
      try {
        activeRealmId = assertValidQBRealmId(rawRealmId);
        if (!/^\d{5,30}$/.test(activeRealmId)) {
          return res.status(400).json({ success: false, error: "Invalid QuickBooks company ID (realmId)." });
        }
      } catch (qbErr) {
        return res.status(400).json({ success: false, error: qbErr.message });
      }

      // Validate and refresh token with Intuit
      const refreshed = await refreshQBTokens(refreshToken, customClientId, customClientSecret);

      // Resolve & verify Company Name via QuickBooks API (fail closed on 401/403)
      const info = await getQBCompanyInfo(refreshed.accessToken, activeRealmId);
      if (info?.authErrorStatus === 401 || info?.authErrorStatus === 403) {
        return res.status(401).json({
          success: false,
          error: "Provided QuickBooks credentials could not be verified with Intuit API.",
        });
      }
      const companyName = info?.companyName || "";

      const effectiveClientKey = authoritativeClientName || companyName || spreadsheetId;
      const effectiveClientName = authoritativeClientName || companyName || effectiveClientKey;

      await saveIntegrationTokens({
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        masterSheetId: spreadsheetId,
        tool: "quickbooks",
        tokens: {
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken,
          expiresIn: refreshed.expiresIn
        },
        metadata: {
          realmId: activeRealmId,
          companyName: companyName || effectiveClientName,
          importedAt: new Date().toISOString()
        }
      });

      console.log(`✅ Integration Import: Successfully migrated QuickBooks for "${effectiveClientName}" [${spreadsheetId}]. Company: "${companyName || activeRealmId}".`);

      return res.status(200).json(attachAccessToken({
        success: true,
        tool: "quickbooks",
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        realmId: activeRealmId,
        companyName: companyName || activeRealmId,
        expiresIn: refreshed.expiresIn,
        message: `Successfully imported QuickBooks connection into Pulse Central Vault.`
      }, refreshed.accessToken));
    }

    if (cleanTool === "monday") {
      console.log(`📥 Integration Import: Importing existing Monday.com tokens for sheet: ${spreadsheetId}...`);

      const { accessToken: rawAccessToken = "", token = "", apiKey = "" } = req.body;
      const { customClientId, customClientSecret } = resolveCustomOAuthCreds(req.body);
      let activeAccessToken = rawAccessToken || token || apiKey || "";
      let activeRefreshToken = refreshToken || "";

      if (!activeAccessToken && activeRefreshToken) {
        const refreshed = await refreshMondayTokens(activeRefreshToken, customClientId, customClientSecret);
        activeAccessToken = refreshed.accessToken;
        activeRefreshToken = refreshed.refreshToken;
      }

      let accountInfo = null;
      if (activeAccessToken) {
        accountInfo = await getMondayAccountInfo(activeAccessToken);
      }

      if (!accountInfo || !accountInfo.accountId) {
        console.error(`🚨 Integration Import: Rejected Monday.com import for ${spreadsheetId} - credentials could not be verified with Monday.com API.`);
        return res.status(401).json({
          success: false,
          error: "Provided Monday.com credentials could not be verified with Monday.com API. Re-authorization required via PMA > Integrations."
        });
      }

      const effectiveClientKey = authoritativeClientName || accountInfo?.accountName || spreadsheetId;
      const effectiveClientName = authoritativeClientName || accountInfo?.accountName || effectiveClientKey;

      await saveIntegrationTokens({
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        masterSheetId: spreadsheetId,
        tool: "monday",
        tokens: {
          accessToken: activeAccessToken,
          refreshToken: activeRefreshToken,
          expiresIn: 2592000
        },
        metadata: {
          accountId: accountInfo?.accountId || "",
          accountName: accountInfo?.accountName || effectiveClientName,
          userName: accountInfo?.userName || "",
          userEmail: accountInfo?.userEmail || "",
          importedAt: new Date().toISOString()
        }
      });

      console.log(`✅ Integration Import: Successfully migrated Monday.com for "${effectiveClientName}" [${spreadsheetId}].`);

      return res.status(200).json(attachAccessToken({
        success: true,
        tool: "monday",
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        accountName: accountInfo?.accountName || effectiveClientName,
        message: `Successfully imported Monday.com connection into Pulse Central Vault.`
      }, activeAccessToken));
    }

    if (cleanTool === "pipedrive") {
      console.log(`📥 Integration Import: Importing existing Pipedrive tokens for sheet: ${spreadsheetId}...`);

      const { accessToken: rawAccessToken = "", token = "", apiToken = "" } = req.body;
      const { customClientId, customClientSecret } = resolveCustomOAuthCreds(req.body);
      let activeAccessToken = rawAccessToken || token || apiToken || "";
      let activeRefreshToken = refreshToken || "";

      if (!activeAccessToken && activeRefreshToken) {
        const refreshed = await refreshPipedriveTokens(activeRefreshToken, customClientId, customClientSecret);
        activeAccessToken = refreshed.accessToken;
        activeRefreshToken = refreshed.refreshToken;
      }

      let accountInfo = null;
      if (activeAccessToken) {
        accountInfo = await getPipedriveAccountInfo(activeAccessToken);
      }

      if (!accountInfo || !accountInfo.companyId) {
        console.error(`🚨 Integration Import: Rejected Pipedrive import for ${spreadsheetId} - credentials could not be verified with Pipedrive API.`);
        return res.status(401).json({
          success: false,
          error: "Provided Pipedrive credentials could not be verified with Pipedrive API. Re-authorization required via PMA > Integrations."
        });
      }

      const effectiveClientKey = authoritativeClientName || accountInfo?.companyName || spreadsheetId;
      const effectiveClientName = authoritativeClientName || accountInfo?.companyName || effectiveClientKey;

      await saveIntegrationTokens({
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        masterSheetId: spreadsheetId,
        tool: "pipedrive",
        tokens: {
          accessToken: activeAccessToken,
          refreshToken: activeRefreshToken,
          expiresIn: 3600
        },
        metadata: {
          companyId: accountInfo?.companyId || "",
          companyName: accountInfo?.companyName || effectiveClientName,
          userName: accountInfo?.userName || "",
          userEmail: accountInfo?.userEmail || "",
          importedAt: new Date().toISOString()
        }
      });

      console.log(`✅ Integration Import: Successfully migrated Pipedrive for "${effectiveClientName}" [${spreadsheetId}].`);

      return res.status(200).json(attachAccessToken({
        success: true,
        tool: "pipedrive",
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        companyName: accountInfo?.companyName || effectiveClientName,
        message: `Successfully imported Pipedrive connection into Pulse Central Vault.`
      }, activeAccessToken));
    }

    if (cleanTool === "clickup") {
      console.log(`📥 Integration Import: Importing existing ClickUp tokens for sheet: ${spreadsheetId}...`);

      const { accessToken: rawAccessToken = "", token = "", apiKey = "" } = req.body;
      const activeAccessToken = rawAccessToken || token || apiKey || "";

      let workspaceInfo = null;
      if (activeAccessToken) {
        workspaceInfo = await getClickUpWorkspaceInfo(activeAccessToken);
      }

      if (!workspaceInfo || (!workspaceInfo.teamId && !workspaceInfo.userId)) {
        console.error(`🚨 Integration Import: Rejected ClickUp import for ${spreadsheetId} - credentials could not be verified with ClickUp API.`);
        return res.status(401).json({
          success: false,
          error: "Provided ClickUp credentials could not be verified with ClickUp API. Re-authorization required via PMA > Integrations."
        });
      }

      const effectiveClientKey = authoritativeClientName || workspaceInfo?.workspaceName || spreadsheetId;
      const effectiveClientName = authoritativeClientName || workspaceInfo?.workspaceName || effectiveClientKey;

      await saveIntegrationTokens({
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        masterSheetId: spreadsheetId,
        tool: "clickup",
        tokens: {
          accessToken: activeAccessToken,
          refreshToken: "",
          expiresIn: 315360000
        },
        metadata: {
          teamId: workspaceInfo?.teamId || "",
          teamName: workspaceInfo?.workspaceName || effectiveClientName,
          userName: workspaceInfo?.userName || "",
          userEmail: workspaceInfo?.userEmail || "",
          importedAt: new Date().toISOString()
        }
      });

      console.log(`✅ Integration Import: Successfully migrated ClickUp for "${effectiveClientName}" [${spreadsheetId}].`);

      return res.status(200).json(attachAccessToken({
        success: true,
        tool: "clickup",
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        teamName: workspaceInfo?.workspaceName || effectiveClientName,
        message: `Successfully imported ClickUp connection into Pulse Central Vault.`
      }, activeAccessToken));
    }

    if (cleanTool === "capsule") {
      console.log(`📥 Integration Import: Importing existing Capsule CRM tokens for sheet: ${spreadsheetId}...`);

      const { accessToken: rawAccessToken = "", token = "", apiKey = "" } = req.body;
      const { customClientId, customClientSecret } = resolveCustomOAuthCreds(req.body);
      let activeAccessToken = rawAccessToken || token || apiKey || "";
      let activeRefreshToken = refreshToken || "";

      if (!activeAccessToken && activeRefreshToken) {
        const refreshed = await refreshCapsuleTokens(activeRefreshToken, customClientId, customClientSecret);
        activeAccessToken = refreshed.accessToken;
        activeRefreshToken = refreshed.refreshToken;
      }

      let accountInfo = null;
      if (activeAccessToken) {
        accountInfo = await getCapsuleAccountInfo(activeAccessToken);
      }

      if (!accountInfo || (!accountInfo.siteName && !accountInfo.userId)) {
        console.error(`🚨 Integration Import: Rejected Capsule CRM import for ${spreadsheetId} - credentials could not be verified with Capsule API.`);
        return res.status(401).json({
          success: false,
          error: "Provided Capsule CRM credentials could not be verified with Capsule API. Re-authorization required via PMA > Integrations."
        });
      }

      const effectiveClientKey = authoritativeClientName || accountInfo?.siteName || spreadsheetId;
      const effectiveClientName = authoritativeClientName || accountInfo?.siteName || effectiveClientKey;

      await saveIntegrationTokens({
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        masterSheetId: spreadsheetId,
        tool: "capsule",
        tokens: {
          accessToken: activeAccessToken,
          refreshToken: activeRefreshToken,
          expiresIn: 7200
        },
        metadata: {
          siteName: accountInfo?.siteName || effectiveClientName,
          siteUrl: accountInfo?.siteUrl || "",
          userName: accountInfo?.userName || "",
          userEmail: accountInfo?.userEmail || "",
          importedAt: new Date().toISOString()
        }
      });

      console.log(`✅ Integration Import: Successfully migrated Capsule CRM for "${effectiveClientName}" [${spreadsheetId}].`);

      return res.status(200).json(attachAccessToken({
        success: true,
        tool: "capsule",
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        siteName: accountInfo?.siteName || effectiveClientName,
        message: `Successfully imported Capsule CRM connection into Pulse Central Vault.`
      }, activeAccessToken));
    }

    if (cleanTool === "attio") {
      const { accessToken: rawAccessToken = "", token = "", apiKey = "" } = req.body;
      const { customClientId, customClientSecret } = resolveCustomOAuthCreds(req.body);
      let activeAccessToken = rawAccessToken || token || apiKey || "";
      let activeRefreshToken = refreshToken || "";
      if (!activeAccessToken && activeRefreshToken) {
        const refreshed = await refreshAttioTokens(activeRefreshToken, customClientId, customClientSecret);
        activeAccessToken = refreshed.accessToken;
        activeRefreshToken = refreshed.refreshToken;
      }
      const workspaceInfo = activeAccessToken ? await getAttioWorkspaceInfo(activeAccessToken) : null;
      if (!workspaceInfo || (!workspaceInfo.workspaceId && !workspaceInfo.workspaceName)) {
        return res.status(401).json({
          success: false,
          error: "Provided Attio credentials could not be verified with Attio API. Re-authorization required via PMA > Integrations.",
        });
      }
      const effectiveClientKey = authoritativeClientName || workspaceInfo.workspaceName || spreadsheetId;
      const effectiveClientName = authoritativeClientName || workspaceInfo.workspaceName || effectiveClientKey;
      await saveIntegrationTokens({
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        masterSheetId: spreadsheetId,
        tool: "attio",
        tokens: { accessToken: activeAccessToken, refreshToken: activeRefreshToken, expiresIn: 315360000 },
        metadata: {
          workspaceName: workspaceInfo.workspaceName || effectiveClientName,
          workspaceId: workspaceInfo.workspaceId || "",
          workspaceSlug: workspaceInfo.workspaceSlug || "",
          importedAt: new Date().toISOString(),
        },
      });
      return res.status(200).json(attachAccessToken({
        success: true,
        tool: "attio",
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        workspaceName: workspaceInfo.workspaceName || effectiveClientName,
        message: "Successfully imported Attio connection into Pulse Central Vault.",
      }, activeAccessToken));
    }

    if (cleanTool === "zoho") {
      const { accessToken: rawAccessToken = "", token = "", apiKey = "", accountsServer = "", apiDomain = "" } = req.body;
      const { customClientId, customClientSecret } = resolveCustomOAuthCreds(req.body);
      const safeAccountsServer = assertValidZohoAccountsServer(accountsServer);
      const safeApiDomain = assertValidZohoApiDomain(apiDomain);
      let activeAccessToken = rawAccessToken || token || apiKey || "";
      let activeRefreshToken = refreshToken || "";
      if (!activeAccessToken && activeRefreshToken) {
        const refreshed = await refreshZohoTokens(activeRefreshToken, safeAccountsServer, customClientId, customClientSecret);
        activeAccessToken = refreshed.accessToken;
        activeRefreshToken = refreshed.refreshToken;
      }
      const accountInfo = activeAccessToken ? await getZohoAccountInfo(activeAccessToken, safeApiDomain) : null;
      if (!accountInfo || (!accountInfo.organizationName && !accountInfo.organizationId && !accountInfo.userEmail)) {
        return res.status(401).json({
          success: false,
          error: "Provided Zoho CRM credentials could not be verified with Zoho CRM API. Re-authorization required via PMA > Integrations.",
        });
      }
      const effectiveClientKey = authoritativeClientName || accountInfo.organizationName || spreadsheetId;
      const effectiveClientName = authoritativeClientName || accountInfo.organizationName || effectiveClientKey;
      await saveIntegrationTokens({
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        masterSheetId: spreadsheetId,
        tool: "zoho",
        tokens: { accessToken: activeAccessToken, refreshToken: activeRefreshToken, expiresIn: 3600 },
        metadata: {
          organizationName: accountInfo.organizationName || effectiveClientName,
          organizationId: accountInfo.organizationId || "",
          userName: accountInfo.userName || "",
          userEmail: accountInfo.userEmail || "",
          apiDomain: accountInfo.apiDomain || safeApiDomain,
          accountsServer: safeAccountsServer,
          importedAt: new Date().toISOString(),
        },
      });
      return res.status(200).json(attachAccessToken({
        success: true,
        tool: "zoho",
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        organizationName: accountInfo.organizationName || effectiveClientName,
        message: "Successfully imported Zoho CRM connection into Pulse Central Vault.",
      }, activeAccessToken));
    }

    if (cleanTool === "notion") {
      const { accessToken: rawAccessToken = "", token = "", apiKey = "" } = req.body;
      const { customClientId, customClientSecret } = resolveCustomOAuthCreds(req.body);
      let activeAccessToken = rawAccessToken || token || apiKey || "";
      let activeRefreshToken = refreshToken || "";
      if (!activeAccessToken && activeRefreshToken) {
        const refreshed = await refreshNotionTokens(activeRefreshToken, customClientId, customClientSecret);
        activeAccessToken = refreshed.accessToken;
        activeRefreshToken = refreshed.refreshToken;
      }
      const workspaceInfo = activeAccessToken ? await getNotionWorkspaceInfo(activeAccessToken) : null;
      if (!workspaceInfo || (!workspaceInfo.workspaceId && !workspaceInfo.workspaceName && !workspaceInfo.botId)) {
        return res.status(401).json({
          success: false,
          error: "Provided Notion credentials could not be verified with Notion API. Re-authorization required via PMA > Integrations.",
        });
      }
      const effectiveClientKey = authoritativeClientName || workspaceInfo.workspaceName || spreadsheetId;
      const effectiveClientName = authoritativeClientName || workspaceInfo.workspaceName || effectiveClientKey;
      await saveIntegrationTokens({
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        masterSheetId: spreadsheetId,
        tool: "notion",
        tokens: {
          accessToken: activeAccessToken,
          refreshToken: activeRefreshToken,
          expiresIn: activeRefreshToken ? 3600 : 315360000,
        },
        metadata: {
          workspaceName: workspaceInfo.workspaceName || effectiveClientName,
          workspaceId: workspaceInfo.workspaceId || "",
          botId: workspaceInfo.botId || "",
          userName: workspaceInfo.userName || "",
          userEmail: workspaceInfo.userEmail || "",
          importedAt: new Date().toISOString(),
        },
      });
      return res.status(200).json(attachAccessToken({
        success: true,
        tool: "notion",
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        workspaceName: workspaceInfo.workspaceName || effectiveClientName,
        message: "Successfully imported Notion connection into Pulse Central Vault.",
      }, activeAccessToken));
    }

    if (cleanTool === "airtable") {
      const { accessToken: rawAccessToken = "", token = "", apiKey = "" } = req.body;
      const { customClientId, customClientSecret } = resolveCustomOAuthCreds(req.body);
      let activeAccessToken = rawAccessToken || token || apiKey || "";
      let activeRefreshToken = refreshToken || "";
      if (!activeAccessToken && activeRefreshToken) {
        const refreshed = await refreshAirtableTokens(activeRefreshToken, customClientId, customClientSecret);
        activeAccessToken = refreshed.accessToken;
        activeRefreshToken = refreshed.refreshToken;
      }
      const accountInfo = activeAccessToken ? await getAirtableAccountInfo(activeAccessToken) : null;
      if (!accountInfo || (!accountInfo.userId && !accountInfo.userEmail && !accountInfo.baseId)) {
        return res.status(401).json({
          success: false,
          error: "Provided Airtable credentials could not be verified with Airtable API. Re-authorization required via PMA > Integrations.",
        });
      }
      const accountName = accountInfo.baseName || accountInfo.userEmail || authoritativeClientName || spreadsheetId;
      const effectiveClientKey = authoritativeClientName || accountName;
      const effectiveClientName = authoritativeClientName || accountName;
      await saveIntegrationTokens({
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        masterSheetId: spreadsheetId,
        tool: "airtable",
        tokens: { accessToken: activeAccessToken, refreshToken: activeRefreshToken, expiresIn: 3600 },
        metadata: {
          accountName,
          baseName: accountInfo.baseName || "",
          baseId: accountInfo.baseId || "",
          userId: accountInfo.userId || "",
          userEmail: accountInfo.userEmail || "",
          importedAt: new Date().toISOString(),
        },
      });
      return res.status(200).json(attachAccessToken({
        success: true,
        tool: "airtable",
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        accountName,
        message: "Successfully imported Airtable connection into Pulse Central Vault.",
      }, activeAccessToken));
    }

    if (cleanTool === "asana") {
      const { accessToken: rawAccessToken = "", token = "", apiKey = "" } = req.body;
      const { customClientId, customClientSecret } = resolveCustomOAuthCreds(req.body);
      let activeAccessToken = rawAccessToken || token || apiKey || "";
      let activeRefreshToken = refreshToken || "";
      if (!activeAccessToken && activeRefreshToken) {
        const refreshed = await refreshAsanaTokens(activeRefreshToken, customClientId, customClientSecret);
        activeAccessToken = refreshed.accessToken;
        activeRefreshToken = refreshed.refreshToken;
      }
      const accountInfo = activeAccessToken ? await getAsanaAccountInfo(activeAccessToken) : null;
      if (!accountInfo || (!accountInfo.workspaceId && !accountInfo.workspaceName && !accountInfo.userEmail)) {
        return res.status(401).json({
          success: false,
          error: "Provided Asana credentials could not be verified with Asana API. Re-authorization required via PMA > Integrations.",
        });
      }
      const effectiveClientKey = authoritativeClientName || accountInfo.workspaceName || spreadsheetId;
      const effectiveClientName = authoritativeClientName || accountInfo.workspaceName || effectiveClientKey;
      await saveIntegrationTokens({
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        masterSheetId: spreadsheetId,
        tool: "asana",
        tokens: { accessToken: activeAccessToken, refreshToken: activeRefreshToken, expiresIn: 3600 },
        metadata: {
          workspaceName: accountInfo.workspaceName || effectiveClientName,
          workspaceId: accountInfo.workspaceId || "",
          userName: accountInfo.userName || "",
          userEmail: accountInfo.userEmail || "",
          userId: accountInfo.userId || "",
          importedAt: new Date().toISOString(),
        },
      });
      return res.status(200).json(attachAccessToken({
        success: true,
        tool: "asana",
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        workspaceName: accountInfo.workspaceName || effectiveClientName,
        message: "Successfully imported Asana connection into Pulse Central Vault.",
      }, activeAccessToken));
    }

    if (cleanTool === "close") {
      console.log(`📥 Integration Import: Importing existing Close CRM tokens for sheet: ${spreadsheetId}...`);

      const { accessToken: rawAccessToken = "", token = "", apiKey = "" } = req.body;
      const { customClientId, customClientSecret } = resolveCustomOAuthCreds(req.body);
      let activeAccessToken = rawAccessToken || token || apiKey || "";
      let activeRefreshToken = refreshToken || "";

      if (!activeAccessToken && activeRefreshToken) {
        const refreshed = await refreshCloseTokens(activeRefreshToken, customClientId, customClientSecret);
        activeAccessToken = refreshed.accessToken;
        activeRefreshToken = refreshed.refreshToken;
      }

      let accountInfo = null;
      if (activeAccessToken) {
        accountInfo = await getCloseAccountInfo(activeAccessToken);
      }

      if (!accountInfo || (!accountInfo.userId && !accountInfo.organizationId)) {
        console.error(`🚨 Integration Import: Rejected Close CRM import for ${spreadsheetId} - credentials could not be verified with Close API.`);
        return res.status(401).json({
          success: false,
          error: "Provided Close CRM credentials could not be verified with Close API. Re-authorization required via PMA > Integrations."
        });
      }

      const effectiveClientKey = authoritativeClientName || accountInfo?.organizationName || spreadsheetId;
      const effectiveClientName = authoritativeClientName || accountInfo?.organizationName || effectiveClientKey;

      await saveIntegrationTokens({
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        masterSheetId: spreadsheetId,
        tool: "close",
        tokens: {
          accessToken: activeAccessToken,
          refreshToken: activeRefreshToken,
          expiresIn: 2592000
        },
        metadata: {
          organizationId: accountInfo?.organizationId || "",
          organizationName: accountInfo?.organizationName || effectiveClientName,
          userName: accountInfo?.userName || "",
          userEmail: accountInfo?.userEmail || "",
          importedAt: new Date().toISOString()
        }
      });

      console.log(`✅ Integration Import: Successfully migrated Close CRM for "${effectiveClientName}" [${spreadsheetId}].`);

      return res.status(200).json(attachAccessToken({
        success: true,
        tool: "close",
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        organizationName: accountInfo?.organizationName || effectiveClientName,
        message: `Successfully imported Close CRM connection into Pulse Central Vault.`
      }, activeAccessToken));
    }

    if (cleanTool === "hubspot") {
      console.log(`📥 Integration Import: Importing existing HubSpot tokens for sheet: ${spreadsheetId}...`);

      const { accessToken: rawAccessToken = "", token = "", apiKey = "" } = req.body;
      const { customClientId, customClientSecret } = resolveCustomOAuthCreds(req.body);
      let activeAccessToken = rawAccessToken || token || apiKey || "";
      let activeRefreshToken = refreshToken || "";

      if (!activeAccessToken && activeRefreshToken) {
        const refreshed = await refreshHubSpotTokens(activeRefreshToken, customClientId, customClientSecret);
        activeAccessToken = refreshed.accessToken;
        activeRefreshToken = refreshed.refreshToken;
      }

      let accountInfo = null;
      if (activeAccessToken) {
        accountInfo = await getHubSpotAccountInfo(activeAccessToken);
      }

      if (!accountInfo || (!accountInfo.portalId && !accountInfo.hubId)) {
        console.error(`🚨 Integration Import: Rejected HubSpot import for ${spreadsheetId} - credentials could not be verified with HubSpot API.`);
        return res.status(401).json({
          success: false,
          error: "Provided HubSpot credentials could not be verified with HubSpot API. Re-authorization required via PMA > Integrations."
        });
      }

      const effectiveClientKey = authoritativeClientName || accountInfo?.accountName || spreadsheetId;
      const effectiveClientName = authoritativeClientName || accountInfo?.accountName || effectiveClientKey;

      await saveIntegrationTokens({
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        masterSheetId: spreadsheetId,
        tool: "hubspot",
        tokens: {
          accessToken: activeAccessToken,
          refreshToken: activeRefreshToken,
          expiresIn: 1800
        },
        metadata: {
          portalId: accountInfo?.portalId || "",
          hubId: accountInfo?.hubId || "",
          accountName: accountInfo?.accountName || effectiveClientName,
          userEmail: accountInfo?.userEmail || "",
          accountType: accountInfo?.accountType || "",
          importedAt: new Date().toISOString()
        }
      });

      console.log(`✅ Integration Import: Successfully migrated HubSpot for "${effectiveClientName}" [${spreadsheetId}].`);

      return res.status(200).json(attachAccessToken({
        success: true,
        tool: "hubspot",
        clientKey: effectiveClientKey,
        clientName: effectiveClientName,
        accountName: accountInfo?.accountName || effectiveClientName,
        message: `Successfully imported HubSpot connection into Pulse Central Vault.`
      }, activeAccessToken));
    }

    return res.status(400).json({ success: false, error: `Tool "${tool}" is not supported for import.` });

  } catch (err) {
    console.error("Integration Import failure:", err.message);
    return res.status(400).json({
      success: false,
      error: `Failed to import credentials: ${err.message}`
    });
  }
}
