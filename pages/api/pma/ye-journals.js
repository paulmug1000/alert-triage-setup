/**
 * ============================================================================
 * PMA API: /api/pma/ye-journals
 * ============================================================================
 * GET:  Returns Month 12 / Month 1 manual journals, current per-line
 *       treatments, financial year list, and depreciation treatment settings.
 * POST: action = "save_journal_treatments" | "save_depreciation_treatment"
 *
 * Security (AGENTS.md Rule 15):
 *   - Authenticated live session + `canAccessPma`
 *   - Dual-sheet/client binding via `assertSetupClientSheetBinding`
 *   - CSRF origin check + non-read-only guard on POST
 *   - Rate limit + bounded `decisions` array (<= 200)
 * ============================================================================
 */

import {
  resolveLiveSessionUser,
  checkRateLimit,
  getTrustedClientIp,
} from "../../../services/authService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import {
  assertSetupClientSheetBinding,
  canAccessPma,
  isReadOnlySession,
} from "../../../services/userPermissions.js";
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  getClientYeJournalsOverview,
  applyYeJournalDecisionsAndResyncClient,
  saveAndApplyClientDepreciationTreatment,
  switchClientFyDepreciationToAsIs,
} from "../../../services/yeJournalTreatmentsService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export const config = {
  maxDuration: 120,
};

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }
  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access restricted to PMA staff." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("pma-ye-journals", sessionUser.email || getTrustedClientIp(req), 40, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please try again shortly." });
  }

  const isAdmin = Boolean(!sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  const src = req.method === "GET" ? (req.query || {}) : (req.body || {});
  const clientId = String(src.clientId || "").trim();
  const clientName = String(src.clientName || "").trim();
  const clientSheetId = String(src.clientSheetId || "").trim();
  const masterSheetId = String(src.masterSheetId || "").trim();

  if (!clientId && !clientName && !clientSheetId) {
    return res.status(400).json({ success: false, error: "Missing required client identifier." });
  }

  const sheets = (await isSupabaseControlPlaneActive()) ? null : await getSheetsClient();
  const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
    clientId,
    clientName,
    clientSheetId,
    masterSheetId,
    sheets,
  });
  if (!bindAuth.authorized) {
    return res.status(bindAuth.status || 403).json({
      success: false,
      error: isAdmin ? (bindAuth.error || "Access denied to this client.") : "Access denied to this client.",
    });
  }

  const sbCtx = await resolveSupabaseSheetContext({
    clientId: bindAuth.clientId || clientId || "",
    spreadsheetId: bindAuth.masterSheetId || bindAuth.clientSheetId || clientSheetId || "",
    clientName: bindAuth.clientName || clientName || "",
  });
  if (!sbCtx?.clientId) {
    return res.status(404).json({ success: false, error: "Client workspace context could not be resolved." });
  }

  if (req.method === "GET") {
    try {
      const scanLive = req.query.scanLive === "true" || req.query.scanLive === true;
      if (scanLive) {
        if (!assertTrustedOrigin(req, res)) return;
        if (isReadOnlySession(sessionUser)) {
          return res.status(403).json({ success: false, error: "Read-only session cannot trigger live journal scans." });
        }
      }
      const data = await getClientYeJournalsOverview(sbCtx, { scanLive });
      if (!isAdmin && data?.warning) {
        data.warning = sanitizeSpreadsheetTerms(data.warning);
      }
      return res.status(200).json(data);
    } catch (err) {
      console.error("GET /api/pma/ye-journals error:", err);
      return res.status(500).json({
        success: false,
        error: isAdmin ? (err?.message || "Failed to load year-end journals.") : sanitizeSpreadsheetTerms(err?.message || "Failed to load year-end journals."),
      });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only session cannot modify journal or depreciation settings." });
    }

    const {
      action = "",
      decisions = [],
      depreciationTreatment = null,
      openedFromAlert = false,
      originAlertKey = "",
      sessionId = "",
    } = req.body || {};

    const alertAckMeta = {
      openedFromAlert: Boolean(openedFromAlert),
      originAlertKey: String(originAlertKey || "").trim().slice(0, 500),
      sessionId: String(sessionId || "").trim().slice(0, 120),
      sessionUser,
    };

    try {
      if (action === "save_journal_treatments") {
        if (!Array.isArray(decisions) || decisions.length > 200) {
          return res.status(400).json({
            success: false,
            error: "decisions must be an array of at most 200 journal lines.",
          });
        }
        const result = await applyYeJournalDecisionsAndResyncClient(sbCtx, {
          decisions,
          depreciationTreatment: depreciationTreatment && typeof depreciationTreatment === "object"
            ? depreciationTreatment
            : null,
          userEmail: sessionUser.email || "",
          ...alertAckMeta,
        });
        return res.status(200).json(result);
      }

      if (action === "save_depreciation_treatment") {
        if (!depreciationTreatment || typeof depreciationTreatment !== "object" || Array.isArray(depreciationTreatment)) {
          return res.status(400).json({
            success: false,
            error: "depreciationTreatment must be a valid object.",
          });
        }
        const result = await saveAndApplyClientDepreciationTreatment(sbCtx, depreciationTreatment, {
          userEmail: sessionUser.email || "",
          ...alertAckMeta,
        });
        return res.status(200).json(result);
      }

      if (action === "switch_fy_depreciation_to_as_is") {
        const fyStartYm = String(req.body?.fyStartYm || "").trim();
        if (fyStartYm && !/^\d{4}-\d{2}$/.test(fyStartYm)) {
          return res.status(400).json({
            success: false,
            error: "fyStartYm must be formatted as YYYY-MM.",
          });
        }
        const includeFutureFys = req.body?.includeFutureFys !== false;
        const result = await switchClientFyDepreciationToAsIs(sbCtx, {
          fyStartYm,
          includeFutureFys,
          userEmail: sessionUser.email || "",
        });
        return res.status(200).json(result);
      }

      return res.status(400).json({ success: false, error: "Invalid action specified." });
    } catch (err) {
      console.error("POST /api/pma/ye-journals error:", err);
      return res.status(500).json({
        success: false,
        error: isAdmin ? (err?.message || "Failed to save settings.") : sanitizeSpreadsheetTerms(err?.message || "Failed to save settings."),
      });
    }
  }

  res.setHeader("Allow", ["GET", "POST"]);
  return res.status(405).json({ success: false, error: `Method ${req.method} not allowed.` });
}
