import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import {
  resolveLiveSessionUser,
  checkRateLimit,
  getTrustedClientIp,
} from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { resolveAuthorizedApiTenant, isReadOnlySession } from "../../../services/userPermissions.js";
import { canUserSelfManageAccountingOnWorkspace } from "../../../services/workspaceMembershipService.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import {
  loadIgnoredAccountingItemsForClient,
  ignoreAccountingItemsForClient,
  unignoreAccountingItemsForClient,
} from "../../../services/ignoredAccountingItemsService.js";
import {
  assertTrustedOrigin,
  sanitizeSpreadsheetTerms,
} from "../../../utils/helpers.js";
import { normalizeIgnoredItemType } from "../../../utils/ignoredAccountingItemsHelpers.js";

const MAX_BATCH_ITEMS = 100;

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }

  installSheetIdBoundary(req, res, sessionUser);
  const isAdmin = Boolean(sessionUser.isAdmin || sessionUser.role === "Admin");

  if (req.method === "POST" && isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Read-only session cannot modify ignored items.",
    });
  }

  const rl = await checkRateLimit(
    "portal-ignored-items",
    sessionUser.email || getTrustedClientIp(req),
    60,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please wait a moment and try again.",
    });
  }

  const reqClientId = String(req.query.clientId || req.body?.clientId || "").trim();
  const rawClientSheetId = String(req.query.clientSheetId || req.body?.clientSheetId || "").trim();
  const clientName = String(req.query.clientName || req.body?.clientName || "").trim();

  if (!reqClientId && !rawClientSheetId) {
    return res.status(400).json({ success: false, error: "clientId is required" });
  }

  let sheets = null;
  let auth = await resolveAuthorizedApiTenant(sessionUser, {
    clientId: reqClientId,
    clientSheetId: rawClientSheetId,
    clientName,
    sheets: null,
  });
  if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
    sheets = await getSheetsClient();
    auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId: rawClientSheetId,
      clientName,
      sheets,
    });
  }
  if (!auth.authorized) {
    return res.status(auth.status || 403).json({
      success: false,
      error: isAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
    });
  }

  const verifiedClientName = auth.clientName || clientName;
  const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
  if (!liveGate.allowed) return;

  const allowedIgnored = await canUserSelfManageAccountingOnWorkspace(sessionUser, {
    clientId: auth.clientId || reqClientId,
    clientName: verifiedClientName,
  });
  if (!allowedIgnored) {
    return res.status(403).json({
      success: false,
      error: "Only administrators, client managers, or self-serve workspace members can manage ignored items.",
    });
  }

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: auth.clientSheetId,
    clientName: verifiedClientName,
  }).catch(() => null);

  if (!sbCtx?.clientId) {
    return res.status(400).json({
      success: false,
      error: "Unable to resolve client record for ignored items.",
    });
  }

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");

  try {
    if (req.method === "GET") {
      const rawType = String(req.query.itemType || "").trim();
      const itemType = rawType ? normalizeIgnoredItemType(rawType) : null;
      if (rawType && !itemType) {
        return res.status(400).json({ success: false, error: "Invalid itemType." });
      }
      const items = await loadIgnoredAccountingItemsForClient(sbCtx.clientId, { itemType });
      return res.status(200).json({
        success: true,
        ...(auth.clientId ? { clientId: auth.clientId } : {}),
        items,
      });
    }

    const action = String(req.body?.action || "").trim().toLowerCase();

    if (action === "ignore") {
      const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
      if (rawItems.length === 0) {
        return res.status(400).json({ success: false, error: "At least one item is required." });
      }
      if (rawItems.length > MAX_BATCH_ITEMS) {
        return res.status(400).json({
          success: false,
          error: `Maximum ${MAX_BATCH_ITEMS} items can be ignored at once.`,
        });
      }
      const ignoreReason = String(req.body?.ignoreReason || "").trim().slice(0, 500);
      const result = await ignoreAccountingItemsForClient({
        clientId: sbCtx.clientId,
        clientName: verifiedClientName,
        clientSheetId: auth.clientSheetId,
        masterSheetId: sbCtx.masterSheetId || "",
        items: rawItems,
        ignoreReason,
        sessionUser,
        sheets,
      });
      return res.status(200).json({
        success: true,
        ignoredCount: result.ignoredCount,
        items: result.items,
      });
    }

    if (action === "unignore" || action === "restore") {
      const rawType = String(req.body?.itemType || "").trim();
      const itemType = rawType ? normalizeIgnoredItemType(rawType) : "";
      const itemKeys = Array.isArray(req.body?.itemKeys) ? req.body.itemKeys : [];
      const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
      if (itemKeys.length > MAX_BATCH_ITEMS || ids.length > MAX_BATCH_ITEMS) {
        return res.status(400).json({
          success: false,
          error: `Maximum ${MAX_BATCH_ITEMS} items can be restored at once.`,
        });
      }
      if (itemKeys.length === 0 && ids.length === 0) {
        return res.status(400).json({
          success: false,
          error: "At least one itemKey or id is required to restore.",
        });
      }
      const result = await unignoreAccountingItemsForClient({
        clientId: sbCtx.clientId,
        clientName: verifiedClientName,
        clientSheetId: auth.clientSheetId,
        masterSheetId: sbCtx.masterSheetId || "",
        itemType,
        itemKeys,
        ids,
        sessionUser,
        sheets,
      });
      return res.status(200).json({
        success: true,
        restoredCount: result.restoredCount,
        restoredItems: result.restoredItems,
      });
    }

    return res.status(400).json({ success: false, error: "Invalid action." });
  } catch (err) {
    console.error("Error in /api/portal/ignored-items:", err);
    return res.status(500).json({
      success: false,
      error: isAdmin
        ? (err?.message || "Failed to update ignored items.")
        : sanitizeSpreadsheetTerms(err?.message || "Failed to update ignored items."),
    });
  }
}
