import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  isReadOnlySession,
} from "../../../services/userPermissions.js";
import { canUserSelfManageAccountingOnWorkspace } from "../../../services/workspaceMembershipService.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  getAccountingCatalog,
  refreshAccountingCatalogSource,
} from "../../../services/accountingCatalogService.js";
import {
  assertTrustedOrigin,
  sanitizeSpreadsheetTerms,
} from "../../../utils/helpers.js";

export const config = {
  maxDuration: 120,
};

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed. Use POST." });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
  }
  installSheetIdBoundary(req, res, sessionUser);
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Read-only sessions cannot access accounting assignment feeds.",
    });
  }

  const {
    action = "get",
    clientId: reqClientId = "",
    clientSheetId: rawClientSheetId = "",
    clientName,
    itemType = "invoice",
    lookbackMonths = 3,
    targetJob = null,
    force = false,
  } = req.body || {};

  const rlAction = action === "refresh" ? "refresh" : "get";
  const rlMax = rlAction === "refresh" ? 20 : 60;
  const rl = await checkRateLimit(
    `portal-acct-catalog-${rlAction}`,
    sessionUser.email || getTrustedClientIp(req),
    rlMax,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please wait a moment and try again.",
    });
  }

  if (!String(reqClientId || "").trim() && !String(rawClientSheetId || "").trim()) {
    return res.status(400).json({ success: false, error: "Valid clientId is required" });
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
      error: sessionUser?.isAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
    });
  }

  const unwrapped = auth.clientSheetId;
  const verifiedClientName = auth.clientName;
  const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
  if (!liveGate.allowed) return;

  const allowedAccounting = await canUserSelfManageAccountingOnWorkspace(sessionUser, {
    clientId: auth.clientId || reqClientId,
    clientName: verifiedClientName,
  });
  if (!allowedAccounting) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Only admins, client managers, or self-serve workspace members can access accounting assignment feeds.",
    });
  }

  if (action !== "get" && action !== "refresh") {
    return res.status(400).json({ success: false, error: "Invalid action. Must be 'get' or 'refresh'." });
  }
  if (itemType !== "invoice" && itemType !== "directCost") {
    return res.status(400).json({ success: false, error: "Invalid itemType. Must be 'invoice' or 'directCost'." });
  }

  const isSysAdmin = Boolean(
    !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin")
  );

  try {
    if (action === "refresh") {
      const result = await refreshAccountingCatalogSource({
        sheets,
        clientSheetId: unwrapped,
        clientName: verifiedClientName,
        itemType,
        force: Boolean(force),
        userEmail: sessionUser.email || "Portal User",
      });
      return res.status(200).json(result);
    }

    const catalog = await getAccountingCatalog({
      sheets,
      clientSheetId: unwrapped,
      clientName: verifiedClientName,
      itemType,
      lookbackMonths,
      targetJob,
    });
    if (!isSysAdmin && catalog && typeof catalog === "object" && Array.isArray(catalog.assignedToOtherJobs)) {
      return res.status(200).json({
        ...catalog,
        assignedToOtherJobs: catalog.assignedToOtherJobs.map((entry) => {
          if (!entry?.assignedJob || typeof entry.assignedJob !== "object") return entry;
          const { rowNum: _hiddenRowNum, ...safeAssignedJob } = entry.assignedJob;
          return { ...entry, assignedJob: safeAssignedJob };
        }),
      });
    }
    return res.status(200).json(catalog);
  } catch (err) {
    console.error(`❌ /api/portal/accounting-catalog (${action}) error:`, err);
    const status = err?.statusCode || 500;
    const rawMsg = err?.message || "Failed to load accounting catalog.";
    return res.status(status).json({
      success: false,
      error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
