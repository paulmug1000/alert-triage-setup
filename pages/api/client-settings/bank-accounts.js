/**
 * ============================================================================
 * BANK ACCOUNTS API: /api/client-settings/bank-accounts
 * ============================================================================
 * 
 * Fetches the active list of potential bank accounts directly from the client's
 * connected accounting tool (Xero or QuickBooks Online) using Vault credentials.
 * 
 * Strict Admin-only access.
 */

import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  canAccessPma,
  isUserAuthorizedForClient,
  assertSetupClientSheetBinding
} from "../../../services/userPermissions.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import {
  getIntegrationTokens,
  refreshStoredIntegrationToken
} from "../../../services/vaultService.js";
import { fetchXeroBankAccounts, refreshXeroTokens } from "../../../services/xeroService.js";
import { fetchQuickBooksBankAccounts, refreshQBTokens } from "../../../services/quickbooksService.js";
import { fetchFreeAgentBankAccounts, refreshFreeAgentTokens } from "../../../services/freeagentService.js";
import { fetchSageBankAccounts, refreshSageTokens, SAGE_TOKEN_BUFFER_SECONDS } from "../../../services/sageService.js";
import { enrichAccountingBankAccounts } from "../../../services/bankAccountsEnrichmentService.js";
import { normalizeAccountingToolKey } from "../../../utils/accountingProviderRegistry.js";

export const config = {
  maxDuration: 60,
};

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }

  const rl = await checkRateLimit("bank-accounts", getTrustedClientIp(req), 30, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please slow down." });
  }

  // 1. Authenticate user against live directory
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  // 2. Staff authorization check (Admin or ClientManager)
  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Access denied: PMA configuration requires staff privileges."
    });
  }

  let { clientId = "", clientName = "", masterSheetId = "", tool } = req.query;

  if (!clientId && !clientName) {
    return res.status(400).json({
      success: false,
      error: "Missing required clientId or clientName parameter."
    });
  }

  // 3. Multi-tenant client authorization check
  const sheets = (clientId || masterSheetId) && !(await isSupabaseControlPlaneActive()) ? await getSheetsClient() : null;
  const binding = await assertSetupClientSheetBinding(sessionUser, {
    clientId,
    clientName,
    masterSheetId,
    sheets,
  });
  if (!binding.authorized) {
    return res.status(binding.status || 403).json({
      success: false,
      error: sessionUser.isAdmin
        ? (binding.error || "Forbidden: Access denied for this client.")
        : "Forbidden: Access denied for this client."
    });
  }
  clientName = binding.clientName || clientName;
  masterSheetId = masterSheetId || binding.masterSheetId || "";
  if (!sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, clientName)) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Access denied to this client."
    });
  }

  try {
    // Determine priority tool list
    const rawRequestedTool = String(tool || "").trim().toLowerCase();
    const requestedTool = normalizeAccountingToolKey(rawRequestedTool) || rawRequestedTool;
    const candidateTools = requestedTool && requestedTool !== "none"
      ? [requestedTool]
      : ["xero", "quickbooks", "freeagent", "sage"];

    let accounts = null;
    let resolvedTool = null;
    let resolvedTenantId = "";
    let resolvedRealmId = "";
    let resolvedAccessToken = "";
    let failureReason = null;

    for (const currentTool of candidateTools) {
      const record = await getIntegrationTokens({
        clientKey: clientName,
        masterSheetId,
        tool: currentTool
      });

      if (!record || !record.tokens?.accessToken) {
        continue;
      }

      // Check token expiration (refresh if within 5 mins or expired; 60s for Sage whose tokens live 300s)
      const now = Date.now();
      const expiresAt = record.expiresAt || 0;
      const expiryBufMs = currentTool === "sage" ? SAGE_TOKEN_BUFFER_SECONDS * 1000 : 300000;
      const isExpiringSoon = (expiresAt - now) < expiryBufMs;

      let accessToken = record.tokens.accessToken;

      if (currentTool === "xero") {
        if (isExpiringSoon && record.tokens.refreshToken) {
          try {
            console.log(`🔄 Bank Accounts: Refreshing Xero token for ${clientName}...`);
            const refreshed = await refreshStoredIntegrationToken({
              clientKey: record.clientKey || clientName,
              masterSheetId: masterSheetId || record.masterSheetId || "",
              tool: "xero",
              refreshFn: (latest) => refreshXeroTokens(latest.tokens.refreshToken)
            });
            accessToken = refreshed.accessToken;
          } catch (refErr) {
            console.warn("⚠️ Bank Accounts: Failed to refresh Xero token:", refErr.message);
          }
        }

        const tenantId = record.tenantId;
        if (!tenantId) {
          failureReason = `Xero organisation / tenant ID is missing for client "${clientName}".`;
          continue;
        }

        try {
          const xeroAccounts = await fetchXeroBankAccounts(accessToken, tenantId);
          accounts = xeroAccounts;
          resolvedTool = "Xero";
          resolvedTenantId = tenantId;
          resolvedAccessToken = accessToken;
          break;
        } catch (callErr) {
          console.warn(`⚠️ Bank Accounts: Xero fetch error for ${clientName}:`, callErr.message);
          failureReason = callErr.message;
        }
      } else if (currentTool === "quickbooks" || currentTool === "qb") {
        if (isExpiringSoon && record.tokens.refreshToken) {
          try {
            console.log(`🔄 Bank Accounts: Refreshing QuickBooks token for ${clientName}...`);
            const refreshed = await refreshStoredIntegrationToken({
              clientKey: record.clientKey || clientName,
              masterSheetId: masterSheetId || record.masterSheetId || "",
              tool: "quickbooks",
              refreshFn: (latest) => refreshQBTokens(latest.tokens.refreshToken)
            });
            accessToken = refreshed.accessToken;
          } catch (refErr) {
            console.warn("⚠️ Bank Accounts: Failed to refresh QuickBooks token:", refErr.message);
          }
        }

        const realmId = record.realmId || record.tenantId;
        if (!realmId) {
          failureReason = `QuickBooks company ID (realmId) is missing for client "${clientName}".`;
          continue;
        }

        try {
          const qbAccounts = await fetchQuickBooksBankAccounts(accessToken, realmId);
          accounts = qbAccounts;
          resolvedTool = "QuickBooks";
          resolvedRealmId = realmId;
          resolvedAccessToken = accessToken;
          break;
        } catch (callErr) {
          console.warn(`⚠️ Bank Accounts: QuickBooks fetch error for ${clientName}:`, callErr.message);
          failureReason = callErr.message;
        }
      } else if (currentTool === "freeagent") {
        if (isExpiringSoon && record.tokens.refreshToken) {
          try {
            const refreshed = await refreshStoredIntegrationToken({
              clientKey: record.clientKey || clientName,
              masterSheetId: masterSheetId || record.masterSheetId || "",
              tool: "freeagent",
              refreshFn: (latest) => refreshFreeAgentTokens(latest.tokens.refreshToken)
            });
            accessToken = refreshed.accessToken;
          } catch (refErr) {
            console.warn("Bank Accounts: Failed to refresh FreeAgent token:", refErr.message);
          }
        }
        try {
          const faAccounts = await fetchFreeAgentBankAccounts(accessToken);
          accounts = faAccounts;
          resolvedTool = "FreeAgent";
          resolvedTenantId = record.tenantId || "";
          resolvedAccessToken = accessToken;
          break;
        } catch (callErr) {
          console.warn(`Bank Accounts: FreeAgent fetch error for ${clientName}:`, callErr.message);
          failureReason = callErr.message;
        }
      } else if (currentTool === "sage") {
        if (isExpiringSoon && record.tokens.refreshToken) {
          try {
            const refreshed = await refreshStoredIntegrationToken({
              clientKey: record.clientKey || clientName,
              masterSheetId: masterSheetId || record.masterSheetId || "",
              tool: "sage",
              bufferSeconds: SAGE_TOKEN_BUFFER_SECONDS,
              refreshFn: (latest) => refreshSageTokens(latest.tokens.refreshToken)
            });
            accessToken = refreshed.accessToken;
          } catch (refErr) {
            console.warn("Bank Accounts: Failed to refresh Sage token:", refErr.message);
          }
        }
        try {
          const sageAccounts = await fetchSageBankAccounts(accessToken, { businessId: record.tenantId || "" });
          accounts = sageAccounts;
          resolvedTool = "Sage";
          resolvedTenantId = record.tenantId || "";
          resolvedAccessToken = accessToken;
          break;
        } catch (callErr) {
          console.warn(`Bank Accounts: Sage fetch error for ${clientName}:`, callErr.message);
          failureReason = callErr.message;
        }
      }
    }

    if (accounts === null) {
      const rawErr = failureReason || `No active Xero, QuickBooks, FreeAgent, or Sage integration connection found for "${clientName}". Please ensure the accounting tool is connected in PMA > Integrations.`;
      return res.status(404).json({
        success: false,
        error: sessionUser.isAdmin ? rawErr : "Failed to load bank accounts."
      });
    }

    let finalAccounts = accounts;
    let lastMonthLabel = "";
    let currentBalanceAsOf = "";
    try {
      const enriched = await enrichAccountingBankAccounts({
        tool: resolvedTool,
        accessToken: resolvedAccessToken,
        tenantId: resolvedTenantId,
        realmId: resolvedRealmId,
        accounts,
      });
      finalAccounts = enriched.accounts;
      lastMonthLabel = enriched.lastMonthLabel;
      currentBalanceAsOf = enriched.currentBalanceAsOf;
    } catch (enrichErr) {
      console.warn(`⚠️ Bank Accounts: Enrichment warning for ${clientName}:`, enrichErr?.message || enrichErr);
    }

    return res.status(200).json({
      success: true,
      tool: resolvedTool,
      clientName,
      accounts: finalAccounts,
      lastMonthLabel,
      currentBalanceAsOf
    });
  } catch (err) {
    console.error("GET /api/client-settings/bank-accounts fatal error:", err);
    return res.status(500).json({
      success: false,
      error: sessionUser.isAdmin ? err.message : "Failed to load bank accounts."
    });
  }
}
