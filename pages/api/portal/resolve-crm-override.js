import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant, isReadOnlySession } from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { handleResolveCrmOverride } from "../../../services/systemConfig.js";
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

  const rl = await checkRateLimit("portal-resolve-crm-override", sessionUser.email || getTrustedClientIp(req), 40, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please wait a moment and try again." });
  }

  const {
    clientId: reqClientId = "",
    clientSheetId: rawClientSheetId = "",
    clientName = "",
    projectCode = "",
    mode = "",
  } = req.body || {};

  const isPortalAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  if ((!String(reqClientId || "").trim() && !String(rawClientSheetId || "").trim() && !String(clientName || "").trim()) || !String(projectCode || "").trim()) {
    return res.status(400).json({
      success: false,
      error: "Missing required client identifier or project code.",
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

    const verifiedClientName = auth.clientName || String(clientName || "").trim();
    const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
    if (!liveGate.allowed) return;

    req._liveSessionUser = sessionUser;
    req.body = {
      ...(req.body || {}),
      clientId: auth.clientId || reqClientId,
      clientName: verifiedClientName,
      clientSheetId: auth.clientSheetId || "",
      masterSheetId: auth.masterSheetId || "",
    };

    if (!isPortalAdmin) {
      const origJson = res.json.bind(res);
      res.json = (payload) => {
        if (payload && typeof payload === "object") {
          const next = { ...payload };
          if (typeof next.error === "string") next.error = sanitizeSpreadsheetTerms(next.error);
          if (typeof next.message === "string") next.message = sanitizeSpreadsheetTerms(next.message);
          return origJson(next);
        }
        return origJson(payload);
      };
    }

    const cleanMode = String(mode || "").trim().toLowerCase();
    const activeSheets = cleanMode === "revert" ? await ensureSheets() : sheets;
    return await handleResolveCrmOverride(req, res, activeSheets);
  } catch (err) {
    console.error("portal/resolve-crm-override error:", err);
    return res.status(err?.statusCode || 500).json({
      success: false,
      error: isPortalAdmin
        ? (err?.message || "Failed to update CRM override.")
        : sanitizeSpreadsheetTerms(err?.message || "Failed to update CRM override."),
    });
  }
}
