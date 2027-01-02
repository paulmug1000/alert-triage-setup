import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant, isReadOnlySession } from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { invalidatePmaClientCache } from "../../../services/cacheService.js";
import { logPulseActivity } from "../../../services/pulseLogger.js";
import { markPipelineAlreadyConfirmedDirect } from "../../../services/relationalWorkspaceService.js";
import { handleMarkPipelineAlreadyConfirmed } from "../../../services/workspaces.js";
import { canUserOverrideCrm } from "../../../utils/crmSyncPermissions.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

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
      error: "Pulse is read-only when logged in with a one-time password.",
    });
  }

  const rl = await checkRateLimit("portal-mark-already-confirmed", sessionUser.email || getTrustedClientIp(req), 40, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const {
    clientId: reqClientId = "",
    clientSheetId: rawClientSheetId = "",
    clientName = "",
    rowNum = null,
    jobUuid = null,
    jobName = "",
    endClientName = "",
    updates = [],
  } = req.body || {};

  const isPortalAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const canOverrideCrm = canUserOverrideCrm(sessionUser);
  const allowCrmOverride = Boolean((canOverrideCrm || isPortalAdmin) && req.body?.crmOverride === true);
  const crmOverrideNote = String(req.body?.crmOverrideNote || "").slice(0, 300);
  const parsedPRow = rowNum ? parseInt(rowNum, 10) : NaN;

  if ((!String(reqClientId || "").trim() && !String(rawClientSheetId || "").trim() && !String(clientName || "").trim()) || (!jobUuid && (isNaN(parsedPRow) || parsedPRow < 2))) {
    return res.status(400).json({
      success: false,
      error: "Missing required job identifier.",
    });
  }

  let sheets = null;
  const ensureSheets = async () => {
    if (!sheets) sheets = await getSheetsClient();
    return sheets;
  };

  try {
    let auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId: rawClientSheetId,
      clientName,
      sheets: null,
    });
    if (!auth.authorized && auth.status === 403) {
      auth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId: reqClientId,
        clientSheetId: rawClientSheetId,
        clientName,
        sheets: await ensureSheets(),
      });
    }
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: isPortalAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
      });
    }

    const clientSheetId = auth.clientSheetId;
    const verifiedClientName = auth.clientName || String(clientName || "").trim();
    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

    const userEmail = sessionUser.email || "";
    const userRole = sessionUser.role || (isPortalAdmin ? "Admin" : "");

    /** @type {any} */
    const directRes = await markPipelineAlreadyConfirmedDirect({
      clientSheetId,
      clientName: verifiedClientName,
      rowNum: Number.isInteger(parsedPRow) && parsedPRow >= 2 ? parsedPRow : null,
      originalRowNum: Number.isInteger(parsedPRow) && parsedPRow >= 2 ? parsedPRow : null,
      jobUuid: jobUuid || null,
      endClientName: endClientName || "",
      jobName: jobName || "",
      updates,
      isSysAdmin: isPortalAdmin,
      canOverrideCrm,
      crmOverride: allowCrmOverride,
      crmOverrideNote,
      userEmail,
      userRole,
    });
    if (directRes?.handled) {
      if (directRes.success === false) {
        const rawErr = directRes.error || "Failed to mark job as already confirmed.";
        return res.status(directRes.statusCode || 400).json({
          success: false,
          error: isPortalAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
        });
      }
      await invalidatePmaClientCache(
        clientSheetId,
        directRes.masterSheetId || null,
        ["jobs", "retainers", "invoices", "cash"]
      ).catch(() => {});
      logPulseActivity(sheets, {
        clientName: directRes.clientName || verifiedClientName || "Client",
        category: "JOB",
        action: "JOB_MARKED_ALREADY_CONFIRMED",
        summary: `Marked job as already confirmed: "${endClientName ? `${endClientName} - ` : ""}${jobName || "Job"}"${directRes.crmOverrideUsed ? " (CRM override)" : ""}`,
        details: {
          jobName,
          endClientName,
          ...(isPortalAdmin ? { rowNum: directRes.rowNum } : {}),
          ...(directRes.crmOverrideUsed ? { crmOverride: true, ...(isPortalAdmin ? { adminCrmOverride: true } : {}) } : {}),
        },
        user: sessionUser.name || sessionUser.email,
      }).catch((logErr) => console.warn("Failed to log mark-pipeline-already-confirmed activity:", logErr?.message));
      return res.status(200).json({
        success: true,
        ...(isPortalAdmin ? { rowNum: directRes.rowNum } : {}),
        ...(directRes.jobUuid ? { jobUuid: directRes.jobUuid } : {}),
      });
    }

    req._liveSessionUser = sessionUser;
    req.body = {
      ...(req.body || {}),
      clientId: auth.clientId || reqClientId,
      clientName: verifiedClientName,
      clientSheetId,
      masterSheetId: auth.masterSheetId || "",
    };

    if (!isPortalAdmin) {
      const origJson = res.json.bind(res);
      res.json = (payload) => {
        if (payload && typeof payload === "object") {
          const { rowNum: _dropRow, ...rest } = payload;
          if (typeof rest.error === "string") rest.error = sanitizeSpreadsheetTerms(rest.error);
          if (typeof rest.message === "string") rest.message = sanitizeSpreadsheetTerms(rest.message);
          return origJson(rest);
        }
        return origJson(payload);
      };
    }

    return await handleMarkPipelineAlreadyConfirmed(req, res, await ensureSheets());
  } catch (err) {
    console.error("portal/mark-pipeline-already-confirmed error:", err);
    return res.status(err?.statusCode || 500).json({
      success: false,
      error: isPortalAdmin
        ? (err?.message || "Failed to mark job as already confirmed.")
        : sanitizeSpreadsheetTerms(err?.message || "Failed to mark job as already confirmed."),
    });
  }
}
