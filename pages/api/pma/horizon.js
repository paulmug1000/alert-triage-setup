/**
 * ============================================================================
 * PMA HORIZON & SHEET BRIDGE WINDOW API: /api/pma/horizon
 * ============================================================================
 * GET:  Returns the client's continuous multi-year horizon metadata.
 *       Spreadsheet/Bridge window details (`sheetFyStartDate`,
 *       `bridgeOffsetYears`, `bridgeFyLabels`) are strictly redacted for
 *       non-admin users (`AGENTS.md` Rule 13).
 * POST: Strictly System-Admin only (`sessionUser.isAdmin && !isReadOnlySession`).
 *       Previews or executes a 3-FY Sheet Bridge window rollover (`dryRun: true`
 *       by default).
 * ============================================================================
 */

import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import {
  assertSetupClientSheetBinding,
  canAccessPma,
  isReadOnlySession,
} from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import {
  getClientHorizonSummary,
  previewRollClientSheetWindow,
  executeRollClientSheetWindow,
} from "../../../services/sheetBridge/sheetBridgeWindowService.js";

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

  const rl = await checkRateLimit("pma-horizon", sessionUser.email || getTrustedClientIp(req), 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const isSysAdmin = Boolean(sessionUser.isAdmin && !isReadOnlySession(sessionUser));

  if (req.method === "GET") {
    let { clientId = "", clientName, clientSheetId } = req.query || {};
    if (!clientId && !clientSheetId && clientName) {
      try {
        const ctx = await resolveSupabaseSheetContext({ clientName });
        if (ctx?.clientSheetId) clientSheetId = ctx.clientSheetId;
      } catch { }
    }
    const binding = await assertSetupClientSheetBinding(sessionUser, {
      clientId,
      clientName: clientName || "",
      clientSheetId: clientSheetId || "",
    });
    if (!binding.authorized) {
      return res.status(binding.status || 403).json({
        success: false,
        error: isSysAdmin ? (binding.error || "Access denied to this client.") : "Access denied to this client.",
      });
    }

    try {
      const targetName = binding.clientName || clientName;
      const summary = await getClientHorizonSummary({ clientName: targetName });
      if (!isSysAdmin) {
        return res.status(200).json({
          success: true,
          clientName: summary.clientName,
          pulseFyStartDate: summary.pulseFyStartDate,
          fyCount: summary.fyCount,
          pulseFyLabels: summary.pulseFyLabels,
        });
      }
      return res.status(200).json({
        success: true,
        ...summary,
      });
    } catch (err) {
      const msg = isSysAdmin
        ? (err.message || "Failed to load horizon summary.")
        : sanitizeSpreadsheetTerms(err.message || "Failed to load horizon summary.");
      return res.status(500).json({ success: false, error: msg });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (!isSysAdmin) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: System administrator privileges required.",
      });
    }

    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    let { clientId = "", clientName = "", clientSheetId = "", action = "preview_rollover", deltaYears = 1, dryRun = true } = body;

    if (!clientId && !clientSheetId && clientName) {
      try {
        const ctx = await resolveSupabaseSheetContext({ clientName });
        if (ctx?.clientSheetId) clientSheetId = ctx.clientSheetId;
      } catch { }
    }

    const binding = await assertSetupClientSheetBinding(sessionUser, {
      clientId,
      clientName,
      clientSheetId,
    });
    if (!binding.authorized) {
      return res.status(binding.status || 403).json({
        success: false,
        error: binding.error || "Access denied to this client.",
      });
    }

    const dy = Number(deltaYears);
    if (!Number.isInteger(dy) || (dy !== 1 && dy !== -1)) {
      return res.status(400).json({
        success: false,
        error: "deltaYears must be 1 or -1.",
      });
    }

    const targetName = binding.clientName || clientName;
    if (action === "preview_rollover") {
      try {
        const preview = await previewRollClientSheetWindow({
          clientName: targetName,
          deltaYears: dy,
        });
        return res.status(200).json({ success: true, ...preview });
      } catch (err) {
        return res.status(500).json({
          success: false,
          error: err.message || "Failed to preview rollover.",
        });
      }
    }

    if (action === "execute_rollover") {
      if (typeof dryRun !== "boolean") {
        return res.status(400).json({
          success: false,
          error: "dryRun must be a boolean.",
        });
      }
      try {
        const result = await executeRollClientSheetWindow({
          clientName: targetName,
          deltaYears: dy,
          dryRun,
          actorEmail: sessionUser.email || "",
        });
        return res.status(200).json({ success: true, ...result });
      } catch (err) {
        return res.status(500).json({
          success: false,
          error: err.message || "Failed to execute rollover.",
        });
      }
    }

    return res.status(400).json({
      success: false,
      error: `Unsupported action "${action}". Expected "preview_rollover" or "execute_rollover".`,
    });
  }

  return res.status(405).json({ success: false, error: "Method not allowed." });
}
