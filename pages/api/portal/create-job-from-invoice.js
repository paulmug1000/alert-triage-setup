import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  verifyUserAuthorizedForSheet,
  isReadOnlySession,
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

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit("portal-create-job-from-invoice", sessionUser.email || getTrustedClientIp(req), 40, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const isPortalAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const { clientSheetId, masterSheetId, clientName, invoice } = req.body || {};
  if (!clientSheetId || !invoice) {
    return res.status(400).json({
      success: false,
      error: isPortalAdmin ? "Missing required clientSheetId or invoice payload." : "Missing required job creation details.",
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

  try {
    const sheets = await getSheetsClient();
    const auth = await verifyUserAuthorizedForSheet(sessionUser, clientSheetId, clientName, sheets);
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: isPortalAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
      });
    }

    const verifiedClientName = auth.clientName || clientName || "";
    if (masterSheetId) {
      const masterAuth = await verifyUserAuthorizedForSheet(sessionUser, masterSheetId, verifiedClientName, sheets);
      if (!masterAuth.authorized) {
        return res.status(masterAuth.status || 403).json({
          success: false,
          error: isPortalAdmin ? masterAuth.error : sanitizeSpreadsheetTerms(masterAuth.error || "Access denied."),
        });
      }
    }

    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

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
    await flushImmediateAndScheduleBackgroundClientRecomputes().catch(() => { });
  }
}
