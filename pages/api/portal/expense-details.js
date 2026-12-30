import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import { resolveAuthorizedApiTenant, canViewSalariesAndDividends } from "../../../services/userPermissions.js";
import { assertClientPortalLive } from "../../../services/setupService.js";
import { fetchExpenseDetailsForClient } from "../../../services/workspaces.js";
import {
  assertTrustedOrigin,
  sanitizeSpreadsheetTerms,
} from "../../../utils/helpers.js";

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
    "portal-expense-details",
    sessionUser.email || getTrustedClientIp(req),
    90,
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
    expenseUuid = "",
    accountingDirectCostId = "",
    reference,
    description,
    bypassCache = false,
  } = req.body || {};

  const cleanExpId = String(expenseId || "").replace(/^#/, "").trim();
  const cleanRef = String(reference || "").trim();
  const cleanExpUuid = String(expenseUuid || "").trim();
  const cleanAcctDcId = String(accountingDirectCostId || "").trim();
  if ((!cleanExpId && !cleanRef && !cleanExpUuid && !cleanAcctDcId) || cleanExpId.length > 160 || cleanRef.length > 160 || cleanExpUuid.length > 80 || cleanAcctDcId.length > 80) {
    return res.status(400).json({ success: false, error: "Invalid or missing expense identifier." });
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
    const payload = await fetchExpenseDetailsForClient({
      sheets,
      masterSheetId: verifiedMasterId,
      clientSheetId: unwrappedClientId,
      clientName: verifiedClientName,
      expenseId: cleanExpId,
      expenseUuid: cleanExpUuid,
      accountingDirectCostId: cleanAcctDcId,
      reference: cleanRef,
      description: String(description || "").trim(),
      bypassCache: Boolean(bypassCache),
      isAdmin: isSysAdmin,
      canViewSalaries: canViewSalariesAndDividends(sessionUser),
    });
    if (!payload.success) {
      return res.status(payload.status || 400).json({
        success: false,
        error: isSysAdmin ? payload.error : sanitizeSpreadsheetTerms(payload.error || "Failed to load expense details."),
      });
    }
    return res.status(200).json(payload);
  } catch (err) {
    console.error("❌ /api/portal/expense-details error:", err);
    const status = err?.statusCode || 500;
    const rawMsg = err?.message || "Failed to load expense details.";
    return res.status(status).json({
      success: false,
      error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
