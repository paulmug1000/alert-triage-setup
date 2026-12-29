import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import {
  resolveAuthorizedApiTenant,
  canViewSalariesAndDividends,
  isReadOnlySession,
} from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertClientPortalLive, assertPortalBudgetAllowed } from "../../../services/setupService.js";
import { invalidatePmaClientCache } from "../../../services/cacheService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveSupabaseSheetContext,
  flushImmediateAndScheduleBackgroundClientRecomputes,
} from "../../../services/masterEngineService.js";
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

const BONUS_HIDDEN_COORD_KEYS = new Set([
  "masterSheetId",
  "clientSheetId",
  "sheetRow",
  "sheet_row_num",
  "colLetter",
  "colIdx",
  "colStartLetter",
  "colEndLetter",
  "colStartIdx",
  "totalColLetter",
]);

function stripBonusCoordsDeep(value) {
  if (Array.isArray(value)) return value.map(stripBonusCoordsDeep);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (BONUS_HIDDEN_COORD_KEYS.has(k)) continue;
    out[k] = v && typeof v === "object" ? stripBonusCoordsDeep(v) : v;
  }
  return out;
}

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", ["GET", "POST"]);
    return res.status(405).json({ success: false, error: "Method not allowed. Use GET or POST." });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  if (!canViewSalariesAndDividends(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Senior users cannot access or modify salaries or bonuses.",
    });
  }

  const rlKey = sessionUser.email || getTrustedClientIp(req);
  const rl = await checkRateLimit("portal-salary-bonuses", rlKey, 120, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const src = req.method === "GET" ? req.query || {} : req.body || {};
  const action = req.method === "POST" ? String(src.action || "").trim() : "";

  if (req.method === "POST") {
    const isReadPreview = action === "preview_pull_budget_bonuses" || action === "preview_bonuses";
    if (!isReadPreview && isReadOnlySession(sessionUser)) {
      return res.status(403).json({
        success: false,
        error: "Pulse is read-only when logged in with a one-time password.",
      });
    }
  }

  const reqClientId = String(src.clientId || "").trim();
  const reqClientSheetId = String(src.clientSheetId || "").trim();
  const reqClientName = String(src.clientName || "").trim();

  if (!reqClientId && !reqClientSheetId) {
    return res.status(400).json({ success: false, error: "Missing required clientId." });
  }

  let auth = await resolveAuthorizedApiTenant(sessionUser, {
    clientId: reqClientId,
    clientSheetId: reqClientSheetId,
    clientName: reqClientName,
    sheets: null,
  });
  if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
    const sheets = await getSheetsClient();
    auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId: reqClientSheetId,
      clientName: reqClientName,
      sheets,
    });
  }
  if (!auth.authorized) {
    return res.status(auth.status || 403).json({
      success: false,
      error: isSysAdmin ? auth.error || "Access denied." : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
    });
  }

  const resolvedClientName = auth.clientName || reqClientName;
  const resolvedClientSheetId = auth.clientSheetId;
  const resolvedMasterSheetId = auth.masterSheetId;

  const liveGate = await assertClientPortalLive(sessionUser, resolvedClientName, res);
  if (!liveGate.allowed) return;

  const budgetGate = await assertPortalBudgetAllowed(sessionUser, {
    clientId: auth.clientId || reqClientId,
    clientName: resolvedClientName,
  });
  const budgetAllowed = Boolean(budgetGate?.allowed);

  const invalidateAllCaches = async () => {
    try {
      await invalidatePmaClientCache(resolvedClientSheetId, resolvedMasterSheetId || null, [
        "salaries",
        "outgoings",
        "performance",
        "dashboard",
        "cash",
        "views",
      ]);
    } catch (cacheErr) {
      console.warn("portal/salary-bonuses cache invalidation warning:", cacheErr?.message);
    }
  };

  if (req.method === "GET") {
    try {
      const sbCtx = await resolveSupabaseSheetContext({
        clientId: auth.clientId || reqClientId,
        spreadsheetId: resolvedClientSheetId || resolvedMasterSheetId,
        clientName: resolvedClientName,
      });
      if (!sbCtx?.clientId) {
        return res.status(404).json({ success: false, error: "Client workspace not found." });
      }
      const monthKey = src.monthKey ? String(src.monthKey).trim() : "";
      const data = await listClientEmployeeBonuses({
        sbCtx,
        periodYm: monthKey || null,
      });
      const out = {
        success: true,
        ...data,
        ...(budgetAllowed ? {} : { budgetFyContext: null }),
      };
      return res.status(200).json(isSysAdmin ? out : stripBonusCoordsDeep(out));
    } catch (err) {
      console.error("Error in GET /api/portal/salary-bonuses:", err);
      const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
      return res.status(status).json({
        success: false,
        error: isSysAdmin
          ? err?.message || "Failed to load one-off bonuses."
          : sanitizeSpreadsheetTerms(err?.message || "Failed to load one-off bonuses."),
      });
    }
  }

  let mutatedClientName = "";
  try {
    const sbCtx = await resolveSupabaseSheetContext({
      clientId: auth.clientId || reqClientId,
      spreadsheetId: resolvedClientSheetId || resolvedMasterSheetId,
      clientName: resolvedClientName,
    });
    if (!sbCtx?.clientId) {
      return res.status(404).json({ success: false, error: "Client workspace not found." });
    }

    if (action === "extract_bonuses") {
      const aiRl = await checkRateLimit("portal-salary-bonuses-ai", rlKey, 20, 60);
      if (!aiRl.allowed) {
        return res.status(429).json({
          success: false,
          error: "Too many AI extraction requests. Please wait a minute and try again.",
        });
      }
      const { monthKey = "", inputType = "image", images = [], rawText = "" } = req.body || {};
      if (Array.isArray(images) && images.length > 10) {
        return res.status(400).json({ success: false, error: "At most 10 images can be extracted at once." });
      }
      if (typeof rawText === "string" && rawText.length > 100000) {
        return res.status(400).json({ success: false, error: "Text input is too large (max 100,000 characters)." });
      }
      const result = await extractBonusesWithAi({
        sbCtx,
        inputType,
        images,
        rawText,
        periodYm: monthKey,
        sessionUser,
      });
      return res.status(200).json(isSysAdmin ? { success: true, ...result } : stripBonusCoordsDeep({ success: true, ...result }));
    }

    if (action === "preview_bonuses") {
      const { monthKey = "", rows = [] } = req.body || {};
      if (!Array.isArray(rows) || rows.length > 500) {
        return res.status(400).json({ success: false, error: "At most 500 bonus rows can be previewed at once." });
      }
      const result = await previewBonusEntries({
        sbCtx,
        periodYm: monthKey,
        rows,
      });
      return res.status(200).json(isSysAdmin ? { success: true, ...result } : stripBonusCoordsDeep({ success: true, ...result }));
    }

    if (action === "preview_pull_budget_bonuses") {
      if (!budgetAllowed) {
        return res.status(403).json({
          success: false,
          error: budgetGate?.error || "Budget functionality is not enabled for this workspace.",
        });
      }
      const result = await previewPullBudgetPlannedBonuses({
        sbCtx,
        fyStartYm: String(req.body?.fyStartYm || "").trim(),
        periodYm: String(req.body?.monthKey || req.body?.periodYm || "").trim(),
      });
      return res.status(200).json(isSysAdmin ? { success: true, ...result } : stripBonusCoordsDeep({ success: true, ...result }));
    }

    if (action === "apply_pull_budget_bonuses") {
      if (!budgetAllowed) {
        return res.status(403).json({
          success: false,
          error: budgetGate?.error || "Budget functionality is not enabled for this workspace.",
        });
      }
      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      if (items.length > 200) {
        return res.status(400).json({ success: false, error: "At most 200 bonus items can be pulled at once." });
      }
      const result = await applyPullBudgetPlannedBonuses({
        sbCtx,
        items,
        sessionUser,
      });
      mutatedClientName = sbCtx.clientName || resolvedClientName;
      await invalidateAllCaches();
      return res.status(200).json(isSysAdmin ? result : stripBonusCoordsDeep(result));
    }

    if (action === "save_bonuses_batch") {
      const {
        monthKey = "",
        label = "",
        source = "manual",
        entries = [],
        aliasesToSave = [],
        alsoApplyToBudget = false,
      } = req.body || {};
      if (!Array.isArray(entries) || entries.length > 500) {
        return res.status(400).json({ success: false, error: "At most 500 bonus entries can be saved at once." });
      }
      if (Array.isArray(aliasesToSave) && aliasesToSave.length > 200) {
        return res.status(400).json({ success: false, error: "At most 200 aliases can be saved at once." });
      }
      const result = await saveEmployeeBonusesBatch({
        sbCtx,
        periodYm: monthKey,
        label,
        source,
        entries,
        aliasesToSave,
        alsoApplyToBudget: Boolean(alsoApplyToBudget && budgetAllowed),
        sessionUser,
      });
      mutatedClientName = sbCtx.clientName || resolvedClientName;
      await invalidateAllCaches();
      return res.status(200).json(isSysAdmin ? result : stripBonusCoordsDeep(result));
    }

    if (action === "update_bonus") {
      const { bonusId = "", amount, label, note } = req.body || {};
      const result = await updateSingleEmployeeBonus({
        sbCtx,
        bonusId,
        amount,
        label,
        note,
        sessionUser,
      });
      mutatedClientName = sbCtx.clientName || resolvedClientName;
      await invalidateAllCaches();
      return res.status(200).json(isSysAdmin ? result : stripBonusCoordsDeep(result));
    }

    if (action === "delete_bonus") {
      const { bonusId = null, batchId = null } = req.body || {};
      const result = await deleteEmployeeBonuses({
        sbCtx,
        bonusId,
        batchId,
        sessionUser,
      });
      mutatedClientName = sbCtx.clientName || resolvedClientName;
      await invalidateAllCaches();
      return res.status(200).json(isSysAdmin ? result : stripBonusCoordsDeep(result));
    }

    return res.status(400).json({ success: false, error: "Invalid action." });
  } catch (err) {
    console.error(`Error in POST /api/portal/salary-bonuses (action=${action}):`, err);
    const status =
      Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : err?.status === 429
          ? 429
          : 500;
    const msg = status < 500 || isSysAdmin
      ? (err?.message || "Failed to process one-off bonuses request.")
      : "Failed to process one-off bonuses request.";
    return res.status(status).json({
      success: false,
      error: isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg),
    });
  } finally {
    if (mutatedClientName) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(null, mutatedClientName).catch(() => {});
    }
  }
}
