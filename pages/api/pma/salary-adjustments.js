import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { getClients } from "../../../services/workspaces.js";
import { assertSetupClientSheetBinding, canAccessPma, isReadOnlySession } from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import {
  resolveSupabaseSheetContext,
  flushImmediateAndScheduleBackgroundClientRecomputes,
} from "../../../services/masterEngineService.js";
import {
  listClientEmployeeAdjustments,
  saveEmployeeAdjustment,
  deleteEmployeeAdjustment,
  toggleEmployeeAdjustment,
  saveClientDefaultMaternityPolicy,
  saveClientSmallEmployersRelief,
  saveStatutoryRecoveryActualDirect,
  previewPullLiveTemporaryAdjustments,
  applyPullLiveTemporaryAdjustments,
} from "../../../services/employeeAdjustmentsService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

function sanitizeAdjustmentsForRole(list, isSysAdmin) {
  if (isSysAdmin || !Array.isArray(list)) return list;
  return list.map((adj) => {
    if (!adj || typeof adj !== "object") return adj;
    const { sheet_row_num: _srn, ...rest } = adj;
    return rest;
  });
}

function sanitizeCandidatesForRole(list, isSysAdmin) {
  if (isSysAdmin || !Array.isArray(list)) return list;
  return list.map((c) => {
    if (!c || typeof c !== "object") return c;
    const { budgetSheetRow: _bsr, ...rest } = c;
    return rest;
  });
}

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access restricted to Pulse Portal" });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const rlKey = sessionUser.email || getTrustedClientIp(req);
  const rl = await checkRateLimit("pma-salary-adjustments", rlKey, 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));

  if (req.method === "GET") {
    let { clientId = "", clientName = "", masterSheetId = "", clientSheetId = "", scope = "live", fyStartYm = "" } = req.query;

    if (!clientId && !clientSheetId && clientName) {
      try {
        const all = await getClients();
        const match = all.find((c) => c.clientName?.toLowerCase() === String(clientName).toLowerCase().trim());
        if (match) {
          masterSheetId = masterSheetId || match.masterSheetId;
          clientSheetId = clientSheetId || match.clientSheetId;
        }
      } catch (e) {
        console.warn("Failed to resolve client sheets in GET /api/pma/salary-adjustments:", e?.message);
      }
    }

    if (!clientId && !clientSheetId && !masterSheetId) {
      return res.status(400).json({ success: false, error: "Missing required clientId parameter." });
    }

    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId,
      clientName,
      masterSheetId,
      clientSheetId,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({
        success: false,
        error: isSysAdmin ? bindAuth.error || "Access denied to this client." : "Access denied to this client.",
      });
    }

    const resolvedClientName = bindAuth.clientName || clientName;
    const resolvedClientSheetId = clientSheetId || bindAuth.clientSheetId;
    const resolvedMasterSheetId = masterSheetId || bindAuth.masterSheetId;

    try {
      const sbCtx = await resolveSupabaseSheetContext({
        clientId: bindAuth.clientId || clientId,
        spreadsheetId: resolvedClientSheetId || resolvedMasterSheetId,
        clientName: resolvedClientName,
      });
      if (!sbCtx?.clientId) {
        return res.status(404).json({ success: false, error: "Client workspace not found." });
      }
      const data = await listClientEmployeeAdjustments({
        sbCtx,
        scope: String(scope || "live").trim(),
        fyStartYm: String(fyStartYm || "").trim(),
      });
      return res.status(200).json({
        success: true,
        ...data,
        adjustments: sanitizeAdjustmentsForRole(data.adjustments, isSysAdmin),
      });
    } catch (err) {
      console.error("Error in GET /api/pma/salary-adjustments:", err);
      const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
      return res.status(status).json({
        success: false,
        error: isSysAdmin
          ? err?.message || "Failed to load temporary salary adjustments."
          : sanitizeSpreadsheetTerms(err?.message || "Failed to load temporary salary adjustments."),
      });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    const body = req.body || {};
    const action = String(body.action || "").trim();
    const isReadPreview = action === "preview_pull_live_adjustments";
    if (!isReadPreview && isReadOnlySession(sessionUser)) {
      return res.status(403).json({
        success: false,
        error: "Read-only session cannot modify temporary salary adjustments.",
      });
    }

    let { clientId = "", clientName = "", masterSheetId = "", clientSheetId = "" } = body;
    if (!clientId && !clientSheetId && clientName) {
      try {
        const all = await getClients();
        const match = all.find((c) => c.clientName?.toLowerCase() === String(clientName).toLowerCase().trim());
        if (match) {
          masterSheetId = masterSheetId || match.masterSheetId;
          clientSheetId = clientSheetId || match.clientSheetId;
        }
      } catch (e) {
        console.warn("Failed to resolve client sheets in POST /api/pma/salary-adjustments:", e?.message);
      }
    }

    if (!clientId && !clientSheetId && !masterSheetId) {
      return res.status(400).json({ success: false, error: "Missing required clientId parameter." });
    }

    const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
      clientId,
      clientName,
      masterSheetId,
      clientSheetId,
    });
    if (!bindAuth.authorized) {
      return res.status(bindAuth.status || 403).json({
        success: false,
        error: isSysAdmin ? bindAuth.error || "Access denied to this client." : "Access denied to this client.",
      });
    }

    const resolvedClientName = bindAuth.clientName || clientName;
    const resolvedClientSheetId = clientSheetId || bindAuth.clientSheetId;
    const resolvedMasterSheetId = masterSheetId || bindAuth.masterSheetId;

    let mutatedClientName = "";
    try {
      const sbCtx = await resolveSupabaseSheetContext({
        clientId: bindAuth.clientId || clientId,
        spreadsheetId: resolvedClientSheetId || resolvedMasterSheetId,
        clientName: resolvedClientName,
      });
      if (!sbCtx?.clientId) {
        return res.status(404).json({ success: false, error: "Client workspace not found." });
      }

      if (action === "save_adjustment") {
        const result = await saveEmployeeAdjustment({
          sbCtx,
          scope: body.scope || "live",
          adjustmentId: body.adjustmentId || null,
          payload: body.adjustment && typeof body.adjustment === "object" ? body.adjustment : body,
          sessionUser,
        });
        mutatedClientName = sbCtx.clientName || resolvedClientName;
        return res.status(200).json({
          ...result,
          adjustments: sanitizeAdjustmentsForRole(result.adjustments, isSysAdmin),
        });
      }

      if (action === "delete_adjustment") {
        const result = await deleteEmployeeAdjustment({
          sbCtx,
          adjustmentId: body.adjustmentId,
          sessionUser,
        });
        mutatedClientName = sbCtx.clientName || resolvedClientName;
        return res.status(200).json({
          ...result,
          adjustments: sanitizeAdjustmentsForRole(result.adjustments, isSysAdmin),
        });
      }

      if (action === "toggle_adjustment") {
        const result = await toggleEmployeeAdjustment({
          sbCtx,
          adjustmentId: body.adjustmentId,
          enabled: body.enabled,
          sessionUser,
        });
        mutatedClientName = sbCtx.clientName || resolvedClientName;
        return res.status(200).json({
          ...result,
          adjustments: sanitizeAdjustmentsForRole(result.adjustments, isSysAdmin),
        });
      }

      if (action === "save_default_maternity_policy") {
        const result = await saveClientDefaultMaternityPolicy({
          sbCtx,
          policy: body.policy || {},
          sessionUser,
        });
        mutatedClientName = sbCtx.clientName || resolvedClientName;
        return res.status(200).json(result);
      }

      if (action === "save_small_employers_relief") {
        const result = await saveClientSmallEmployersRelief({
          sbCtx,
          eligible: body.eligible,
          sessionUser,
        });
        mutatedClientName = sbCtx.clientName || resolvedClientName;
        return res.status(200).json(result);
      }

      if (action === "save_statutory_recovery_actual") {
        const result = await saveStatutoryRecoveryActualDirect({
          sbCtx,
          monthKey: body.monthKey,
          amount: body.amount,
          source: body.source || "manual",
          clear: Boolean(body.clear),
          sessionUser,
        });
        mutatedClientName = sbCtx.clientName || resolvedClientName;
        return res.status(200).json(result);
      }

      if (action === "preview_pull_live_adjustments") {
        const result = await previewPullLiveTemporaryAdjustments({
          sbCtx,
          fyIdx: body.fyIdx,
          fyStartYm: body.fyStartYm || "",
        });
        return res.status(200).json({
          ...result,
          candidates: sanitizeCandidatesForRole(result.candidates, isSysAdmin),
        });
      }

      if (action === "apply_pull_live_adjustments") {
        const selectedIds = Array.isArray(body.selectedIds) ? body.selectedIds : [];
        if (selectedIds.length > 200) {
          return res.status(400).json({ success: false, error: "Too many adjustments selected (max 200)." });
        }
        const result = await applyPullLiveTemporaryAdjustments({
          sbCtx,
          fyIdx: body.fyIdx,
          fyStartYm: body.fyStartYm || "",
          selectedIds,
          replaceExisting: Boolean(body.replaceExisting),
          sessionUser,
        });
        mutatedClientName = sbCtx.clientName || resolvedClientName;
        return res.status(200).json({
          ...result,
          adjustments: sanitizeAdjustmentsForRole(result.adjustments, isSysAdmin),
        });
      }

      return res.status(400).json({ success: false, error: "Invalid action." });
    } catch (err) {
      console.error(`Error in POST /api/pma/salary-adjustments (action=${action}):`, err);
      const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
      return res.status(status).json({
        success: false,
        error: isSysAdmin
          ? err?.message || "Failed to process temporary adjustment request."
          : sanitizeSpreadsheetTerms(err?.message || "Failed to process temporary adjustment request."),
      });
    } finally {
      if (mutatedClientName) {
        await flushImmediateAndScheduleBackgroundClientRecomputes(null, mutatedClientName).catch(() => {});
      }
    }
  }

  return res.status(405).json({ success: false, error: "Method not allowed. Use GET or POST." });
}
