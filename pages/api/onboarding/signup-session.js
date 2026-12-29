import {
  resolveLiveSessionUser,
  resolveLiveSignupTicket,
  revokeRequestSignupTicketJti,
  clearSignupTicketCookie,
  checkRateLimit,
  getTrustedClientIp,
} from "../../../services/authService.js";
import { installApi500TelemetryHook } from "../../../services/apiErrorTelemetryService.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";
import { findInProgressSelfServeWorkspaceForUser } from "../../../services/workspaceMembershipService.js";

export default async function handler(req, res) {
  installApi500TelemetryHook(req, res);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");

  if (req.method !== "DELETE" && req.method !== "GET") {
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }

  const rl = await checkRateLimit("onboarding-signup-session", getTrustedClientIp(req), 60, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  if (req.method === "DELETE") {
    if (!assertTrustedOrigin(req, res)) return;
    await revokeRequestSignupTicketJti(req).catch(() => {});
    clearSignupTicketCookie(res);
    return res.status(200).json({ success: true });
  }

  const ticket = await resolveLiveSignupTicket(req, res);
  const sessionUser = await resolveLiveSessionUser(req, res).catch(() => null);

  if (ticket && (!sessionUser || ticket.isSandboxTester)) {
    return res.status(200).json({
      success: true,
      mode: "ticket",
      email: ticket.email,
      name: ticket.name,
      provider: ticket.provider,
      isAdmin: false,
      isSandboxTester: Boolean(ticket.isSandboxTester),
      pendingWorkspace: null,
    });
  }

  if (sessionUser) {
    const pendingWs = await findInProgressSelfServeWorkspaceForUser(sessionUser.email, sessionUser).catch(() => null);
    return res.status(200).json({
      success: true,
      mode: "session",
      email: sessionUser.email,
      name: sessionUser.name,
      provider: sessionUser.authProvider || "OAuth",
      role: sessionUser.role,
      isAdmin: Boolean(sessionUser.isAdmin && !sessionUser.isReadOnly),
      isSandboxTester: String(sessionUser.email || "").endsWith("@sandbox.pulsedashboard.local"),
      pendingWorkspace: pendingWs ? { clientId: pendingWs.id, clientName: pendingWs.client_name } : null,
    });
  }

  return res.status(200).json({
    success: true,
    mode: "anonymous",
    email: "",
    name: "",
    isAdmin: false,
    isSandboxTester: false,
    pendingWorkspace: null,
  });
}
