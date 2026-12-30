import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  isReadOnlySession,
  canAccessPma,
  getCanonicalAcSheetId,
} from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  handleSetMakingUpCosTarget,
  handleSetMakingUpCosZero,
} from "../../../services/workspacesOutgoingsService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed. Use POST." });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required." });
  }
  if (isReadOnlySession(sessionUser) || !canAccessPma(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Only Admins and Client Managers can adjust Making up CoS settings.",
    });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("portal-making-up-cos", sessionUser.email || getTrustedClientIp(req), 40, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const body = req.body || {};
  const action = String(body.action || "").trim();
  const reqClientId = String(body.clientId || "").trim();
  const reqClientSheetId = String(body.clientSheetId || "").trim();
  const reqMasterSheetId = String(body.masterSheetId || "").trim();
  const reqClientName = String(body.clientName || "").trim();
  const isSysAdmin = Boolean(!sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));

  if (action !== "set_target" && action !== "set_zero") {
    return res.status(400).json({ success: false, error: "Invalid action. Must be 'set_target' or 'set_zero'." });
  }
  if (!reqClientId && !reqClientSheetId) {
    return res.status(400).json({ success: false, error: "Missing required clientId." });
  }

  let verifiedClientName = "";
  try {
    let sheets = null;
    let auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId: reqClientSheetId,
      masterSheetId: reqMasterSheetId,
      clientName: reqClientName,
      sheets: null,
    });
    if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
      sheets = await getSheetsClient();
      auth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId: reqClientId,
        clientSheetId: reqClientSheetId,
        masterSheetId: reqMasterSheetId,
        clientName: reqClientName,
        sheets,
      });
    }
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: isSysAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
      });
    }

    verifiedClientName = auth.clientName || reqClientName || "";
    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

    req._liveSessionUser = sessionUser;
    req.resolvedUser = sessionUser;
    req.body = {
      ...body,
      clientSheetId: auth.clientSheetId,
      masterSheetId: auth.masterSheetId || "",
      clientName: verifiedClientName,
      automationCommanderSheetId: getCanonicalAcSheetId(),
    };

    let capturedStatus = 200;
    /** @type {any} */
    let capturedJson = null;
    const syntheticRes = {
      status(code) {
        capturedStatus = code;
        return this;
      },
      json(payload) {
        capturedJson = payload;
        return payload;
      },
    };

    if (action === "set_target") {
      await handleSetMakingUpCosTarget(req, syntheticRes, sheets);
    } else {
      await handleSetMakingUpCosZero(req, syntheticRes, sheets);
    }

    if (!isSysAdmin && capturedJson && typeof capturedJson === "object") {
      const { colLetter: _cl, ...rest } = capturedJson;
      if (typeof rest.error === "string") rest.error = sanitizeSpreadsheetTerms(rest.error);
      capturedJson = rest;
    }

    return res.status(capturedStatus).json(capturedJson || { success: false, error: "Request failed." });
  } catch (err) {
    console.error(`❌ POST /api/portal/making-up-cos (${action}) error:`, err);
    const status = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    return res.status(status).json({
      success: false,
      error: isSysAdmin
        ? err?.message || "Failed to update Making up CoS."
        : sanitizeSpreadsheetTerms(err?.message || "Failed to update Making up CoS."),
    });
  } finally {
    if (verifiedClientName) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(null, verifiedClientName).catch(() => {});
    }
  }
}
