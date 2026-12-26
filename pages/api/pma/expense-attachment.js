import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient, extractSheetIdFromUrl } from "../../../services/sheetsClient.js";
import { assertSetupClientSheetBinding, canAccessPma, unwrapSheetId } from "../../../services/userPermissions.js";
import { fetchExpenseAttachmentBinaryForClient } from "../../../services/workspaces.js";
import { buildSafeAttachmentHeaders_ } from "../../../services/expenseDetailsService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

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
  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Forbidden: Access restricted to PMA." });
  }

  const rl = await checkRateLimit(
    "pma-expense-attachment",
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
    masterSheetId: rawMasterSheetId,
    clientSheetId: rawClientSheetId,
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

  const masterIdClean = rawMasterSheetId
    ? unwrapSheetId(extractSheetIdFromUrl(rawMasterSheetId) || String(rawMasterSheetId).trim())
    : "";
  const clientIdClean = rawClientSheetId
    ? unwrapSheetId(extractSheetIdFromUrl(rawClientSheetId) || String(rawClientSheetId).trim())
    : "";
  if (masterIdClean === "__INVALID_WS_TOKEN__" || clientIdClean === "__INVALID_WS_TOKEN__") {
    return res.status(403).json({ success: false, error: "Forbidden: Invalid workspace reference." });
  }
  if (!String(reqClientId || "").trim() && !masterIdClean && !clientIdClean && !String(clientName || "").trim()) {
    return res.status(400).json({ success: false, error: "Missing client or workspace identifier." });
  }

  const isSysAdmin = Boolean(
    !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin")
  );

  try {
    const sheets = await getSheetsClient();
    const auth = await assertSetupClientSheetBinding(sessionUser, {
      clientId: reqClientId,
      clientName: clientName || "",
      masterSheetId: masterIdClean,
      clientSheetId: clientIdClean,
      sheets,
    });
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: isSysAdmin ? (auth.error || "Forbidden") : sanitizeSpreadsheetTerms(auth.error || "Access denied to this client."),
      });
    }

    const result = await fetchExpenseAttachmentBinaryForClient({
      sheets,
      masterSheetId: masterIdClean || auth.masterSheetId || "",
      clientSheetId: clientIdClean || auth.clientSheetId || "",
      clientName: auth.clientName || clientName || "",
      expenseId: cleanExpId,
      attachmentId: cleanAttId,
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
    console.error("❌ /api/pma/expense-attachment error:", err);
    const rawMsg = err?.message || "Failed to download attachment.";
    return res.status(500).json({
      success: false,
      error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}

