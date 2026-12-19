/**
 * ============================================================================
 * BANK ACCOUNTS SETUP API: /api/setup/bank-accounts
 * ============================================================================
 *
 * POST: action = "load_bank_accounts" | "save_bank_accounts"
 */

import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import {
  isUserAuthorizedForClient,
  assertSetupClientSheetBinding,
  canAccessPma,
  isReadOnlySession,
} from "../../../services/userPermissions.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  getSetupBankAccounts,
  saveSetupBankAccounts,
} from "../../../services/cashOpeningService.js";
import { getClientSetupConfig } from "../../../services/setupService.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";

export const config = {
  maxDuration: 60,
};

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Access denied: PMA configuration requires staff privileges." });
  }

  if (!assertTrustedOrigin(req)) {
    return res.status(403).json({ success: false, error: "Untrusted request origin." });
  }

  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({ success: false, error: "Read-only session cannot modify bank account settings." });
  }

  const rl = await checkRateLimit("setup-bank-accounts", sessionUser.email || getTrustedClientIp(req), 20, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const isAdmin = Boolean(!sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  let {
    clientId = "",
    clientName = "",
    masterSheetId = "",
    action,
    cashAccounts,
    taxReserveAccounts = [],
    nonCashAccounts,
  } = req.body || {};

  if (!String(clientId || "").trim() && !clientName) {
    return res.status(400).json({ success: false, error: "Missing required clientId or clientName parameter." });
  }

  const sheets = (await isSupabaseControlPlaneActive()) ? null : await getSheetsClient();
  const binding = await assertSetupClientSheetBinding(sessionUser, {
    clientId,
    clientName,
    masterSheetId,
    sheets,
  });
  if (!binding.authorized) {
    return res.status(binding.status || 403).json({ success: false, error: binding.error || "Access denied to this client." });
  }
  clientName = binding.clientName || clientName;

  let resolvedMasterId = masterSheetId || binding.masterSheetId || "";
  if (!resolvedMasterId) {
    const cfg = await getClientSetupConfig({ clientName }).catch(() => null);
    resolvedMasterId = cfg?.masterSheetId || "";
  }
  if (!resolvedMasterId) {
    return res.status(400).json({ success: false, error: "No Master workspace configured for this client." });
  }

  try {
    if (action === "load_bank_accounts") {
      const data = await getSetupBankAccounts({
        clientName,
        masterSheetId: resolvedMasterId,
      });
      return res.status(200).json({ success: true, ...data });
    }

    if (action === "save_bank_accounts") {
      if (!Array.isArray(cashAccounts) || !Array.isArray(nonCashAccounts)) {
        return res.status(400).json({ success: false, error: "cashAccounts and nonCashAccounts arrays are required." });
      }
      if (!Array.isArray(taxReserveAccounts)) {
        return res.status(400).json({ success: false, error: "taxReserveAccounts must be an array." });
      }
      if (cashAccounts.length > 20 || nonCashAccounts.length > 20 || taxReserveAccounts.length > 6) {
        return res.status(400).json({ success: false, error: "Bank account lists exceed maximum limit (20 cash/non-cash, 6 tax reserve)." });
      }
      const result = await saveSetupBankAccounts({
        clientName,
        masterSheetId: resolvedMasterId,
        cashAccounts,
        taxReserveAccounts,
        nonCashAccounts,
      });
      return res.status(200).json({ success: true, ...result });
    }

    return res.status(400).json({ success: false, error: "Invalid action specified." });
  } catch (err) {
    console.error("POST /api/setup/bank-accounts error:", err);
    const msg = isAdmin ? err.message : "Failed to process bank accounts.";
    return res.status(500).json({ success: false, error: msg });
  }
}
