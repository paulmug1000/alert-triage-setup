import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  isReadOnlySession,
  installSheetIdBoundary,
} from "../../../services/userPermissions.js";
import { assertClientPortalLive, assertPortalCashOrTaxesAllowed } from "../../../services/setupService.js";
import { isSupabaseConfigured, isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import { updateInvoicePaymentTiming } from "../../../services/invoicePaymentDateService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed. Use POST." });
  }
  if (!assertTrustedOrigin(req, res)) return;

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  if (isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Pulse is read-only when logged in with a one-time password.",
    });
  }

  const rl = await checkRateLimit("portal-invoice-pay-date", sessionUser.email || getTrustedClientIp(req), 90, 60);
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please wait a moment and try again.",
    });
  }

  const isSysAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const {
    clientId = "",
    clientSheetId = "",
    clientName = "",
    accountingInvoiceId = null,
    invoiceUuid = null,
    invoiceNo = "",
    mode = "override",
    overridePaymentDate = "",
    overrideNote = "",
  } = req.body || {};

  if (!String(clientId || "").trim() && !String(clientSheetId || "").trim() && !String(clientName || "").trim()) {
    return res.status(400).json({ success: false, error: "Missing required workspace identifier." });
  }
  if (!accountingInvoiceId && !invoiceUuid && !String(invoiceNo || "").trim()) {
    return res.status(400).json({ success: false, error: "Missing invoice identifier." });
  }

  try {
    let sheets = null;
    let auth = await resolveAuthorizedApiTenant(sessionUser, {
      clientId,
      clientSheetId,
      clientName,
      sheets: null,
    });
    if (!auth.authorized && auth.status === 403 && !(await isSupabaseControlPlaneActive().catch(() => false))) {
      sheets = await getSheetsClient();
      auth = await resolveAuthorizedApiTenant(sessionUser, {
        clientId,
        clientSheetId,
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
    const featureGate = await assertPortalCashOrTaxesAllowed(sessionUser, {
      clientId: auth.clientId,
      clientName: verifiedName,
      feature: "cash",
    });
    if (!featureGate.allowed) {
      return res.status(featureGate.status || 403).json({ success: false, error: featureGate.error });
    }

    if (!auth.clientId || !isSupabaseConfigured()) {
      return res.status(400).json({
        success: false,
        error: "Expected payment date overrides require a connected workspace database.",
      });
    }

    const result = await updateInvoicePaymentTiming({
      sessionUser,
      clientId: auth.clientId,
      clientSheetId: auth.clientSheetId,
      clientName: verifiedName,
      accountingInvoiceId: accountingInvoiceId ? String(accountingInvoiceId).trim() : null,
      invoiceUuid: invoiceUuid ? String(invoiceUuid).trim() : null,
      invoiceNo: String(invoiceNo || "").trim(),
      mode: String(mode || "override").trim(),
      overridePaymentDate: String(overridePaymentDate || "").trim(),
      overrideNote: String(overrideNote || "").trim(),
    });

    return res.status(200).json(result);
  } catch (err) {
    console.error("Error in POST /api/portal/invoice-payment-date:", err);
    const rawMsg = err?.message || "Failed to update expected payment date.";
    return res.status(400).json({
      success: false,
      error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
