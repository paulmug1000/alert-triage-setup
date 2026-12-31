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
  getRetainerLifecycleTimeline,
  saveRetainerRateTier,
  deleteRetainerRateTier,
  setRetainerPauseRange,
  setRetainerPeriodOverride,
  promotePipelineRetainerToConfirmed,
  consolidateLegacyVariableRetainerInPlace,
} from "../../../services/unifiedRetainerService.js";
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
  if (!String(jobId || "").trim() && !String(retainerSeriesId || "").trim()) {
    return res.status(400).json({ success: false, error: "Missing required retainer identifier." });
  }

  try {
    let sheets = null;
    let [rl, auth] = await Promise.all([
      checkRateLimit("portal-retainer-lifecycle", sessionUser.email || getTrustedClientIp(req), 90, 60),
      resolveAuthorizedApiTenant(sessionUser, {
        clientId,
        clientSheetId,
        masterSheetId,
        clientName,
        sheets: null,
      }),
    ]);
    if (!rl.allowed) {
      return res.status(429).json({
        success: false,
        error: "Too many requests. Please wait a moment and try again.",
      });
    }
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
        error: "Retainer schedules require a connected workspace database.",
      });
    }

    if (req.method === "GET") {
      const result = await getRetainerLifecycleTimeline({
        sessionUser,
        clientId: auth.clientId,
        clientSheetId: auth.clientSheetId,
        clientName: verifiedName,
        jobId: String(jobId || "").trim(),
        retainerSeriesId: String(retainerSeriesId || "").trim(),
        verifiedContext: {
          clientId: auth.clientId,
          clientName: verifiedName,
          clientSheetId: auth.clientSheetId || "",
        },
      });
      return res.status(200).json(result);
    }

    const body = req.body || {};
    const act = String(action || "").trim();

    if (act === "save_tier") {
      const result = await saveRetainerRateTier({
        sessionUser,
        clientId: auth.clientId,
        clientSheetId: auth.clientSheetId,
        clientName: verifiedName,
        jobId: String(jobId || "").trim(),
        retainerSeriesId: String(retainerSeriesId || "").trim(),
        tierId: body.tierId || null,
        effectiveFromYm: body.effectiveFromYm,
        effectiveToYm: body.effectiveToYm || null,
        monthlyRevenue: body.monthlyRevenue,
        monthlyDirectCosts: body.monthlyDirectCosts ?? 0,
        billingIntervalMonths: body.billingIntervalMonths ?? 1,
        billingTiming: body.billingTiming || "upfront",
        invoiceSendDay: body.invoiceSendDay ?? 28,
        tierStatus: body.tierStatus || "active",
        productLine: body.productLine || "",
        changeReason: body.changeReason || "",
        unlockClosedMonths: Boolean(body.unlockClosedMonths),
        bookingOptions: body.bookingOptions || null,
      });
      return res.status(200).json(result);
    }

    if (act === "delete_tier") {
      const result = await deleteRetainerRateTier({
        sessionUser,
        clientId: auth.clientId,
        clientSheetId: auth.clientSheetId,
        clientName: verifiedName,
        jobId: String(jobId || "").trim(),
        retainerSeriesId: String(retainerSeriesId || "").trim(),
        tierId: body.tierId,
        unlockClosedMonths: Boolean(body.unlockClosedMonths),
        bookingOptions: body.bookingOptions || null,
      });
      return res.status(200).json(result);
    }

    if (act === "set_pause_range") {
      const result = await setRetainerPauseRange({
        sessionUser,
        clientId: auth.clientId,
        clientSheetId: auth.clientSheetId,
        clientName: verifiedName,
        jobId: String(jobId || "").trim(),
        retainerSeriesId: String(retainerSeriesId || "").trim(),
        startYm: body.startYm,
        endYm: body.endYm,
        paused: body.paused !== false,
        reason: body.reason || "",
        unlockClosedMonths: Boolean(body.unlockClosedMonths),
        bookingOptions: body.bookingOptions || null,
      });
      return res.status(200).json(result);
    }

    if (act === "set_period_override") {
      const result = await setRetainerPeriodOverride({
        sessionUser,
        clientId: auth.clientId,
        clientSheetId: auth.clientSheetId,
        clientName: verifiedName,
        jobId: String(jobId || "").trim(),
        retainerSeriesId: String(retainerSeriesId || "").trim(),
        periodYm: body.periodYm,
        monthlyRevenue: body.monthlyRevenue ?? null,
        monthlyDirectCosts: body.monthlyDirectCosts ?? null,
        resetToTier: Boolean(body.resetToTier),
        notes: body.notes || "",
        unlockClosedMonths: Boolean(body.unlockClosedMonths),
        bookingOptions: body.bookingOptions || null,
      });
      return res.status(200).json(result);
    }

    if (act === "promote_pipeline_retainer") {
      const result = await promotePipelineRetainerToConfirmed({
        sessionUser,
        clientId: auth.clientId,
        clientSheetId: auth.clientSheetId,
        clientName: verifiedName,
        jobId: String(jobId || "").trim(),
        crmOverride: Boolean(body.crmOverride),
        crmOverrideNote: body.crmOverrideNote || "",
      });
      return res.status(200).json(result);
    }

    if (act === "consolidate_legacy_variable_retainer") {
      const result = await consolidateLegacyVariableRetainerInPlace({
        sessionUser,
        clientId: auth.clientId,
        clientSheetId: auth.clientSheetId,
        clientName: verifiedName,
        jobId: String(jobId || "").trim(),
        retainerSeriesId: String(retainerSeriesId || "").trim(),
      });
      return res.status(200).json(result);
    }

    return res.status(400).json({ success: false, error: "Unsupported retainer lifecycle action." });
  } catch (err) {
    console.error("Error in /api/portal/retainer-lifecycle:", err);
    const rawMsg = err?.message || "Failed to process retainer lifecycle update.";
    return res.status(400).json({
      success: false,
      error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
