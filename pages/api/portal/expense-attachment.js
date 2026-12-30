import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant, canViewSalariesAndDividends } from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { fetchExpenseAttachmentBinaryForClient } from "../../../services/workspaces.js";
import { buildSafeAttachmentHeaders_ } from "../../../services/expenseDetailsService.js";
import {
  assertTrustedOrigin,
  sanitizeSpreadsheetTerms,
} from "../../../utils/helpers.js";

export const config = {
  api: {
    responseLimit: "16mb",
  },
};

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
  const rl = await checkRateLimit(
    "portal-expense-attachment",
    sessionUser.email || getTrustedClientIp(req),
    30,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please wait a moment and try again.",
    });
  }

  const {
    clientId: reqClientId = "",
    clientSheetId: rawClientSheetId = "",
    masterSheetId: rawMasterSheetId = "",
    clientName,
    expenseId,
    attachmentId,
    disposition = "inline",
  } = req.body || {};

  const cleanExpId = String(expenseId || "").replace(/^#/, "").trim();
  const cleanAttId = String(attachmentId || "").trim();
  if (!cleanExpId || cleanExpId.length > 160 || !cleanAttId || cleanAttId.length > 120) {
    return res.status(400).json({ success: false, error: "Invalid expense or attachment identifier." });
  }

  if (!String(reqClientId || "").trim() && !String(rawClientSheetId || "").trim()) {
    return res.status(400).json({ success: false, error: "Valid clientId is required." });
  }

  const sheets = await getSheetsClient();
  const auth = await resolveAuthorizedApiTenant(sessionUser, {
    clientId: reqClientId,
    clientSheetId: rawClientSheetId,
    masterSheetId: rawMasterSheetId,
    clientName,
    sheets,
  });
  if (!auth.authorized) {
    return res.status(auth.status || 403).json({
      success: false,
      error: sessionUser.isAdmin ? auth.error : sanitizeSpreadsheetTerms(auth.error || "Access denied to this client."),
    });
  }

  const unwrappedClientId = auth.clientSheetId;
  const verifiedMasterId = auth.masterSheetId || "";
  const verifiedClientName = auth.clientName && auth.clientName !== "Admin"
    ? auth.clientName
    : String(clientName || "").trim();

  const liveGate = await assertClientPortalLive(sessionUser, verifiedClientName, res);
  if (!liveGate.allowed) return;

  const isSysAdmin = Boolean(
    !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin")
  );

  try {
    const result = await fetchExpenseAttachmentBinaryForClient({
      sheets,
      masterSheetId: verifiedMasterId,
      clientSheetId: unwrappedClientId,
      clientName: verifiedClientName,
      expenseId: cleanExpId,
      attachmentId: cleanAttId,
      canViewSalaries: canViewSalariesAndDividends(sessionUser),
    });
    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        error: isSysAdmin ? result.error : sanitizeSpreadsheetTerms(result.error || "Failed to download attachment."),
      });
    }

    const safeHeaders = buildSafeAttachmentHeaders_(result.fileName, disposition, result.allowInline);
    res.setHeader("Content-Type", result.mimeType);
    res.setHeader("Content-Disposition", safeHeaders.contentDisposition);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("X-Pulse-Attachment-Filename", safeHeaders.headerFilename);
    return res.status(200).send(result.buffer);
  } catch (err) {
    console.error("❌ /api/portal/expense-attachment error:", err);
    const rawMsg = err?.message || "Failed to download attachment.";
    return res.status(500).json({
      success: false,
      error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
