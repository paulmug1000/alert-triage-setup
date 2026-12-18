import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { getClients } from "../../../services/workspaces.js";
import { assertSetupClientSheetBinding, canAccessPma, isReadOnlySession } from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveSupabaseSheetContext, flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";
import {
  listClientEmployeeBonuses,
  previewBonusEntries,
  extractBonusesWithAi,
  saveEmployeeBonusesBatch,
  updateSingleEmployeeBonus,
  deleteEmployeeBonuses,
  previewPullBudgetPlannedBonuses,
  applyPullBudgetPlannedBonuses,
} from "../../../services/employeeBonusesService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export const config = {
  api: {
    bodyParser: {
      sizeLimit: "8mb",
    },
  },
};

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
  const rl = await checkRateLimit("pma-salary-bonuses", rlKey, 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));

  if (req.method === "GET") {
    let { clientId = "", clientName = "", masterSheetId = "", clientSheetId = "", monthKey = "" } = req.query;

    if (!clientId && !clientSheetId && clientName) {
      try {
        const all = await getClients();
        const match = all.find((c) => c.clientName?.toLowerCase() === String(clientName).toLowerCase().trim());
        if (match) {
          masterSheetId = masterSheetId || match.masterSheetId;
          clientSheetId = clientSheetId || match.clientSheetId;
        }
      } catch (e) {
        console.warn("Failed to resolve client sheets in GET /api/pma/salary-bonuses:", e?.message);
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
      const data = await listClientEmployeeBonuses({
        sbCtx,
        periodYm: monthKey ? String(monthKey).trim() : null,
      });
      return res.status(200).json({ success: true, ...data });
    } catch (err) {
      console.error("Error in GET /api/pma/salary-bonuses:", err);
      const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
      return res.status(status).json({
        success: false,
        error: isSysAdmin
          ? err?.message || "Failed to load one-off bonuses."
          : sanitizeSpreadsheetTerms(err?.message || "Failed to load one-off bonuses."),
      });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;

    const body = req.body || {};
    const action = String(body.action || "").trim();
    const isReadPreview = action === "preview_pull_budget_bonuses" || action === "preview_bonuses";
    if (!isReadPreview && isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only session cannot modify salary bonuses." });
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
        console.warn("Failed to resolve client sheets in POST /api/pma/salary-bonuses:", e?.message);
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

      if (action === "extract_bonuses") {
        const aiRl = await checkRateLimit("pma-salary-bonuses-ai", rlKey, 20, 60);
        if (!aiRl.allowed) {
          return res.status(429).json({
            success: false,
            error: "Too many AI extraction requests. Please wait a minute and try again.",
          });
        }
        const { monthKey = "", inputType = "image", images = [], rawText = "" } = body;
        const result = await extractBonusesWithAi({
          sbCtx,
          inputType,
          images,
          rawText,
          periodYm: monthKey,
          sessionUser,
        });
        return res.status(200).json({ success: true, ...result });
      }

      if (action === "preview_bonuses") {
        const { monthKey = "", rows = [] } = body;
        const result = await previewBonusEntries({
          sbCtx,
          periodYm: monthKey,
          rows,
        });
        return res.status(200).json({ success: true, ...result });
      }

      if (action === "preview_pull_budget_bonuses") {
        const result = await previewPullBudgetPlannedBonuses({
          sbCtx,
          fyStartYm: String(body.fyStartYm || "").trim(),
          periodYm: String(body.monthKey || body.periodYm || "").trim(),
        });
        return res.status(200).json({ success: true, ...result });
      }

      if (action === "apply_pull_budget_bonuses") {
        const items = Array.isArray(body.items) ? body.items : [];
        if (items.length > 200) {
          return res.status(400).json({ success: false, error: "At most 200 bonus items can be pulled at once." });
        }
        const result = await applyPullBudgetPlannedBonuses({
          sbCtx,
          items,
          sessionUser,
        });
        mutatedClientName = sbCtx.clientName || resolvedClientName;
        return res.status(200).json(result);
      }

      if (action === "save_bonuses_batch") {
        const { monthKey = "", label = "", source = "manual", entries = [], aliasesToSave = [], alsoApplyToBudget = false } = body;
        const result = await saveEmployeeBonusesBatch({
          sbCtx,
          periodYm: monthKey,
          label,
          source,
          entries,
          aliasesToSave,
          alsoApplyToBudget: Boolean(alsoApplyToBudget),
          sessionUser,
        });
        mutatedClientName = sbCtx.clientName || resolvedClientName;
        return res.status(200).json(result);
      }

      if (action === "update_bonus") {
        const { bonusId = "", amount, label, note } = body;
        const result = await updateSingleEmployeeBonus({
          sbCtx,
          bonusId,
          amount,
          label,
          note,
          sessionUser,
        });
        mutatedClientName = sbCtx.clientName || resolvedClientName;
        return res.status(200).json(result);
      }

      if (action === "delete_bonus") {
        const { bonusId = null, batchId = null } = body;
        const result = await deleteEmployeeBonuses({
          sbCtx,
          bonusId,
          batchId,
          sessionUser,
        });
        mutatedClientName = sbCtx.clientName || resolvedClientName;
        return res.status(200).json(result);
      }

      return res.status(400).json({ success: false, error: "Invalid action." });
    } catch (err) {
      console.error(`Error in POST /api/pma/salary-bonuses (action=${action}):`, err);
      const status =
        Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
          ? err.statusCode
          : err?.status === 429
            ? 429
            : 500;
      return res.status(status).json({
        success: false,
        error: isSysAdmin
          ? err?.message || "Failed to process one-off bonuses request."
          : sanitizeSpreadsheetTerms(err?.message || "Failed to process one-off bonuses request."),
      });
    } finally {
      if (mutatedClientName) {
        await flushImmediateAndScheduleBackgroundClientRecomputes(null, mutatedClientName).catch(() => {});
      }
    }
  }

  return res.status(405).json({ success: false, error: "Method not allowed." });
}
