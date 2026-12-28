import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  verifyUserAuthorizedForSheet,
  resolveAuthorizedApiTenant,
  isReadOnlySession,
  canAccessPma,
  getCanonicalAcSheetId,
  installSheetIdBoundary,
} from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes } from "../../../services/masterEngineService.js";
import { handleCreateJobFromInvoice } from "../../../services/workspacesJobsService.js";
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
  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Pulse is read-only when logged in with a one-time password.",
    });
  }
  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Only Admins and Client Managers can create jobs from accounting items.",
    });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("portal-create-job-from-invoice", sessionUser.email || getTrustedClientIp(req), 40, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const isPortalAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const { clientId: reqClientId = "", clientSheetId = "", masterSheetId = "", clientName, invoice } = req.body || {};
  if ((!String(reqClientId || "").trim() && !String(clientSheetId || "").trim()) || !invoice) {
    return res.status(400).json({
      success: false,
      error: isPortalAdmin ? "Missing required clientId/clientSheetId or invoice payload." : "Missing required job creation details.",
    });
  }

  // Ensure non-admin responses never leak spreadsheet terminology
  if (!isPortalAdmin) {
    const originalJson = res.json.bind(res);
    res.json = (payload) => {
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        const sanitized = { ...payload };
        if (typeof sanitized.error === "string") sanitized.error = sanitizeSpreadsheetTerms(sanitized.error);
        if (typeof sanitized.message === "string") sanitized.message = sanitizeSpreadsheetTerms(sanitized.message);
        return originalJson(sanitized);
      }
      return originalJson(payload);
    };
  }

  let flushClientName = "";
  try {
    const sheets = await getSheetsClient();
    const tenantAuth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId: reqClientId,
      clientSheetId,
      masterSheetId,
      clientName,
      sheets,
    });
    if (!tenantAuth.authorized) {
      return res.status(tenantAuth.status || 403).json({
        success: false,
        error: isPortalAdmin ? tenantAuth.error : sanitizeSpreadsheetTerms(tenantAuth.error || "Access denied."),
      });
    }

    const resolvedClientSheetId = tenantAuth.clientSheetId;
    const verifiedClientName = tenantAuth.clientName || clientName || "";
    flushClientName = verifiedClientName || "";
    if (String(clientSheetId || "").trim()) {
      const auth = await verifyUserAuthorizedForSheet(sessionUser, clientSheetId, verifiedClientName, sheets);
      if (!auth.authorized) {
        return res.status(auth.status || 403).json({
          success: false,
          error: isPortalAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
        });
      }
    }

    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

    req.body.clientSheetId = resolvedClientSheetId;
    if (tenantAuth.masterSheetId) req.body.masterSheetId = tenantAuth.masterSheetId;
    req.body.clientName = verifiedClientName;
    req.body.automationCommanderSheetId = getCanonicalAcSheetId();

    return await handleCreateJobFromInvoice(req, res, sheets);
  } catch (err) {
    console.error("Error in POST /api/portal/create-job-from-invoice:", err);
    return res.status(500).json({
      success: false,
      error: isPortalAdmin ? (err.message || "Failed to create job from invoice") : sanitizeSpreadsheetTerms(err.message || "Failed to create job from invoice"),
    });
  } finally {
    if (flushClientName) {
      await flushImmediateAndScheduleBackgroundClientRecomputes(null, flushClientName).catch(() => { });
    }
  }
}
