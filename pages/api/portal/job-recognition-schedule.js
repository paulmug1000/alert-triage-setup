import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  isReadOnlySession,
  installSheetIdBoundary,
} from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { isSupabaseConfigured, isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  getJobRecognitionSchedule,
  saveJobRecognitionSchedule,
} from "../../../services/jobRecognitionScheduleService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed. Use GET or POST." });
  }
  if (req.method === "POST" && !assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  if (req.method === "POST" && isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Pulse is read-only when logged in with a one-time password.",
    });
  }

  const rl = await checkRateLimit("portal-job-recognition-schedule", sessionUser.email || getTrustedClientIp(req), 90, 60);
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please wait a moment and try again.",
    });
  }

  const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const src = req.method === "GET" ? req.query || {} : req.body || {};
  const {
    clientId = "",
    clientSheetId = "",
    masterSheetId = "",
    clientName = "",
    jobId = "",
    recognitionMode = "straight_line",
    directCostPhasingMode = "follow_revenue",
    rows = [],
    unlockClosedMonths = false,
    mode = "save",
  } = src;

  if (!String(clientId || "").trim() && !String(clientSheetId || "").trim() && !String(clientName || "").trim()) {
    return res.status(400).json({ success: false, error: "Missing required workspace identifier." });
  }
  if (!String(jobId || "").trim()) {
    return res.status(400).json({ success: false, error: "Missing required job identifier." });
  }

  try {
    let sheets = null;
    let auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId,
      clientSheetId,
      masterSheetId,
      clientName,
      sheets: null,
    });
    if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
      sheets = await getSheetsClient();
      auth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId,
        clientSheetId,
        masterSheetId,
        clientName,
        sheets,
      });
    }
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: isSysAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied."),
      });
    }

    const verifiedName = auth.clientName || clientName || "";
    const liveGate = await assertClientPortalLive(sessionUser, verifiedName, res);
    if (!liveGate.allowed) return;

    if (!auth.clientId || !isSupabaseConfigured()) {
      return res.status(400).json({
        success: false,
        error: "Recognition schedules require a connected workspace database.",
      });
    }

    if (req.method === "GET") {
      const result = await getJobRecognitionSchedule({
        clientId: auth.clientId,
        clientSheetId: auth.clientSheetId,
        clientName: verifiedName,
        jobId: String(jobId).trim(),
      });
      return res.status(200).json(result);
    }

    if (Array.isArray(rows) && rows.length > 240) {
      return res.status(400).json({ success: false, error: "Schedule exceeds maximum of 240 months." });
    }

    const result = await saveJobRecognitionSchedule({
      sessionUser,
      clientId: auth.clientId,
      clientSheetId: auth.clientSheetId,
      clientName: verifiedName,
      jobId: String(jobId).trim(),
      recognitionMode: String(recognitionMode || "straight_line").trim(),
      directCostPhasingMode: String(directCostPhasingMode || "follow_revenue").trim(),
      rows: Array.isArray(rows) ? rows : [],
      unlockClosedMonths: Boolean(unlockClosedMonths),
      mode: String(mode || "save").trim(),
    });
    return res.status(200).json(result);
  } catch (err) {
    console.error("Error in /api/portal/job-recognition-schedule:", err);
    const rawMsg = err?.message || "Failed to process recognition schedule.";
    return res.status(400).json({
      success: false,
      error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
