/**
 * ============================================================================
 * TOKEN BROKER API ROUTE: /api/integrations/token
 * ============================================================================
 * 
 * Provides an authenticated token vending machine for Google Apps Script (GAS)
 * and internal Pulse background jobs.
 * 
 * Security Features:
 * - Requires Bearer authentication via PULSE_INTERNAL_SECRET.
 * - Resolves client credentials via spreadsheetId or clientKey.
 * - Handles automated rolling refresh cycles (Xero, etc.) behind the scenes.
 * - Never returns permanent refresh tokens or client secrets to callers.
 * - Only returns short-lived, ready-to-use access tokens and tenant IDs.
 */

import crypto from "crypto";
import {
  getIntegrationTokens,
  updateRefreshedTokens,
  markIntegrationReconnectRequired,
  getSharedXeroGrant,
  updateSharedXeroGrantTokens,
  refreshWithConcurrencyLock,
  refreshStoredIntegrationToken,
  isOAuthReconnectError
} from "../../../services/vaultService.js";
import { refreshXeroTokens } from "../../../services/xeroService.js";
import { refreshQBTokens, assertValidQBRealmId } from "../../../services/quickbooksService.js";
import { fetchQuickBooksWithRetry_ } from "../../../services/nativeConnectorUtils.js";
import { refreshMondayTokens } from "../../../services/mondayService.js";
import { refreshPipedriveTokens } from "../../../services/pipedriveService.js";
import { refreshCapsuleTokens } from "../../../services/capsuleService.js";
import { refreshCloseTokens } from "../../../services/closeService.js";
import { refreshHubSpotTokens } from "../../../services/hubspotService.js";
import { refreshGoogleSheetTokens } from "../../../services/googleSheetService.js";
import { refreshExcelTokens } from "../../../services/excelIntegrationService.js";
import { resolveLiveSessionUser, safeCompareSecret, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { redisClient } from "../../../services/redisClient.js";
import { getSheetsClient, extractSheetIdFromUrl } from "../../../services/sheetsClient.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";
import {
  resolveClientNameBySheetId,
  resolveMasterSheetIdByClientName,
  assertSetupClientSheetBinding,
  verifyUserAuthorizedForSheet,
  isUserAuthorizedForClient,
  matchesClientName,
  canAccessPma,
  isReadOnlySession,
  resolveClientById,
  isUuidString,
} from "../../../services/userPermissions.js";

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  res.setHeader("Cache-Control", "private, no-store");

  const ipRl = await checkRateLimit("int-token-ip", getTrustedClientIp(req), 120, 60);
  if (!ipRl.allowed) {
    return res.status(429).json({ success: false, error: "Too many token requests. Please retry shortly." });
  }
  const rl = await checkRateLimit(
    "int-token",
    `${getTrustedClientIp(req)}:${req.query.spreadsheetId || req.body?.spreadsheetId || req.query.clientKey || req.body?.clientKey || "global"}`,
    120,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many token requests. Please retry shortly." });
  }

  // 1. Verify Authentication: Client-Specific Secret (Master Sheet) OR Authorized PMA Session (verify=true only)
  const authHeader = req.headers.authorization || "";
  const tokenMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const providedSecret = tokenMatch ? tokenMatch[1].trim() : (req.body?.secret || "");

  const expectedSecret = process.env.PULSE_INTERNAL_SECRET || "";
  const isMasterSecretValid = Boolean(expectedSecret && providedSecret && safeCompareSecret(providedSecret, expectedSecret));

  // Client-specific secret sent in custom header (or body fallback)
  const providedClientSecret = String(
    req.headers["x-pulse-client-secret"] ||
    req.headers["x-client-secret"] ||
    req.body?.clientSecret ||
    ""
  ).trim();

  req.isSystemAuthorized = Boolean(providedClientSecret || isMasterSecretValid);
  const sessionUser = req.isSystemAuthorized ? null : await resolveLiveSessionUser(req, res);
  installSheetIdBoundary(req, res, sessionUser);

  // 2. Parse Target Integration & Client Identifier (after ws_ token boundary unwrapping)
  const tool = String(req.query.tool || req.body?.tool || "xero").trim().toLowerCase();
  const reqClientId = String(req.query.clientId || req.body?.clientId || "").trim();
  const rawSpreadsheetId = req.query.spreadsheetId || req.query.sheetId || req.body?.spreadsheetId || req.body?.sheetId || "";
  let spreadsheetId = rawSpreadsheetId ? (extractSheetIdFromUrl(String(rawSpreadsheetId).trim()) || String(rawSpreadsheetId).trim()) : "";
  let clientKey = String(req.query.clientKey || req.query.clientName || req.body?.clientKey || req.body?.clientName || "").trim();
  const shouldVerify = req.query.verify === "true" || req.query.test === "true" || req.body?.verify === true;

  if (reqClientId) {
    if (!isUuidString(reqClientId)) {
      return res.status(403).json({ success: false, error: "Forbidden: Invalid workspace identifier." });
    }
    const byId = await resolveClientById(reqClientId);
    if (!byId || !byId.clientName) {
      return res.status(403).json({ success: false, error: "Forbidden: Unrecognized workspace." });
    }
    if (clientKey && !matchesClientName(clientKey, byId.clientName)) {
      return res.status(403).json({ success: false, error: "Forbidden: Client identifier mismatch for workspace." });
    }
    if (!clientKey) clientKey = byId.clientName;
    if (!spreadsheetId && byId.masterSheetId) spreadsheetId = byId.masterSheetId;
  }

  if (!spreadsheetId && !clientKey) {
    return res.status(400).json({ success: false, error: "Missing clientId, spreadsheetId or clientKey parameter." });
  }

  let isAuthorized = false;
  let isBrowserSessionCall = false;
  let canonicalSpreadsheetId = spreadsheetId;
  let authoritativeClientKey = clientKey;

  if (providedClientSecret) {
    const sheets = await getSheetsClient();
    let resolvedSheetClient = null;
    if (canonicalSpreadsheetId) {
      resolvedSheetClient = await resolveClientNameBySheetId(sheets, canonicalSpreadsheetId);
      if (!resolvedSheetClient) {
        console.warn(`🚨 Token Broker: Unrecognized spreadsheetId ("${canonicalSpreadsheetId}").`);
        return res.status(isMasterSecretValid ? 403 : 401).json({
          success: false,
          error: isMasterSecretValid ? "Forbidden: Unrecognized spreadsheet ID." : "Unauthorized: Invalid credentials.",
        });
      }
      if (clientKey && !matchesClientName(clientKey, resolvedSheetClient)) {
        console.warn(`🚨 Token Broker: Mismatched clientKey ("${clientKey}") and spreadsheetId ("${canonicalSpreadsheetId}" -> "${resolvedSheetClient}").`);
        return res.status(isMasterSecretValid ? 403 : 401).json({
          success: false,
          error: isMasterSecretValid ? "Forbidden: Client identifier does not match spreadsheet ID." : "Unauthorized: Invalid credentials.",
        });
      }
      authoritativeClientKey = resolvedSheetClient;
    } else if (clientKey) {
      canonicalSpreadsheetId = await resolveMasterSheetIdByClientName(sheets, clientKey);
      if (canonicalSpreadsheetId) {
        resolvedSheetClient = await resolveClientNameBySheetId(sheets, canonicalSpreadsheetId);
        if (resolvedSheetClient) authoritativeClientKey = resolvedSheetClient;
      }
    }

    if (!canonicalSpreadsheetId) {
      return res.status(isMasterSecretValid ? 400 : 401).json({
        success: false,
        error: isMasterSecretValid ? "Could not resolve canonical Master Sheet ID for token request." : "Unauthorized: Invalid credentials.",
      });
    }

    const redisSecretKey = `pulse:client_secret:${canonicalSpreadsheetId}`;
    if (!redisClient?.isOpen) {
      return res.status(503).json({ success: false, error: "Authentication store unavailable." });
    }

    let registeredHash = null;
    try {
      registeredHash = await redisClient.get(redisSecretKey);
    } catch (redisErr) {
      console.error("❌ Token Broker: Error checking client secret in Redis:", redisErr.message);
      return res.status(503).json({ success: false, error: "Authentication store error." });
    }

    const providedHash = crypto.createHash("sha256").update(providedClientSecret).digest("hex");
    if (registeredHash) {
      const isMatch = safeCompareSecret(providedHash, registeredHash) || safeCompareSecret(providedClientSecret, registeredHash);
      if (isMatch) {
        isAuthorized = true;
        // Auto-migrate raw plaintext pcs_ secret in Redis to sha256 hash
        if (registeredHash.startsWith("pcs_")) {
          await redisClient.set(redisSecretKey, providedHash).catch(() => { });
        }
      } else {
        console.warn(`🚨 Token Broker: Invalid client-specific secret presented for ${canonicalSpreadsheetId}.`);
        return res.status(401).json({
          success: false,
          error: isMasterSecretValid ? "Unauthorized: Invalid client-specific secret." : "Unauthorized: Invalid credentials.",
        });
      }
    } else {
      // Initial TOFU registration: requires valid ecosystem master secret AND verified Master Sheet in AutoUpdates
      const registeredClientName = await resolveClientNameBySheetId(sheets, canonicalSpreadsheetId);
      if (isMasterSecretValid && registeredClientName) {
        try {
          await redisClient.set(redisSecretKey, providedHash);
          console.log(`✅ Token Broker: Registered new client-specific secret for ${canonicalSpreadsheetId} (${registeredClientName})`);
          isAuthorized = true;
        } catch (regErr) {
          console.error("❌ Token Broker: Failed to persist client secret in Redis:", regErr.message);
          return res.status(503).json({ success: false, error: "Failed to persist client registration." });
        }
      } else {
        console.warn(`🚨 Token Broker: Unauthorized attempt to register client secret for ${canonicalSpreadsheetId}.`);
        return res.status(401).json({
          success: false,
          error: isMasterSecretValid ? "Unauthorized: Valid ecosystem secret and registered Master Sheet required for initial client registration." : "Unauthorized: Invalid credentials.",
        });
      }
    }
  } else if (sessionUser) {
    if (String(req.headers["sec-fetch-site"] || "").toLowerCase() === "cross-site") {
      return res.status(403).json({ success: false, error: "Forbidden: Cross-site request blocked." });
    }
    if ((req.method === "POST" || req.headers.origin || req.headers.referer) && !assertTrustedOrigin(req, res)) return;
    if (isReadOnlySession(sessionUser) || !canAccessPma(sessionUser)) {
      return res.status(403).json({ success: false, error: "Forbidden: Active PMA staff session required." });
    }
    if (!shouldVerify) {
      return res.status(403).json({ success: false, error: "Forbidden: Browser sessions may only invoke live connection verification (verify=true)." });
    }
    if (reqClientId || canonicalSpreadsheetId || clientKey) {
      const sheets = await getSheetsClient();
      const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
        clientId: reqClientId,
        clientName: clientKey,
        masterSheetId: canonicalSpreadsheetId,
        sheets,
      });
      if (!bindAuth.authorized) {
        return res.status(bindAuth.status || 403).json({ success: false, error: bindAuth.error });
      }
      if (!authoritativeClientKey && bindAuth.clientName) {
        authoritativeClientKey = bindAuth.clientName;
      }
      if (!canonicalSpreadsheetId && bindAuth.masterSheetId) {
        canonicalSpreadsheetId = bindAuth.masterSheetId;
      }
    } else if (!sessionUser.isAdmin) {
      return res.status(403).json({ success: false, error: "Forbidden: Not authorized for this client." });
    }
    isAuthorized = true;
    isBrowserSessionCall = true;
  } else {
    console.warn(`🚨 Token Broker: Missing client-specific secret for ${spreadsheetId || clientKey}.`);
    return res.status(401).json({
      success: false,
      error: "Unauthorized: Client-specific secret (X-Pulse-Client-Secret) is required."
    });
  }

  if (!isAuthorized) {
    console.warn("🚨 Token Broker: Unauthorized attempt to request integration token.");
    return res.status(401).json({ success: false, error: "Unauthorized: Invalid internal secret or admin session required." });
  }

  const callerIsAdmin = Boolean(
    isMasterSecretValid ||
    (sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"))
  );

  // Strip raw accessToken (and raw upstream/exception diagnostics for non-admins) on browser session calls
  if (isBrowserSessionCall) {
    const origJson = res.json.bind(res);
    res.json = (body) => {
      if (body && typeof body === "object") {
        let next = { ...body };
        if ("accessToken" in next) {
          delete next.accessToken;
        }
        if (!callerIsAdmin) {
          if ("lastError" in next) {
            next.lastError = null;
          }
          if (next.success === false && typeof next.error === "string") {
            next.error = next.reconnectRequired
              ? `Connection requires re-authorization. Please reconnect ${tool || "the integration"}.`
              : "Failed to verify integration connection. Please check settings or reconnect.";
          }
        }
        return origJson(next);
      }
      return origJson(body);
    };
  }

  try {
    // 3. Fetch from Vault using verified canonical identifiers
    const record = await getIntegrationTokens({
      clientKey: authoritativeClientKey,
      masterSheetId: canonicalSpreadsheetId || spreadsheetId,
      tool
    });

    if (!record || !record.tokens || !record.tokens.accessToken) {
      return res.status(404).json({
        success: false,
        error: `No active ${tool} connection found for this client.`,
        reconnectRequired: true
      });
    }

    if (record.reconnectRequired && !shouldVerify) {
      return res.status(401).json({
        success: false,
        error: `Connection to ${tool} requires re-authorization. Please visit PMA > Integrations.`,
        reconnectRequired: true,
        lastError: record.lastError || null
      });
    }

    let accessToken = record.tokens.accessToken;
    let expiresIn = Math.max(0, Math.round(((record.expiresAt || 0) - Date.now()) / 1000));

    // 4. Token Freshness Evaluation (Buffer: 5 minutes)
    const isExpiringSoon = expiresIn < 300;

    if (isExpiringSoon && tool === "xero") {
      const lockKey = record.isSharedGrant ? "xero:shared" : `xero:${record.clientKey}`;

      try {
        const refreshResult = await refreshWithConcurrencyLock(lockKey, async () => {
          if (record.isSharedGrant) {
            console.log(`🔄 Token Broker: Shared Xero token expiring (${expiresIn}s). Checking latest shared grant...`);
            const latestShared = await getSharedXeroGrant({ bypassL1: true });
            const latestExpiresIn = Math.max(0, Math.round(((latestShared?.expiresAt || 0) - Date.now()) / 1000));

            if (latestExpiresIn >= 300) {
              console.log(`✅ Token Broker: Using already-refreshed shared Xero token (${Math.round(latestExpiresIn / 60)}m left).`);
              return {
                accessToken: latestShared.tokens.accessToken,
                expiresIn: latestExpiresIn
              };
            }

            const refreshToken = latestShared?.tokens?.refreshToken;
            if (!refreshToken) {
              throw new Error("No refresh token available on Central Shared Xero Grant. Please re-authorize in Pulse.");
            }

            const refreshed = await refreshXeroTokens(refreshToken);
            await updateSharedXeroGrantTokens(refreshed);
            console.log(`✅ Token Broker: Successfully refreshed Central Shared Xero Grant. Fresh for ${Math.round(refreshed.expiresIn / 60)}m.`);
            return {
              accessToken: refreshed.accessToken,
              expiresIn: refreshed.expiresIn
            };
          } else {
            console.log(`🔄 Token Broker: Dedicated Xero token for ${record.clientKey} expiring (${expiresIn}s). Checking freshness...`);
            const latestDedicated = await getIntegrationTokens({ clientKey: record.clientKey, tool: "xero", bypassL1: true });
            const latestExpiresIn = Math.max(0, Math.round(((latestDedicated?.expiresAt || 0) - Date.now()) / 1000));

            if (latestExpiresIn >= 300) {
              console.log(`✅ Token Broker: Using already-refreshed dedicated Xero token for ${record.clientKey} (${Math.round(latestExpiresIn / 60)}m left).`);
              return {
                accessToken: latestDedicated.tokens.accessToken,
                expiresIn: latestExpiresIn
              };
            }

            if (!latestDedicated?.tokens?.refreshToken) {
              throw new Error("No refresh token available for dedicated connection. Please re-authorize in Pulse.");
            }

            const refreshed = await refreshXeroTokens(latestDedicated.tokens.refreshToken);
            await updateRefreshedTokens({
              clientKey: record.clientKey,
              tool: "xero",
              tokens: refreshed
            });
            console.log(`✅ Token Broker: Successfully refreshed dedicated Xero token for ${record.clientKey}. Fresh for ${Math.round(refreshed.expiresIn / 60)}m.`);
            return {
              accessToken: refreshed.accessToken,
              expiresIn: refreshed.expiresIn
            };
          }
        }, async () => {
          if (record.isSharedGrant) {
            const latestShared = await getSharedXeroGrant({ bypassL1: true });
            const latestExpiresIn = Math.max(0, Math.round(((latestShared?.expiresAt || 0) - Date.now()) / 1000));
            return latestShared?.tokens?.accessToken ? { accessToken: latestShared.tokens.accessToken, expiresIn: latestExpiresIn } : null;
          } else {
            const latestDedicated = await getIntegrationTokens({ clientKey: record.clientKey, tool: "xero", bypassL1: true });
            const latestExpiresIn = Math.max(0, Math.round(((latestDedicated?.expiresAt || 0) - Date.now()) / 1000));
            return latestDedicated?.tokens?.accessToken ? { accessToken: latestDedicated.tokens.accessToken, expiresIn: latestExpiresIn } : null;
          }
        });

        accessToken = refreshResult.accessToken;
        expiresIn = refreshResult.expiresIn;
      } catch (refreshErr) {
        console.error(`🚨 Token Broker: Refresh failed for [${lockKey}]:`, refreshErr.message);
        const errMsg = String(refreshErr.message || "").toLowerCase();
        const isAuthFailure = errMsg.includes("invalid_grant") || errMsg.includes("consumed") || errMsg.includes("unauthorized") || errMsg.includes("re-authorize");
        if (isAuthFailure) {
          try {
            await markIntegrationReconnectRequired({
              clientKey: record.clientKey,
              tool: "xero",
              error: refreshErr.message,
              isSharedGrant: Boolean(record.isSharedGrant)
            });
          } catch (_) { }
        }
        return res.status(401).json({
          success: false,
          error: `Failed to refresh Xero connection (${refreshErr.message}). Re-authorization required.`,
          reconnectRequired: isAuthFailure
        });
      }
    } else if (isExpiringSoon && (tool === "quickbooks" || tool === "qb")) {
      const lockKey = `quickbooks:${record.clientKey}`;
      try {
        const refreshResult = await refreshWithConcurrencyLock(
          lockKey,
          async () => {
            console.log(`🔄 Token Broker: QuickBooks token for ${record.clientKey} is expiring in ${expiresIn}s. Triggering automatic refresh...`);
            const latest = await getIntegrationTokens({ clientKey: record.clientKey, tool: "quickbooks", bypassL1: true });
            const latestExpiresIn = Math.max(0, Math.round(((latest?.expiresAt || 0) - Date.now()) / 1000));
            if (latestExpiresIn >= 300) {
              return { accessToken: latest.tokens.accessToken, expiresIn: latestExpiresIn };
            }
            if (!latest?.tokens?.refreshToken) {
              throw new Error("No refresh token available to refresh QuickBooks connection. Please re-authorize in Pulse.");
            }
            const refreshed = await refreshQBTokens(latest.tokens.refreshToken);
            await updateRefreshedTokens({
              clientKey: record.clientKey,
              tool: "quickbooks",
              tokens: refreshed
            });
            console.log(`✅ Token Broker: Successfully refreshed QuickBooks token for ${record.clientKey}. Fresh for ${Math.round(refreshed.expiresIn / 60)}m.`);
            return { accessToken: refreshed.accessToken, expiresIn: refreshed.expiresIn };
          },
          async () => {
            const latest = await getIntegrationTokens({ clientKey: record.clientKey, tool: "quickbooks", bypassL1: true });
            const latestExpiresIn = Math.max(0, Math.round(((latest?.expiresAt || 0) - Date.now()) / 1000));
            return latest?.tokens?.accessToken ? { accessToken: latest.tokens.accessToken, expiresIn: latestExpiresIn } : null;
          }
        );
        accessToken = refreshResult.accessToken;
        expiresIn = refreshResult.expiresIn;
      } catch (refreshErr) {
        const msg = String(refreshErr?.message || refreshErr || "");
        const isPermanentAuthError =
          /invalid_grant|unauthorized_client|invalid refresh token|revoked|401/i.test(msg) &&
          !/TOKEN_REFRESH_CONTENTION|timeout|timed out|ECONN|ENOTFOUND|429|500|502|503|504/i.test(msg);
        console.error(`🚨 Token Broker: QuickBooks refresh failed for ${record.clientKey}:`, msg);
        if (isPermanentAuthError) {
          try {
            await markIntegrationReconnectRequired({
              clientKey: record.clientKey,
              tool: "quickbooks",
              error: msg
            });
          } catch (_) { }
          return res.status(401).json({
            success: false,
            error: `Failed to refresh QuickBooks connection (${msg}). Re-authorization required.`,
            reconnectRequired: true
          });
        }
        return res.status(503).json({
          success: false,
          error: `Temporary QuickBooks refresh failure (${msg}). Please retry.`,
          reconnectRequired: false
        });
      }
    } else if (isExpiringSoon && tool === "pipedrive") {
      if (record.tokens.refreshToken) {
        const lockKey = `pipedrive:${record.clientKey}`;
        try {
          const refreshResult = await refreshWithConcurrencyLock(
            lockKey,
            async () => {
              const latest = await getIntegrationTokens({ clientKey: record.clientKey, tool: "pipedrive", bypassL1: true });
              const latestExpiresIn = Math.max(0, Math.round(((latest?.expiresAt || 0) - Date.now()) / 1000));
              if (latestExpiresIn >= 300) {
                return { accessToken: latest.tokens.accessToken, expiresIn: latestExpiresIn };
              }
              const refreshed = await refreshPipedriveTokens(latest?.tokens?.refreshToken || record.tokens.refreshToken);
              await updateRefreshedTokens({
                clientKey: record.clientKey,
                tool: "pipedrive",
                tokens: refreshed
              });
              console.log(`✅ Token Broker: Successfully refreshed Pipedrive token for ${record.clientKey}.`);
              return { accessToken: refreshed.accessToken, expiresIn: refreshed.expiresIn };
            },
            async () => {
              const latest = await getIntegrationTokens({ clientKey: record.clientKey, tool: "pipedrive", bypassL1: true });
              const latestExpiresIn = Math.max(0, Math.round(((latest?.expiresAt || 0) - Date.now()) / 1000));
              return latest?.tokens?.accessToken ? { accessToken: latest.tokens.accessToken, expiresIn: latestExpiresIn } : null;
            }
          );
          accessToken = refreshResult.accessToken;
          expiresIn = refreshResult.expiresIn;
        } catch (refreshErr) {
          console.error(`🚨 Token Broker: Pipedrive refresh failed for ${record.clientKey}:`, refreshErr.message);
          if (!isOAuthReconnectError(refreshErr)) {
            return res.status(503).json({
              success: false,
              error: `Temporary Pipedrive token refresh failure (${refreshErr.message}). Please retry shortly.`,
              reconnectRequired: false,
              transient: true,
            });
          }
          await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "pipedrive", error: refreshErr.message });
          return res.status(401).json({
            success: false,
            error: `Failed to refresh Pipedrive connection (${refreshErr.message}). Re-authorization required.`,
            reconnectRequired: true
          });
        }
      }
    } else if (isExpiringSoon && tool === "monday") {
      if (record.tokens.refreshToken) {
        const lockKey = `monday:${record.clientKey}`;
        try {
          const refreshResult = await refreshWithConcurrencyLock(
            lockKey,
            async () => {
              const latest = await getIntegrationTokens({ clientKey: record.clientKey, tool: "monday", bypassL1: true });
              const latestExpiresIn = Math.max(0, Math.round(((latest?.expiresAt || 0) - Date.now()) / 1000));
              if (latestExpiresIn >= 300) {
                return { accessToken: latest.tokens.accessToken, expiresIn: latestExpiresIn };
              }
              const refreshed = await refreshMondayTokens(latest?.tokens?.refreshToken || record.tokens.refreshToken);
              await updateRefreshedTokens({
                clientKey: record.clientKey,
                tool: "monday",
                tokens: refreshed
              });
              console.log(`✅ Token Broker: Successfully refreshed Monday.com token for ${record.clientKey}.`);
              return { accessToken: refreshed.accessToken, expiresIn: refreshed.expiresIn };
            },
            async () => {
              const latest = await getIntegrationTokens({ clientKey: record.clientKey, tool: "monday", bypassL1: true });
              const latestExpiresIn = Math.max(0, Math.round(((latest?.expiresAt || 0) - Date.now()) / 1000));
              return latest?.tokens?.accessToken ? { accessToken: latest.tokens.accessToken, expiresIn: latestExpiresIn } : null;
            }
          );
          accessToken = refreshResult.accessToken;
          expiresIn = refreshResult.expiresIn;
        } catch (refreshErr) {
          console.error(`🚨 Token Broker: Monday refresh failed for ${record.clientKey}:`, refreshErr.message);
          if (!isOAuthReconnectError(refreshErr)) {
            return res.status(503).json({
              success: false,
              error: `Temporary Monday.com token refresh failure (${refreshErr.message}). Please retry shortly.`,
              reconnectRequired: false,
              transient: true,
            });
          }
          await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "monday", error: refreshErr.message });
          return res.status(401).json({
            success: false,
            error: `Failed to refresh Monday.com connection (${refreshErr.message}). Re-authorization required.`,
            reconnectRequired: true
          });
        }
      }
    } else if (isExpiringSoon && tool === "capsule") {
      if (record.tokens.refreshToken) {
        const lockKey = `capsule:${record.clientKey}`;
        try {
          const refreshResult = await refreshWithConcurrencyLock(
            lockKey,
            async () => {
              const latest = await getIntegrationTokens({ clientKey: record.clientKey, tool: "capsule", bypassL1: true });
              const latestExpiresIn = Math.max(0, Math.round(((latest?.expiresAt || 0) - Date.now()) / 1000));
              if (latestExpiresIn >= 300) {
                return { accessToken: latest.tokens.accessToken, expiresIn: latestExpiresIn };
              }
              const refreshed = await refreshCapsuleTokens(latest?.tokens?.refreshToken || record.tokens.refreshToken);
              await updateRefreshedTokens({
                clientKey: record.clientKey,
                tool: "capsule",
                tokens: refreshed
              });
              console.log(`✅ Token Broker: Successfully refreshed Capsule CRM token for ${record.clientKey}.`);
              return { accessToken: refreshed.accessToken, expiresIn: refreshed.expiresIn };
            },
            async () => {
              const latest = await getIntegrationTokens({ clientKey: record.clientKey, tool: "capsule", bypassL1: true });
              const latestExpiresIn = Math.max(0, Math.round(((latest?.expiresAt || 0) - Date.now()) / 1000));
              return latest?.tokens?.accessToken ? { accessToken: latest.tokens.accessToken, expiresIn: latestExpiresIn } : null;
            }
          );
          accessToken = refreshResult.accessToken;
          expiresIn = refreshResult.expiresIn;
        } catch (refreshErr) {
          console.error(`🚨 Token Broker: Capsule refresh failed for ${record.clientKey}:`, refreshErr.message);
          if (!isOAuthReconnectError(refreshErr)) {
            return res.status(503).json({
              success: false,
              error: `Temporary Capsule token refresh failure (${refreshErr.message}). Please retry shortly.`,
              reconnectRequired: false,
              transient: true,
            });
          }
          await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "capsule", error: refreshErr.message });
          return res.status(401).json({
            success: false,
            error: `Failed to refresh Capsule connection (${refreshErr.message}). Re-authorization required.`,
            reconnectRequired: true
          });
        }
      }
    } else if (isExpiringSoon && tool === "close") {
      if (record.tokens.refreshToken) {
        const lockKey = `close:${record.clientKey}`;
        try {
          const refreshResult = await refreshWithConcurrencyLock(
            lockKey,
            async () => {
              const latest = await getIntegrationTokens({ clientKey: record.clientKey, tool: "close", bypassL1: true });
              const latestExpiresIn = Math.max(0, Math.round(((latest?.expiresAt || 0) - Date.now()) / 1000));
              if (latestExpiresIn >= 300) {
                return { accessToken: latest.tokens.accessToken, expiresIn: latestExpiresIn };
              }
              const refreshed = await refreshCloseTokens(latest?.tokens?.refreshToken || record.tokens.refreshToken);
              await updateRefreshedTokens({
                clientKey: record.clientKey,
                tool: "close",
                tokens: refreshed
              });
              console.log(`✅ Token Broker: Successfully refreshed Close CRM token for ${record.clientKey}.`);
              return { accessToken: refreshed.accessToken, expiresIn: refreshed.expiresIn };
            },
            async () => {
              const latest = await getIntegrationTokens({ clientKey: record.clientKey, tool: "close", bypassL1: true });
              const latestExpiresIn = Math.max(0, Math.round(((latest?.expiresAt || 0) - Date.now()) / 1000));
              return latest?.tokens?.accessToken ? { accessToken: latest.tokens.accessToken, expiresIn: latestExpiresIn } : null;
            }
          );
          accessToken = refreshResult.accessToken;
          expiresIn = refreshResult.expiresIn;
        } catch (refreshErr) {
          console.error(`🚨 Token Broker: Close refresh failed for ${record.clientKey}:`, refreshErr.message);
          if (!isOAuthReconnectError(refreshErr)) {
            return res.status(503).json({
              success: false,
              error: `Temporary Close token refresh failure (${refreshErr.message}). Please retry shortly.`,
              reconnectRequired: false,
              transient: true,
            });
          }
          await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "close", error: refreshErr.message });
          return res.status(401).json({
            success: false,
            error: `Failed to refresh Close connection (${refreshErr.message}). Re-authorization required.`,
            reconnectRequired: true
          });
        }
      }
    } else if (isExpiringSoon && tool === "hubspot") {
      if (record.tokens.refreshToken) {
        const lockKey = `hubspot:${record.clientKey}`;
        try {
          const refreshResult = await refreshWithConcurrencyLock(
            lockKey,
            async () => {
              const latest = await getIntegrationTokens({ clientKey: record.clientKey, tool: "hubspot", bypassL1: true });
              const latestExpiresIn = Math.max(0, Math.round(((latest?.expiresAt || 0) - Date.now()) / 1000));
              if (latestExpiresIn >= 300) {
                return { accessToken: latest.tokens.accessToken, expiresIn: latestExpiresIn };
              }
              const refreshed = await refreshHubSpotTokens(latest?.tokens?.refreshToken || record.tokens.refreshToken);
              await updateRefreshedTokens({
                clientKey: record.clientKey,
                tool: "hubspot",
                tokens: refreshed
              });
              console.log(`✅ Token Broker: Successfully refreshed HubSpot token for ${record.clientKey}.`);
              return { accessToken: refreshed.accessToken, expiresIn: refreshed.expiresIn };
            },
            async () => {
              const latest = await getIntegrationTokens({ clientKey: record.clientKey, tool: "hubspot", bypassL1: true });
              const latestExpiresIn = Math.max(0, Math.round(((latest?.expiresAt || 0) - Date.now()) / 1000));
              return latest?.tokens?.accessToken ? { accessToken: latest.tokens.accessToken, expiresIn: latestExpiresIn } : null;
            }
          );
          accessToken = refreshResult.accessToken;
          expiresIn = refreshResult.expiresIn;
        } catch (refreshErr) {
          console.error(`🚨 Token Broker: HubSpot refresh failed for ${record.clientKey}:`, refreshErr.message);
          if (!isOAuthReconnectError(refreshErr)) {
            return res.status(503).json({
              success: false,
              error: `Temporary HubSpot token refresh failure (${refreshErr.message}). Please retry shortly.`,
              reconnectRequired: false,
              transient: true,
            });
          }
          await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "hubspot", error: refreshErr.message });
          return res.status(401).json({
            success: false,
            error: `Failed to refresh HubSpot connection (${refreshErr.message}). Re-authorization required.`,
            reconnectRequired: true
          });
        }
      }
    } else if (isExpiringSoon && (tool === "googlesheet" || tool === "google_sheet")) {
      if (record.tokens.refreshToken) {
        try {
          const refreshResult = await refreshStoredIntegrationToken({
            clientKey: record.clientKey,
            masterSheetId: canonicalSpreadsheetId || spreadsheetId,
            tool: "googlesheet",
            refreshFn: (latest) => refreshGoogleSheetTokens(latest.tokens.refreshToken)
          });
          accessToken = refreshResult.accessToken;
          expiresIn = refreshResult.expiresIn;
          console.log(`✅ Token Broker: Successfully refreshed Google Sheet token for ${record.clientKey}.`);
        } catch (refreshErr) {
          console.error(`🚨 Token Broker: Google Sheet refresh failed for ${record.clientKey}:`, refreshErr.message);
          if (!isOAuthReconnectError(refreshErr)) {
            return res.status(503).json({
              success: false,
              error: `Temporary Google Sheet token refresh failure (${refreshErr.message}). Please retry shortly.`,
              reconnectRequired: false,
              transient: true,
            });
          }
          return res.status(401).json({
            success: false,
            error: `Failed to refresh Google Sheet connection (${refreshErr.message}). Re-authorization required.`,
            reconnectRequired: true
          });
        }
      }
    } else if (isExpiringSoon && tool === "excel") {
      if (record.tokens.refreshToken) {
        try {
          const refreshResult = await refreshStoredIntegrationToken({
            clientKey: record.clientKey,
            masterSheetId: canonicalSpreadsheetId || spreadsheetId,
            tool: "excel",
            refreshFn: (latest) =>
              refreshExcelTokens(
                latest.tokens.refreshToken,
                latest?.metadata?.azureTenantId || record.metadata?.azureTenantId
              )
          });
          accessToken = refreshResult.accessToken;
          expiresIn = refreshResult.expiresIn;
          console.log(`✅ Token Broker: Successfully refreshed Excel token for ${record.clientKey}.`);
        } catch (refreshErr) {
          console.error(`🚨 Token Broker: Excel refresh failed for ${record.clientKey}:`, refreshErr.message);
          if (!isOAuthReconnectError(refreshErr)) {
            return res.status(503).json({
              success: false,
              error: `Temporary Excel token refresh failure (${refreshErr.message}). Please retry shortly.`,
              reconnectRequired: false,
              transient: true,
            });
          }
          return res.status(401).json({
            success: false,
            error: `Failed to refresh Excel connection (${refreshErr.message}). Re-authorization required.`,
            reconnectRequired: true
          });
        }
      }
    }
    if (shouldVerify) {
      if (tool === "xero") {
        const tenantId = record.tenantId || "";
        if (!tenantId) {
          return res.status(400).json({
            success: false,
            error: `Configuration Error: Client "${record.clientName}" does not have a Xero tenant ID configured.`,
            reconnectRequired: true
          });
        }
        try {
          const testRes = await fetch("https://api.xero.com/api.xro/2.0/Organisation", {
            headers: {
              "Authorization": `Bearer ${accessToken}`,
              "xero-tenant-id": tenantId,
              "Accept": "application/json"
            },
            redirect: "manual"
          });
          if (!testRes.ok) {
            const errBody = await testRes.text();
            let parsedErr = errBody;
            try { parsedErr = JSON.parse(errBody); } catch { }
            console.error(`🚨 Token Broker: Provider test failed for ${record.clientName} (Xero HTTP ${testRes.status}):`, errBody);
            const xeroErrPayload = {
              success: false,
              verified: false,
              status: testRes.status,
              error: `Xero API Error: HTTP ${testRes.status} (${testRes.statusText}). This token does not have access to organisation "${record.tenantName || tenantId}". Re-authorization required.`,
              reconnectRequired: true
            };
            if (!isBrowserSessionCall || sessionUser?.isAdmin) {
              xeroErrPayload.providerDetails = parsedErr;
            }
            return res.status(testRes.status === 403 || testRes.status === 401 ? 403 : 502).json(xeroErrPayload);
          }
          const orgData = await testRes.json();
          const orgName = orgData?.Organisations?.[0]?.Name || record.tenantName;
          return res.status(200).json({
            success: true,
            verified: true,
            tool,
            clientKey: record.clientKey,
            clientName: record.clientName,
            accessToken,
            tenantId,
            tenantName: orgName,
            expiresIn,
            message: `Verified successfully with Xero API for "${orgName}"!`
          });
        } catch (callErr) {
          return res.status(502).json({
            success: false,
            verified: false,
            error: `Failed to contact Xero API: ${callErr.message}`,
            reconnectRequired: false
          });
        }
      } else if (tool === "quickbooks" || tool === "qb") {
        const rawRealmId = record.realmId || record.tenantId || "";
        if (!rawRealmId) {
          return res.status(400).json({
            success: false,
            error: `Configuration Error: Client "${record.clientName}" does not have a QuickBooks company ID (realmId) configured.`,
            reconnectRequired: true
          });
        }
        let realmId;
        try {
          realmId = assertValidQBRealmId(rawRealmId);
        } catch (qbIdErr) {
          return res.status(400).json({
            success: false,
            error: qbIdErr.message,
            reconnectRequired: true
          });
        }
        try {
          const encodedRealmId = encodeURIComponent(realmId);
          const testRes = await fetchQuickBooksWithRetry_(
            `https://quickbooks.api.intuit.com/v3/company/${encodedRealmId}/companyinfo/${encodedRealmId}`,
            {
              method: "GET",
              headers: {
                "Authorization": `Bearer ${accessToken}`,
                "Accept": "application/json"
              },
              timeoutMs: 15000,
            },
            { label: "QB TokenVerify CompanyInfo", maxRetries: 1 }
          );
          if (!testRes.ok) {
            const errBody = String(testRes.text || "");
            const qbErrPayload = {
              success: false,
              verified: false,
              status: testRes.status,
              error: `QuickBooks API Error: HTTP ${testRes.status} (${testRes.statusText}). Re-authorization required.`,
              reconnectRequired: true
            };
            if (!isBrowserSessionCall || sessionUser?.isAdmin) {
              qbErrPayload.providerDetails = errBody;
            }
            return res.status(testRes.status === 403 || testRes.status === 401 ? 403 : 502).json(qbErrPayload);
          }
          const qbData = testRes.json;
          const compName = qbData?.CompanyInfo?.CompanyName || record.companyName;
          return res.status(200).json({
            success: true,
            verified: true,
            tool,
            clientKey: record.clientKey,
            clientName: record.clientName,
            accessToken,
            realmId,
            companyName: compName,
            expiresIn,
            message: `Verified successfully with QuickBooks API for "${compName}"!`
          });
        } catch (callErr) {
          return res.status(502).json({
            success: false,
            verified: false,
            error: `Failed to contact QuickBooks API: ${callErr.message}`,
            reconnectRequired: false
          });
        }
      } else if (tool === "close") {
        try {
          let testRes = await fetch("https://api.close.com/api/v1/me/", {
            headers: {
              "Authorization": `Bearer ${accessToken}`,
              "Accept": "application/json"
            },
            redirect: "manual"
          });

          // If token returned 401, attempt emergency refresh
          if (testRes.status === 401 && record.tokens?.refreshToken) {
            console.log(`⚠️ Token Broker verify: Close returned 401 for ${record.clientName}. Attempting emergency refresh...`);
            try {
              const refreshed = await refreshStoredIntegrationToken({
                clientKey: record.clientKey,
                masterSheetId: canonicalSpreadsheetId || spreadsheetId,
                tool: "close",
                forceRefresh: true,
                refreshFn: (latest) => refreshCloseTokens(latest.tokens.refreshToken)
              });
              accessToken = refreshed.accessToken;
              expiresIn = refreshed.expiresIn;
              testRes = await fetch("https://api.close.com/api/v1/me/", {
                headers: {
                  "Authorization": `Bearer ${accessToken}`,
                  "Accept": "application/json"
                },
                redirect: "manual"
              });
            } catch (refErr) {
              console.error(`🚨 Token Broker: Close emergency refresh failed:`, refErr.message);
              if (isOAuthReconnectError(refErr)) {
                await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "close", error: refErr.message });
              }
              return res.status(401).json({
                success: false,
                verified: false,
                status: 401,
                error: `Close CRM API Error: HTTP 401 (Unauthorized). Token refresh rejected: ${refErr.message}. Re-authorization required.`,
                reconnectRequired: true
              });
            }
          }

          if (!testRes.ok) {
            const errBody = await testRes.text();
            const isPermanentCloseAuthError = testRes.status === 401 || testRes.status === 403;
            if (isPermanentCloseAuthError) {
              await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "close", error: `HTTP ${testRes.status}: ${errBody}` });
            }
            const closeErrPayload = {
              success: false,
              verified: false,
              status: testRes.status,
              error: isPermanentCloseAuthError
                ? `Close CRM API Error: HTTP ${testRes.status} (${testRes.statusText}). Re-authorization required.`
                : `Close CRM API Error: HTTP ${testRes.status} (${testRes.statusText}). Temporary failure, please retry.`,
              reconnectRequired: isPermanentCloseAuthError
            };
            if (!isBrowserSessionCall || sessionUser?.isAdmin) {
              closeErrPayload.providerDetails = errBody;
            }
            return res.status(isPermanentCloseAuthError ? 401 : 502).json(closeErrPayload);
          }

          const accData = await testRes.json();
          const orgName = accData?.organizations?.[0]?.name || record.metadata?.organizationName || record.clientName;
          return res.status(200).json({
            success: true,
            verified: true,
            tool,
            clientKey: record.clientKey,
            clientName: record.clientName,
            accessToken,
            expiresIn,
            organizationName: orgName,
            message: `Verified successfully with Close CRM API for "${orgName}"!`
          });
        } catch (callErr) {
          return res.status(502).json({
            success: false,
            verified: false,
            error: `Failed to contact Close CRM API: ${callErr.message}`,
            reconnectRequired: false
          });
        }
      } else if (tool === "clickup") {
        try {
          const cleanToken = accessToken.startsWith("Bearer ") ? accessToken : accessToken;
          const testRes = await fetch("https://api.clickup.com/api/v2/team", {
            headers: {
              "Authorization": cleanToken,
              "Accept": "application/json"
            },
            redirect: "manual"
          });

          if (!testRes.ok) {
            const errBody = await testRes.text();
            if (testRes.status === 401 || testRes.status === 403) {
              await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "clickup", error: `HTTP ${testRes.status}: ${errBody}` });
            }
            const clickupErrPayload = {
              success: false,
              verified: false,
              status: testRes.status,
              error: `ClickUp API Error: HTTP ${testRes.status} (${testRes.statusText}). Token invalid or revoked. Re-authorization required.`,
              reconnectRequired: testRes.status === 401 || testRes.status === 403
            };
            if (!isBrowserSessionCall || sessionUser?.isAdmin) {
              clickupErrPayload.providerDetails = errBody;
            }
            return res.status(testRes.status === 401 || testRes.status === 403 ? 401 : 502).json(clickupErrPayload);
          }

          const teamData = await testRes.json();
          const teamName = teamData?.teams?.[0]?.name || record.metadata?.teamName || record.clientName;
          return res.status(200).json({
            success: true,
            verified: true,
            tool,
            clientKey: record.clientKey,
            clientName: record.clientName,
            accessToken,
            expiresIn,
            teamName,
            workspaceName: teamName,
            message: `Verified successfully with ClickUp API for workspace "${teamName}"!`
          });
        } catch (callErr) {
          return res.status(502).json({
            success: false,
            verified: false,
            error: `Failed to contact ClickUp API: ${callErr.message}`,
            reconnectRequired: false
          });
        }
      } else if (tool === "capsule") {
        try {
          const cleanToken = accessToken.startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
          let testRes = await fetch("https://api.capsulecrm.com/api/v2/site", {
            headers: {
              "Authorization": cleanToken,
              "Accept": "application/json"
            },
            redirect: "manual"
          });

          // If token returned 401, attempt emergency refresh
          if (testRes.status === 401 && record.tokens?.refreshToken) {
            console.log(`⚠️ Token Broker verify: Capsule returned 401 for ${record.clientName}. Attempting emergency refresh...`);
            try {
              const refreshed = await refreshStoredIntegrationToken({
                clientKey: record.clientKey,
                masterSheetId: canonicalSpreadsheetId || spreadsheetId,
                tool: "capsule",
                forceRefresh: true,
                refreshFn: (latest) => refreshCapsuleTokens(latest.tokens.refreshToken)
              });
              accessToken = refreshed.accessToken;
              expiresIn = refreshed.expiresIn;
              testRes = await fetch("https://api.capsulecrm.com/api/v2/site", {
                headers: {
                  "Authorization": `Bearer ${accessToken}`,
                  "Accept": "application/json"
                },
                redirect: "manual"
              });
            } catch (refErr) {
              console.error(`🚨 Token Broker: Capsule emergency refresh failed:`, refErr.message);
              if (isOAuthReconnectError(refErr)) {
                await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "capsule", error: refErr.message });
              }
              return res.status(401).json({
                success: false,
                verified: false,
                status: 401,
                error: `Capsule CRM API Error: HTTP 401 (Unauthorized). Token refresh rejected: ${refErr.message}. Re-authorization required.`,
                reconnectRequired: true
              });
            }
          }

          if (!testRes.ok) {
            const errBody = await testRes.text();
            if (testRes.status === 401 || testRes.status === 403) {
              await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "capsule", error: `HTTP ${testRes.status}: ${errBody}` });
            }
            const capsuleErrPayload = {
              success: false,
              verified: false,
              status: testRes.status,
              error: `Capsule CRM API Error: HTTP ${testRes.status} (${testRes.statusText}). Re-authorization required.`,
              reconnectRequired: testRes.status === 401 || testRes.status === 403
            };
            if (!isBrowserSessionCall || sessionUser?.isAdmin) {
              capsuleErrPayload.providerDetails = errBody;
            }
            return res.status(testRes.status === 401 || testRes.status === 403 ? 401 : 502).json(capsuleErrPayload);
          }

          const siteData = await testRes.json();
          const siteName = siteData?.site?.name || record.metadata?.siteName || record.clientName;
          const siteUrl = siteData?.site?.url || "";
          return res.status(200).json({
            success: true,
            verified: true,
            tool,
            clientKey: record.clientKey,
            clientName: record.clientName,
            accessToken,
            expiresIn,
            siteName,
            siteUrl,
            message: `Verified successfully with Capsule CRM API for "${siteName}"!`
          });
        } catch (callErr) {
          return res.status(502).json({
            success: false,
            verified: false,
            error: `Failed to contact Capsule CRM API: ${callErr.message}`,
            reconnectRequired: false
          });
        }
      } else if (tool === "pipedrive") {
        try {
          const cleanToken = accessToken.startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
          let testRes = await fetch("https://api.pipedrive.com/v1/users/me", {
            headers: {
              "Authorization": cleanToken,
              "Accept": "application/json"
            },
            redirect: "manual"
          });

          // If token returned 401, attempt emergency refresh
          if (testRes.status === 401 && record.tokens?.refreshToken) {
            console.log(`⚠️ Token Broker verify: Pipedrive returned 401 for ${record.clientName}. Attempting emergency refresh...`);
            try {
              const refreshed = await refreshStoredIntegrationToken({
                clientKey: record.clientKey,
                masterSheetId: canonicalSpreadsheetId || spreadsheetId,
                tool: "pipedrive",
                forceRefresh: true,
                refreshFn: (latest) => refreshPipedriveTokens(latest.tokens.refreshToken)
              });
              accessToken = refreshed.accessToken;
              expiresIn = refreshed.expiresIn;
              testRes = await fetch("https://api.pipedrive.com/v1/users/me", {
                headers: {
                  "Authorization": `Bearer ${accessToken}`,
                  "Accept": "application/json"
                },
                redirect: "manual"
              });
            } catch (refErr) {
              console.error(`🚨 Token Broker: Pipedrive emergency refresh failed:`, refErr.message);
              if (isOAuthReconnectError(refErr)) {
                await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "pipedrive", error: refErr.message });
              }
              return res.status(401).json({
                success: false,
                verified: false,
                status: 401,
                error: `Pipedrive API Error: HTTP 401 (Unauthorized). Token refresh rejected: ${refErr.message}. Re-authorization required.`,
                reconnectRequired: true
              });
            }
          }

          if (!testRes.ok) {
            const errBody = await testRes.text();
            if (testRes.status === 401 || testRes.status === 403) {
              await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "pipedrive", error: `HTTP ${testRes.status}: ${errBody}` });
            }
            const pipeErrPayload = {
              success: false,
              verified: false,
              status: testRes.status,
              error: `Pipedrive API Error: HTTP ${testRes.status} (${testRes.statusText}). Re-authorization required.`,
              reconnectRequired: testRes.status === 401 || testRes.status === 403
            };
            if (!isBrowserSessionCall || sessionUser?.isAdmin) {
              pipeErrPayload.providerDetails = errBody;
            }
            return res.status(testRes.status === 401 || testRes.status === 403 ? 401 : 502).json(pipeErrPayload);
          }

          const pipeData = await testRes.json();
          const compName = pipeData?.data?.company_name || record.metadata?.companyName || record.clientName;
          const userName = pipeData?.data?.name || "";
          return res.status(200).json({
            success: true,
            verified: true,
            tool,
            clientKey: record.clientKey,
            clientName: record.clientName,
            accessToken,
            expiresIn,
            companyName: compName,
            userName,
            message: `Verified successfully with Pipedrive API for "${compName}"!`
          });
        } catch (callErr) {
          return res.status(502).json({
            success: false,
            verified: false,
            error: `Failed to contact Pipedrive API: ${callErr.message}`,
            reconnectRequired: false
          });
        }
      } else if (tool === "monday") {
        try {
          const query = `query { me { id name email account { id name } } }`;
          let testRes = await fetch("https://api.monday.com/v2", {
            method: "POST",
            headers: {
              "Authorization": accessToken,
              "Content-Type": "application/json",
              "API-Version": "2024-04"
            },
            body: JSON.stringify({ query }),
            redirect: "manual"
          });

          // If token returned 401, attempt emergency refresh
          if (testRes.status === 401 && record.tokens?.refreshToken) {
            console.log(`⚠️ Token Broker verify: Monday returned 401 for ${record.clientName}. Attempting emergency refresh...`);
            try {
              const refreshed = await refreshStoredIntegrationToken({
                clientKey: record.clientKey,
                masterSheetId: canonicalSpreadsheetId || spreadsheetId,
                tool: "monday",
                forceRefresh: true,
                refreshFn: (latest) => refreshMondayTokens(latest.tokens.refreshToken)
              });
              accessToken = refreshed.accessToken;
              expiresIn = refreshed.expiresIn;
              testRes = await fetch("https://api.monday.com/v2", {
                method: "POST",
                headers: {
                  "Authorization": accessToken,
                  "Content-Type": "application/json",
                  "API-Version": "2024-04"
                },
                body: JSON.stringify({ query }),
                redirect: "manual"
              });
            } catch (refErr) {
              console.error(`🚨 Token Broker: Monday emergency refresh failed:`, refErr.message);
              if (isOAuthReconnectError(refErr)) {
                await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "monday", error: refErr.message });
              }
              return res.status(401).json({
                success: false,
                verified: false,
                status: 401,
                error: `Monday.com API Error: HTTP 401 (Unauthorized). Token refresh rejected: ${refErr.message}. Re-authorization required.`,
                reconnectRequired: true
              });
            }
          }

          const rawMonText = await testRes.text().catch(() => "");
          let monData = null;
          if (rawMonText) {
            try {
              monData = JSON.parse(rawMonText);
            } catch (_) {
              monData = null;
            }
          }
          const hasError = !testRes.ok || (monData?.errors && monData?.errors.length > 0 && !monData?.data?.me);

          if (hasError) {
            const errDetails = monData?.errors?.[0]?.message || monData?.error_message || rawMonText || "Unknown error";
            const errDetailsLower = String(errDetails).toLowerCase();
            if (testRes.status === 401 || errDetailsLower.includes("unauthorized") || errDetailsLower.includes("not authenticated")) {
              await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "monday", error: errDetails });
            }
            return res.status(testRes.status === 401 ? 401 : 502).json({
              success: false,
              verified: false,
              status: testRes.status,
              error: `Monday.com API Error: ${errDetails}. Re-authorization required.`,
              reconnectRequired: testRes.status === 401 || errDetailsLower.includes("unauthorized")
            });
          }

          const accountName = monData?.data?.me?.account?.name || record.metadata?.accountName || record.clientName;
          const userName = monData?.data?.me?.name || "";
          return res.status(200).json({
            success: true,
            verified: true,
            tool,
            clientKey: record.clientKey,
            clientName: record.clientName,
            accessToken,
            expiresIn,
            accountName,
            userName,
            message: `Verified successfully with Monday.com API for "${accountName}"!`
          });
        } catch (callErr) {
          return res.status(502).json({
            success: false,
            verified: false,
            error: `Failed to contact Monday.com API: ${callErr.message}`,
            reconnectRequired: false
          });
        }
      } else if (tool === "hubspot") {
        try {
          const cleanToken = accessToken.startsWith("Bearer ") ? accessToken : `Bearer ${accessToken}`;
          let testRes = await fetch("https://api.hubapi.com/account-info/v3/details", {
            headers: {
              "Authorization": cleanToken,
              "Accept": "application/json"
            },
            redirect: "manual"
          });

          // If token returned 401, attempt emergency refresh
          if (testRes.status === 401 && record.tokens?.refreshToken) {
            console.log(`⚠️ Token Broker verify: HubSpot returned 401 for ${record.clientName}. Attempting emergency refresh...`);
            try {
              const refreshed = await refreshStoredIntegrationToken({
                clientKey: record.clientKey,
                masterSheetId: canonicalSpreadsheetId || spreadsheetId,
                tool: "hubspot",
                forceRefresh: true,
                refreshFn: (latest) => refreshHubSpotTokens(latest.tokens.refreshToken)
              });
              accessToken = refreshed.accessToken;
              expiresIn = refreshed.expiresIn;
              testRes = await fetch("https://api.hubapi.com/account-info/v3/details", {
                headers: {
                  "Authorization": `Bearer ${accessToken}`,
                  "Accept": "application/json"
                },
                redirect: "manual"
              });
            } catch (refErr) {
              console.error(`🚨 Token Broker: HubSpot emergency refresh failed:`, refErr.message);
              if (isOAuthReconnectError(refErr)) {
                await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "hubspot", error: refErr.message });
              }
              return res.status(401).json({
                success: false,
                verified: false,
                status: 401,
                error: `HubSpot API Error: HTTP 401 (Unauthorized). Token refresh rejected: ${refErr.message}. Re-authorization required.`,
                reconnectRequired: true
              });
            }
          }

          if (!testRes.ok) {
            const errBody = await testRes.text();
            if (testRes.status === 401 || testRes.status === 403) {
              await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "hubspot", error: `HTTP ${testRes.status}: ${errBody}` });
            }
            const hubErrPayload = {
              success: false,
              verified: false,
              status: testRes.status,
              error: `HubSpot API Error: HTTP ${testRes.status} (${testRes.statusText}). Re-authorization required.`,
              reconnectRequired: testRes.status === 401 || testRes.status === 403
            };
            if (!isBrowserSessionCall || sessionUser?.isAdmin) {
              hubErrPayload.providerDetails = errBody;
            }
            return res.status(testRes.status === 401 || testRes.status === 403 ? 401 : 502).json(hubErrPayload);
          }

          const hubData = await testRes.json();
          const portalId = hubData?.portalId || record.metadata?.portalId || "";
          const accountName = portalId ? `HubSpot Portal ${portalId}` : (record.metadata?.accountName || record.clientName);
          return res.status(200).json({
            success: true,
            verified: true,
            tool,
            clientKey: record.clientKey,
            clientName: record.clientName,
            accessToken,
            expiresIn,
            portalId,
            accountName,
            message: `Verified successfully with HubSpot API for "${accountName}"!`
          });
        } catch (callErr) {
          return res.status(502).json({
            success: false,
            verified: false,
            error: `Failed to contact HubSpot API: ${callErr.message}`,
            reconnectRequired: false
          });
        }
      } else if (tool === "googlesheet" || tool === "google_sheet") {
        try {
          if (accessToken.startsWith("manual_")) {
            return res.status(200).json({
              success: true,
              verified: true,
              tool,
              clientKey: record.clientKey,
              clientName: record.clientName,
              accountName: record.metadata?.accountName || "Google Sheet",
              message: callerIsAdmin
                ? `Verified successfully via Google Sheets Service Account for "${record.metadata?.accountName || "Google Sheet"}"!`
                : `Verified connection for "${record.metadata?.accountName || "Google Sheet"}".`
            });
          }
          let testRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
            headers: { "Authorization": `Bearer ${accessToken}` },
            redirect: "manual"
          });

          if (testRes.status === 401 && record.tokens?.refreshToken) {
            console.log(`⚠️ Token Broker verify: Google returned 401 for ${record.clientName}. Attempting emergency refresh...`);
            try {
              const refreshed = await refreshStoredIntegrationToken({
                clientKey: record.clientKey,
                masterSheetId: canonicalSpreadsheetId || spreadsheetId,
                tool: "googlesheet",
                forceRefresh: true,
                refreshFn: (latest) => refreshGoogleSheetTokens(latest.tokens.refreshToken)
              });
              accessToken = refreshed.accessToken;
              expiresIn = refreshed.expiresIn;
              testRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
                headers: { "Authorization": `Bearer ${accessToken}` },
                redirect: "manual"
              });
            } catch (refErr) {
              console.error(`🚨 Token Broker: Google Sheet emergency refresh failed:`, refErr.message);
              if (isOAuthReconnectError(refErr)) {
                await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "googlesheet", error: refErr.message });
              }
              return res.status(401).json({
                success: false,
                verified: false,
                status: 401,
                error: `Google API Error: HTTP 401 (Unauthorized). Token refresh rejected: ${refErr.message}. Re-authorization required.`,
                reconnectRequired: true
              });
            }
          }

          if (!testRes.ok) {
            const errBody = await testRes.text().catch(() => "");
            if (testRes.status === 401 || testRes.status === 403) {
              await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "googlesheet", error: `HTTP ${testRes.status}: ${errBody}` });
            }
            return res.status(testRes.status === 401 || testRes.status === 403 ? 401 : 502).json({
              success: false,
              verified: false,
              status: testRes.status,
              error: `Google API Error: HTTP ${testRes.status}. Re-authorization required.`,
              reconnectRequired: testRes.status === 401 || testRes.status === 403
            });
          }
          const uData = await testRes.json();
          const email = uData.email || record.metadata?.userEmail || "Google Account";
          return res.status(200).json({
            success: true,
            verified: true,
            tool,
            clientKey: record.clientKey,
            clientName: record.clientName,
            accessToken,
            expiresIn,
            userEmail: email,
            message: `Verified successfully with Google API for "${email}"!`
          });
        } catch (callErr) {
          return res.status(502).json({
            success: false,
            verified: false,
            error: `Failed to contact Google API: ${callErr.message}`,
            reconnectRequired: false
          });
        }
      } else if (tool === "excel") {
        try {
          if (accessToken.startsWith("manual_")) {
            return res.status(200).json({
              success: true,
              verified: true,
              tool,
              clientKey: record.clientKey,
              clientName: record.clientName,
              accountName: record.metadata?.accountName || "Microsoft Excel",
              message: `Verified successfully via Azure Graph Credentials for "${record.metadata?.accountName || 'Microsoft Excel'}"!`
            });
          }
          let testRes = await fetch("https://graph.microsoft.com/v1.0/me", {
            headers: { "Authorization": `Bearer ${accessToken}` },
            redirect: "manual"
          });

          if (testRes.status === 401 && record.tokens?.refreshToken) {
            console.log(`⚠️ Token Broker verify: Microsoft Graph returned 401 for ${record.clientName}. Attempting emergency refresh...`);
            try {
              const refreshed = await refreshStoredIntegrationToken({
                clientKey: record.clientKey,
                masterSheetId: canonicalSpreadsheetId || spreadsheetId,
                tool: "excel",
                forceRefresh: true,
                refreshFn: (latest) =>
                  refreshExcelTokens(
                    latest.tokens.refreshToken,
                    latest?.metadata?.azureTenantId || record.metadata?.azureTenantId
                  )
              });
              accessToken = refreshed.accessToken;
              expiresIn = refreshed.expiresIn;
              testRes = await fetch("https://graph.microsoft.com/v1.0/me", {
                headers: { "Authorization": `Bearer ${accessToken}` },
                redirect: "manual"
              });
            } catch (refErr) {
              console.error(`🚨 Token Broker: Excel emergency refresh failed:`, refErr.message);
              if (isOAuthReconnectError(refErr)) {
                await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "excel", error: refErr.message });
              }
              return res.status(401).json({
                success: false,
                verified: false,
                status: 401,
                error: `Microsoft Graph Error: HTTP 401 (Unauthorized). Token refresh rejected: ${refErr.message}. Re-authorization required.`,
                reconnectRequired: true
              });
            }
          }

          if (!testRes.ok) {
            const errBody = await testRes.text().catch(() => "");
            if (testRes.status === 401 || testRes.status === 403) {
              await markIntegrationReconnectRequired({ clientKey: record.clientKey, tool: "excel", error: `HTTP ${testRes.status}: ${errBody}` });
            }
            return res.status(testRes.status === 401 || testRes.status === 403 ? 401 : 502).json({
              success: false,
              verified: false,
              status: testRes.status,
              error: `Microsoft Graph Error: HTTP ${testRes.status}. Re-authorization required.`,
              reconnectRequired: testRes.status === 401 || testRes.status === 403
            });
          }
          const meData = await testRes.json();
          const mail = meData.mail || meData.userPrincipalName || "Microsoft 365 Account";
          return res.status(200).json({
            success: true,
            verified: true,
            tool,
            clientKey: record.clientKey,
            clientName: record.clientName,
            accessToken,
            expiresIn,
            userEmail: mail,
            message: `Verified successfully with Microsoft Graph for "${mail}"!`
          });
        } catch (callErr) {
          return res.status(502).json({
            success: false,
            verified: false,
            error: `Failed to contact Microsoft Graph API: ${callErr.message}`,
            reconnectRequired: false
          });
        }
      } else {
        return res.status(400).json({
          success: false,
          verified: false,
          error: `Live verification is not supported for tool "${tool}".`,
          reconnectRequired: false
        });
      }
    }

    // 5. Return short-lived access credentials
    return res.status(200).json({
      success: true,
      tool,
      clientKey: record.clientKey,
      clientName: record.clientName,
      accessToken,
      tenantId: record.tenantId || record.realmId || "",
      tenantName: record.tenantName || record.companyName || "",
      realmId: record.realmId || record.tenantId || "",
      companyName: record.companyName || record.tenantName || "",
      expiresIn
    });

  } catch (err) {
    console.error("Token Broker handler error:", err);
    return res.status(500).json({
      success: false,
      error: callerIsAdmin ? (err.message || "Internal Token Broker failure.") : "Internal integration verification failure."
    });
  }
}
