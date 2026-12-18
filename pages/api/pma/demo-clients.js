/**
 * ============================================================================
 * PMA DEMO CLIENTS MANAGER API: /api/pma/demo-clients
 * ============================================================================
 * System-Admin only (`sessionUser.isAdmin && !isReadOnlySession`) endpoint to
 * inspect, preview (dry-run), trigger (1st closing balance / 4th roll-forward /
 * full rebuild / CRM sheet sync / baseline reset), and configure automated
 * monthly maintenance for allowlisted demo clients (`APPTEST`, `Ayefour Design`).
 * ============================================================================
 */

import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { canAccessPma, isReadOnlySession } from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";
import {
  isAllowedDemoClientName,
  getCanonicalDemoClientName,
} from "../../../services/demoClients/demoClientDataGenerator.js";
import {
  getDemoClientsOverview,
  saveDemoClientsConfig,
  runDemoClientClosingBalanceUpdate,
  runDemoClientRefresh,
  resetDemoClientToBaseline,
  runApptestCrmSheetSyncAction,
} from "../../../services/demoClients/demoClientRefreshService.js";

export const config = {
  maxDuration: 300,
};

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "private, no-store");

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access restricted." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const isSysAdmin = Boolean(sessionUser.isAdmin && !isReadOnlySession(sessionUser));
  if (!isSysAdmin) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: System Administrator privileges required to manage Demo clients.",
    });
  }

  const rl = await checkRateLimit("pma-demo-clients", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  if (req.method === "GET") {
    try {
      const overview = await getDemoClientsOverview();
      return res.status(200).json({ success: true, ...overview });
    } catch (err) {
      return res.status(500).json({ success: false, error: err?.message || "Failed loading demo clients status." });
    }
  }

  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }

  if (!assertTrustedOrigin(req, res)) return;

  const actor = String(sessionUser.name || sessionUser.email || "Admin").trim();
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const action = String(body.action || "").trim();

  try {
    if (action === "save_config") {
      const nextConfig = await saveDemoClientsConfig({
        patch: body.config && typeof body.config === "object" ? body.config : {},
        updatedBy: actor,
      });
      return res.status(200).json({ success: true, action, config: nextConfig });
    }

    const rawClientName = String(body.clientName || "").trim();
    if (!isAllowedDemoClientName(rawClientName)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid or non-demo clientName. Only allowlisted demo clients ("APPTEST", "Ayefour Design") are permitted.',
      });
    }
    const clientName = getCanonicalDemoClientName(rawClientName);

    if (action === "preview") {
      const mode = body.mode === "full_rebuild" ? "full_rebuild" : "monthly_rollforward";
      const result = await runDemoClientRefresh({
        clientName,
        mode,
        dryRun: true,
        syncCrmSheet: body.syncCrmSheet !== false,
        actor,
      });
      return res.status(200).json({ success: true, action, ...result });
    }

    if (action === "update_closing_balance") {
      const dryRun = body.dryRun === true;
      const result = await runDemoClientClosingBalanceUpdate({
        clientName,
        dryRun,
        syncSheetBridge: body.syncSheetBridge !== false,
        actor,
      });
      return res.status(200).json({ success: true, action, ...result });
    }

    if (action === "run_rollforward") {
      const dryRun = body.dryRun === true;
      const result = await runDemoClientRefresh({
        clientName,
        mode: "monthly_rollforward",
        dryRun,
        syncCrmSheet: body.syncCrmSheet !== false,
        syncSheetBridge: body.syncSheetBridge !== false,
        saveAsBaseline: Boolean(body.saveAsBaseline),
        actor,
      });
      return res.status(200).json({ success: true, action, ...result });
    }

    if (action === "rebuild_and_save_baseline") {
      const dryRun = body.dryRun === true;
      const result = await runDemoClientRefresh({
        clientName,
        mode: "full_rebuild",
        dryRun,
        syncCrmSheet: body.syncCrmSheet !== false,
        syncSheetBridge: body.syncSheetBridge !== false,
        saveAsBaseline: true,
        actor,
      });
      return res.status(200).json({ success: true, action, ...result });
    }

    if (action === "reset_to_baseline") {
      const result = await resetDemoClientToBaseline({
        clientName,
        snapshotId: typeof body.snapshotId === "string" ? body.snapshotId.trim() : null,
        actor,
      });
      return res.status(200).json({ success: true, action, ...result });
    }

    if (action === "sync_crm_sheet") {
      if (clientName !== "APPTEST") {
        return res.status(400).json({
          success: false,
          error: "External Google Sheet CRM sync is only supported for APPTEST.",
        });
      }
      const dryRun = body.dryRun === true;
      const result = await runApptestCrmSheetSyncAction({ dryRun, actor });
      return res.status(200).json({ success: true, action, ...result });
    }

    return res.status(400).json({ success: false, error: `Unknown Demo clients action "${action}".` });
  } catch (err) {
    return res.status(500).json({ success: false, error: err?.message || "Demo client operation failed." });
  }
}
