/**
 * ============================================================================
 * IN-PROCESS PULSE TOKEN BROKER SERVICE (services/brokerTokenService.js)
 * ============================================================================
 * Extracted from `gasEnvironment.js` (Phase 7E-1) so native connectors,
 * preflight checks, and automator flows resolve & refresh OAuth tokens
 * without importing the legacy GAS runtime environment.
 * ============================================================================
 */

import {
  getIntegrationTokens,
  updateRefreshedTokens,
  markIntegrationReconnectRequired,
  getSharedXeroGrant,
  updateSharedXeroGrantTokens,
  refreshWithConcurrencyLock,
  isOAuthReconnectError,
} from "./vaultService.js";
import { refreshXeroTokens } from "./xeroService.js";
import { refreshQBTokens } from "./quickbooksService.js";
import { refreshFreeAgentTokens } from "./freeagentService.js";
import { refreshSageTokens, SAGE_TOKEN_BUFFER_SECONDS } from "./sageService.js";
import { refreshMondayTokens } from "./mondayService.js";
import { refreshPipedriveTokens } from "./pipedriveService.js";
import { refreshCapsuleTokens } from "./capsuleService.js";
import { refreshCloseTokens } from "./closeService.js";
import { refreshHubSpotTokens } from "./hubspotService.js";
import { refreshAttioTokens } from "./attioService.js";
import { refreshZohoTokens } from "./zohoService.js";
import { refreshNotionTokens } from "./notionService.js";
import { refreshAirtableTokens } from "./airtableService.js";
import { refreshAsanaTokens } from "./asanaService.js";
import { refreshGoogleSheetTokens } from "./googleSheetService.js";
import { refreshExcelTokens } from "./excelIntegrationService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/brokerTokenService.js must never run in browser code.");
}

/**
 * Resolves a fresh OAuth access token in-process for integration API calls.
 * @param {any} ctx
 * @param {any} toolRaw
 * @returns {Promise<{ status: number, body: { success: boolean, tool?: string, clientKey?: string, clientName?: string, accessToken?: string, access_token?: string, tenantId?: string, tenantName?: string, realmId?: string, companyName?: string, expiresIn?: number, scope?: string, isSharedGrant?: boolean, metadata?: Record<string, any>, error?: string, reconnectRequired?: boolean, transient?: boolean } }>}
 */
export async function resolveBrokerTokenInProcess(ctx, toolRaw) {
  const tool = String(toolRaw || "xero").trim().toLowerCase();
  const normalizedTool = tool === "qb" ? "quickbooks" : tool === "google_sheet" ? "googlesheet" : tool;

  const record = await getIntegrationTokens({
    clientKey: ctx.clientName,
    masterSheetId: ctx.masterSheetId,
    tool: normalizedTool,
  });

  if (!record || !record.tokens || !record.tokens.accessToken) {
    return {
      status: 404,
      body: {
        success: false,
        error: `No active ${normalizedTool} connection found for this client.`,
        reconnectRequired: true,
      },
    };
  }

  let accessToken = record.tokens.accessToken;
  let expiresIn = Math.max(0, Math.round(((record.expiresAt || 0) - Date.now()) / 1000));
  const bufferSeconds = normalizedTool === "sage" ? SAGE_TOKEN_BUFFER_SECONDS : 300;
  const isExpiringSoon = expiresIn < bufferSeconds;

  if (isExpiringSoon) {
    const OAUTH_REFRESHERS = {
      quickbooks: refreshQBTokens,
      freeagent: refreshFreeAgentTokens,
      sage: refreshSageTokens,
      pipedrive: refreshPipedriveTokens,
      monday: refreshMondayTokens,
      capsule: refreshCapsuleTokens,
      close: refreshCloseTokens,
      hubspot: refreshHubSpotTokens,
      attio: refreshAttioTokens,
      zoho: refreshZohoTokens,
      notion: refreshNotionTokens,
      airtable: refreshAirtableTokens,
      asana: refreshAsanaTokens,
      googlesheet: refreshGoogleSheetTokens,
      excel: refreshExcelTokens,
    };

    if (normalizedTool === "xero" || OAUTH_REFRESHERS[normalizedTool]) {
      const lockKey = (normalizedTool === "xero" && record.isSharedGrant)
        ? "xero:shared"
        : `${normalizedTool}:${record.clientKey}`;

      const getLatestTokenFn = async () => {
        const latest = (normalizedTool === "xero" && record.isSharedGrant)
          ? await getSharedXeroGrant({ bypassL1: true })
          : await getIntegrationTokens({
            clientKey: record.clientKey,
            masterSheetId: ctx.masterSheetId,
            tool: normalizedTool,
            bypassL1: true,
          });
        if (!latest?.tokens?.accessToken) return null;
        const latestExpiresIn = Math.max(0, Math.round(((latest.expiresAt || 0) - Date.now()) / 1000));
        return {
          accessToken: latest.tokens.accessToken,
          expiresIn: latestExpiresIn,
          refreshToken: latest.tokens.refreshToken,
          metadata: latest.metadata || {},
        };
      };

      try {
        const refreshResult = await refreshWithConcurrencyLock(
          lockKey,
          async () => {
            const latest = await getLatestTokenFn();
            if (latest && latest.expiresIn >= bufferSeconds) {
              return { accessToken: latest.accessToken, expiresIn: latest.expiresIn };
            }
            const refreshTokenToUse = latest?.refreshToken || record.tokens.refreshToken;
            if (!refreshTokenToUse) {
              return { accessToken, expiresIn };
            }
            if (normalizedTool === "xero" && record.isSharedGrant) {
              const refreshed = await refreshXeroTokens(refreshTokenToUse);
              await updateSharedXeroGrantTokens(refreshed);
              return { accessToken: refreshed.accessToken, expiresIn: refreshed.expiresIn || 1800 };
            }
            const refreshFn = normalizedTool === "xero" ? refreshXeroTokens : OAUTH_REFRESHERS[normalizedTool];
            const refreshed = normalizedTool === "excel"
              ? await refreshExcelTokens(refreshTokenToUse, latest?.metadata?.azureTenantId || record.metadata?.azureTenantId)
              : normalizedTool === "zoho"
                ? await refreshZohoTokens(refreshTokenToUse, latest?.metadata?.accountsServer || record.metadata?.accountsServer)
                : await refreshFn(refreshTokenToUse);
            await updateRefreshedTokens({ clientKey: record.clientKey, tool: normalizedTool, tokens: refreshed });
            const defaultExp = normalizedTool === "xero" || normalizedTool === "hubspot" ? 1800 : 3600;
            return { accessToken: refreshed.accessToken, expiresIn: refreshed.expiresIn || defaultExp };
          },
          async () => {
            const latest = await getLatestTokenFn();
            return latest ? { accessToken: latest.accessToken, expiresIn: latest.expiresIn } : null;
          },
          { minFreshSeconds: Math.max(15, Math.min(bufferSeconds, 300)) }
        );
        if (refreshResult?.accessToken) {
          accessToken = refreshResult.accessToken;
          expiresIn = refreshResult.expiresIn ?? expiresIn;
        }
      } catch (refreshErr) {
        const isPermanentAuthError = isOAuthReconnectError(refreshErr);
        if (isPermanentAuthError) {
          try {
            await markIntegrationReconnectRequired({
              clientKey: record.clientKey,
              masterSheetId: ctx.masterSheetId,
              tool: normalizedTool,
              error: refreshErr.message,
              isSharedGrant: Boolean(normalizedTool === "xero" && record.isSharedGrant),
            });
          } catch (_) { }
        }
        return {
          status: isPermanentAuthError ? 401 : 503,
          body: {
            success: false,
            error: isPermanentAuthError
              ? `Failed to refresh ${normalizedTool} connection (${refreshErr.message}).`
              : `Temporary ${normalizedTool} refresh failure (${refreshErr.message}). Please retry shortly.`,
            reconnectRequired: isPermanentAuthError,
            transient: !isPermanentAuthError,
          },
        };
      }
    }
  }

  return {
    status: 200,
    body: {
      success: true,
      tool: normalizedTool,
      clientKey: record.clientKey,
      clientName: record.clientName,
      accessToken,
      tenantId: record.tenantId || record.realmId || "",
      tenantName: record.tenantName || record.companyName || "",
      realmId: record.realmId || record.tenantId || "",
      companyName: record.companyName || record.tenantName || "",
      expiresIn,
      scope: record.scope || record.tokens?.scope || "",
      isSharedGrant: Boolean(record.isSharedGrant),
      metadata: record.metadata ? { ...record.metadata } : {},
    },
  };
}
