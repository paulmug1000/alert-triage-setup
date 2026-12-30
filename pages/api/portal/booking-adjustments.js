import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  isReadOnlySession,
  installSheetIdBoundary,
  canAccessPma,
} from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { isSupabaseConfigured, isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  isAdminOrClientManager,
  listJobBookingAdjustments,
  setJobExcludeFromBookings,
  updateBookingAdjustment,
} from "../../../services/bookingAdjustmentsService.js";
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

  if (!isAdminOrClientManager(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: Only admins and client managers can manage booking adjustments.",
    });
  }

  const rl = await checkRateLimit("portal-booking-adjustments", sessionUser.email || getTrustedClientIp(req), 90, 60);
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
    retainerSeriesId = "",
    action = "",
  } = src;

  if (!String(clientId || "").trim() && !String(clientSheetId || "").trim() && !String(clientName || "").trim()) {
    return res.status(400).json({ success: false, error: "Missing required workspace identifier." });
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
        error: "Booking adjustments require a connected workspace database.",
      });
    }

    const sbCtx = {
      clientId: auth.clientId,
      clientName: verifiedName,
      clientSheetId: auth.clientSheetId || auth.clientId || "",
      masterSheetId: auth.masterSheetId || "",
    };

    if (req.method === "GET") {
      const result = await listJobBookingAdjustments({
        sbCtx,
        jobId: String(jobId || "").trim(),
        retainerSeriesId: String(retainerSeriesId || "").trim(),
      });
      if (!isSysAdmin && result && Array.isArray(result.adjustments)) {
        const isExternal = !canAccessPma(sessionUser);
        const safeAdjs = result.adjustments.map((adj) => {
          const next = { ...adj };
          if (next.source_origin === "sheet_bridge") next.source_origin = "pulse_sync";
          if (next.sourceOrigin === "sheet_bridge") next.sourceOrigin = "pulse_sync";
          if (isExternal) {
            if (next.source_origin === "pma") next.source_origin = "Pulse";
            if (next.sourceOrigin === "pma") next.sourceOrigin = "Pulse";
          }
          if (typeof next.created_by === "string" && /sheet_bridge/i.test(next.created_by)) {
            next.created_by = "";
          }
          for (const field of ["notes", "excludeReason", "ignore_reason", "reasonLabel", "reason_label"]) {
            if (typeof next[field] === "string") next[field] = sanitizeSpreadsheetTerms(next[field]);
          }
          return next;
        });
        return res.status(200).json({ ...result, adjustments: safeAdjs });
      }
      return res.status(200).json(result);
    }

    const body = req.body || {};
    const act = String(action || "").trim();

    if (act === "set_job_exclude") {
      const result = await setJobExcludeFromBookings({
        sbCtx,
        jobId: String(body.jobId || "").trim(),
        exclude: Boolean(body.exclude),
        reason: String(body.reason || "").trim(),
        sessionUser,
      });
      return res.status(200).json(result);
    }

    if (act === "update_adjustment") {
      const result = await updateBookingAdjustment({
        sbCtx,
        adjustmentId: String(body.adjustmentId || "").trim(),
        effectiveDate: body.effectiveDate,
        leadSource: body.leadSource,
        reasonLabel: body.reasonLabel,
        notes: body.notes,
        isIgnored: body.isIgnored,
        ignoreReason: body.ignoreReason,
        convertToCorrection: false,
        sessionUser,
      });
      return res.status(200).json(result);
    }

    if (act === "toggle_ignore_adjustment") {
      const result = await updateBookingAdjustment({
        sbCtx,
        adjustmentId: String(body.adjustmentId || "").trim(),
        isIgnored: Boolean(body.isIgnored),
        ignoreReason: String(body.ignoreReason || "").trim(),
        convertToCorrection: false,
        sessionUser,
      });
      return res.status(200).json(result);
    }

    if (act === "convert_to_correction") {
      const result = await updateBookingAdjustment({
        sbCtx,
        adjustmentId: String(body.adjustmentId || "").trim(),
        convertToCorrection: true,
        sessionUser,
      });
      return res.status(200).json(result);
    }

    return res.status(400).json({ success: false, error: "Unsupported booking adjustment action." });
  } catch (err) {
    console.error("Error in /api/portal/booking-adjustments:", err);
    const rawMsg = err?.message || "Failed to update booking adjustment.";
    return res.status(400).json({
      success: false,
      error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
