/**
 * ============================================================================
 * SETUP PROVISION API: /api/setup/provision
 * ============================================================================
 * 
 * POST: Runs the end-to-end client provisioning engine:
 * 1. Creates client folder in Google Drive.
 * 2. Duplicates Master, Client, Recon templates & creates backup sheet.
 * 3. Shares files and syncs KeyInfo cross-links.
 * 4. Enrolls in Client Version Tracker, Automation Commander, and Reporting Control.
 * 5. Seeds ClientSetupOverview & ClientSetupTasks in Automation Commander.
 * 6. Seeds Redis setup config and logs activity.
 */

import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { provisionNewClientSystem } from "../../../services/setupService.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";

export const config = {
  maxDuration: 300,
};

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  // Provisioning is an admin-level operation (never allowed in read-only mode)
  if (sessionUser.isReadOnly || (!sessionUser.isAdmin && sessionUser.role !== "Admin")) {
    return res.status(403).json({ success: false, error: "Only administrators can provision new client systems." });
  }

  const rl = await checkRateLimit("setup-provision", sessionUser.email || getTrustedClientIp(req), 10, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many provisioning requests. Please wait a moment." });
  }

  const {
    clientName,
    clientMode,
    masterMode,
    accountingTool,
    crmTool,
    crmDrives,
    targetParentFolderId,
    existingFolderId
  } = req.body || {};

  if (!clientName || !clientName.trim()) {
    return res.status(400).json({ success: false, error: "Client name is required." });
  }

  if (!["supabase", "sheet"].includes(clientMode) || !["supabase", "sheet"].includes(masterMode)) {
    return res.status(400).json({
      success: false,
      error: "Please specify whether Client and Master sheets should be provisioned in Supabase or Google Sheets."
    });
  }

  try {
    const result = await provisionNewClientSystem({
      clientName: clientName.trim(),
      clientMode,
      masterMode,
      accountingTool: accountingTool || "None",
      crmTool: crmTool || "None",
      crmDrives: crmDrives || "NA",
      targetParentFolderId,
      existingFolderId: existingFolderId ? String(existingFolderId).trim() : "",
      userEmail: sessionUser.email
    });

    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error("POST /api/setup/provision error:", err);
    return res.status(err?.statusCode || 500).json({ success: false, error: err.message });
  }
}
