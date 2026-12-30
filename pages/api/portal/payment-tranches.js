import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { getSheetsClient } from "../../../services/sheetsClient.js";
import {
  resolveAuthorizedApiTenant,
  isReadOnlySession,
  installSheetIdBoundary,
  canViewSalariesAndDividends,
} from "../../../services/userPermissions.js";
import { loadRestrictedDirectCostNames, isRestrictedDirectCostRecord } from "../../../services/utils/restrictedDirectCostsRedactor.js";
import { assertClientPortalLive, assertPortalCashOrTaxesAllowed } from "../../../services/setupService.js";
import { getSupabaseAdmin, isSupabaseConfigured, isSupabaseControlPlaneActive } from "../../../services/supabaseClient.js";
import {
  getEntityPaymentTranches,
  saveEntityPaymentTranches,
} from "../../../services/paymentTranchesService.js";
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

  const rl = await checkRateLimit("portal-payment-tranches", sessionUser.email || getTrustedClientIp(req), 90, 60);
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
    domain = "",
    jobInvoiceId = null,
    jobExpenseId = null,
    contractorEntryId = null,
    invoiceRef = "",
    externalAppId = "",
    tranches = [],
    mode = "save",
  } = src;

  if (!String(clientId || "").trim() && !String(clientSheetId || "").trim() && !String(clientName || "").trim()) {
    return res.status(400).json({ success: false, error: "Missing required workspace identifier." });
  }
  if (!String(domain || "").trim()) {
    return res.status(400).json({ success: false, error: "Missing payment schedule domain." });
  }
  if (!jobInvoiceId && !jobExpenseId && !contractorEntryId && !String(invoiceRef || "").trim() && !String(externalAppId || "").trim()) {
    return res.status(400).json({ success: false, error: "Missing parent invoice or bill identifier." });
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
        error: "Payment schedules require a connected workspace database.",
      });
    }

    if (!canViewSalariesAndDividends(sessionUser) && (String(domain).trim() === "ap_job_expense" || String(domain).trim() === "ap_contractor_entry")) {
      const sb = getSupabaseAdmin();
      const restrictedNames = await loadRestrictedDirectCostNames(sb, auth.clientId);
      const targetRows = [];
      if (contractorEntryId) {
        const { data: ceRow } = await sb
          .from("pulse_contractor_entries")
          .select("description, raw_block, outgoing_item_id")
          .eq("client_id", auth.clientId)
          .eq("id", String(contractorEntryId).trim())
          .maybeSingle();
        if (ceRow) {
          targetRows.push(ceRow);
          if (ceRow.outgoing_item_id) {
            const { data: outgRow } = await sb
              .from("pulse_outgoing_items")
              .select("name, category_name, section")
              .eq("client_id", auth.clientId)
              .eq("id", ceRow.outgoing_item_id)
              .maybeSingle();
            if (outgRow) targetRows.push(outgRow);
          }
        }
      } else if (jobExpenseId) {
        const { data: expRow } = await sb
          .from("pulse_job_expenses")
          .select("description")
          .eq("client_id", auth.clientId)
          .eq("id", String(jobExpenseId).trim())
          .maybeSingle();
        if (expRow) targetRows.push(expRow);
      }
      if (targetRows.some((r) => isRestrictedDirectCostRecord(r, restrictedNames))) {
        return res.status(403).json({ success: false, error: "Access denied: restricted payment schedule." });
      }
    }

    if (req.method === "GET") {
      const result = await getEntityPaymentTranches({
        clientId: auth.clientId,
        clientSheetId: auth.clientSheetId,
        clientName: verifiedName,
        domain: String(domain).trim(),
        jobInvoiceId: jobInvoiceId ? String(jobInvoiceId).trim() : null,
        jobExpenseId: jobExpenseId ? String(jobExpenseId).trim() : null,
        contractorEntryId: contractorEntryId ? String(contractorEntryId).trim() : null,
        invoiceRef: String(invoiceRef || "").trim(),
        externalAppId: String(externalAppId || "").trim(),
      });
      return res.status(200).json(result);
    }

    const result = await saveEntityPaymentTranches({
      sessionUser,
      clientId: auth.clientId,
      clientSheetId: auth.clientSheetId,
      clientName: verifiedName,
      domain: String(domain).trim(),
      jobInvoiceId: jobInvoiceId ? String(jobInvoiceId).trim() : null,
      jobExpenseId: jobExpenseId ? String(jobExpenseId).trim() : null,
      contractorEntryId: contractorEntryId ? String(contractorEntryId).trim() : null,
      tranches: Array.isArray(tranches) ? tranches : [],
      mode: String(mode || "save").trim(),
    });
    return res.status(200).json(result);
  } catch (err) {
    console.error("Error in /api/portal/payment-tranches:", err);
    const rawMsg = err?.message || "Failed to process payment schedule.";
    return res.status(400).json({
      success: false,
      error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
