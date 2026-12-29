import {
  resolveLiveSessionUser,
  resolveLiveSignupTicket,
  issueSessionForCreatedSelfServeUser,
  checkRateLimit,
  getTrustedClientIp,
} from "../../../services/authService.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { isReadOnlySession } from "../../../services/userPermissions.js";
import { createSelfServeWorkspace } from "../../../services/selfServeOnboardingService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const clientIp = getTrustedClientIp(req);
  const rl = await checkRateLimit("onboarding-create-ws", clientIp, 10, 600);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many workspace creation attempts. Please wait a few minutes." });
  }

  const ticket = await resolveLiveSignupTicket(req, res);
  const sessionUser = await resolveLiveSessionUser(req, res).catch(() => null);
  if (sessionUser) {
    installSheetIdBoundary(req, res, sessionUser);
  }

  let ownerEmail = "";
  let ownerName = "";
  let provider = "Google";
  let isAdmin = false;
  let isSandboxTester = false;

  if (ticket && (!sessionUser || ticket.isSandboxTester)) {
    ownerEmail = ticket.email;
    ownerName = ticket.name;
    provider = ticket.provider || "Google";
    isSandboxTester = Boolean(ticket.isSandboxTester);
  } else if (sessionUser && !isReadOnlySession(sessionUser)) {
    ownerEmail = sessionUser.email;
    ownerName = sessionUser.name;
    provider = sessionUser.authProvider || "Google";
    isAdmin = Boolean(sessionUser.isAdmin);
    isSandboxTester = ownerEmail.endsWith("@sandbox.pulsedashboard.local");
  } else {
    return res.status(401).json({
      success: false,
      error: "Please sign in with Google or Microsoft before creating a workspace.",
    });
  }

  const userRl = await checkRateLimit("onboarding-create-ws-user", ownerEmail, 10, 600);
  if (!userRl.allowed) {
    return res.status(429).json({ success: false, error: "Too many workspace creation attempts. Please wait a few minutes." });
  }

  const { companyName, isSandboxTest = false } = req.body || {};

  try {
    const created = await createSelfServeWorkspace({
      companyName,
      ownerEmail,
      ownerName,
      isSandboxTest: Boolean(isSandboxTest),
      isAdmin,
      isSandboxTester,
    });

    if (ticket && (!sessionUser || ticket.isSandboxTester)) {
      await issueSessionForCreatedSelfServeUser(res, {
        email: ownerEmail,
        provider,
        clientIp,
        req,
      });
    }

    return res.status(200).json({
      success: true,
      clientId: created.clientId,
      clientName: created.clientName,
      isSandboxTest: created.isSandboxTest,
      redirectTo: `/pulse/onboarding?client=${encodeURIComponent(created.clientName)}`,
    });
  } catch (err) {
    const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
    const safeMsg =
      isAdmin || status < 500
        ? sanitizeSpreadsheetTerms(err?.message || "Could not create workspace.")
        : "Could not create workspace. Please try again.";
    return res.status(status).json({
      success: false,
      error: safeMsg,
    });
  }
}
