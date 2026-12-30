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
import { getExpensePaymentTiming, updateExpensePaymentTiming } from "../../../services/expensePaymentDateService.js";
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

  const rl = await checkRateLimit("portal-expense-pay-date", sessionUser.email || getTrustedClientIp(req), 90, 60);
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
    clientName = "",
    accountingDirectCostId = null,
    expenseUuid = null,
    contractorEntryId = null,
    externalAppId = "",
    mode = "override",
    overridePaymentDate = "",
    overrideNote = "",
    apPaymentRunConfig = null,
  } = src;

  if (!String(clientId || "").trim() && !String(clientSheetId || "").trim() && !String(clientName || "").trim()) {
    return res.status(400).json({ success: false, error: "Missing required workspace identifier." });
  }
  if (
    (req.method === "GET" || mode !== "set_payment_run_config") &&
    !accountingDirectCostId &&
    !expenseUuid &&
    !contractorEntryId &&
    !String(externalAppId || "").trim()
  ) {
    return res.status(400).json({ success: false, error: "Missing direct cost identifier." });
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

    if (!canViewSalariesAndDividends(sessionUser)) {
      const sb = getSupabaseAdmin();
      const restrictedNames = await loadRestrictedDirectCostNames(sb, auth.clientId);
      const checks = [];
      if (accountingDirectCostId) {
        checks.push(sb.from("accounting_direct_costs").select("supplier_name, account_name, description").eq("client_id", auth.clientId).eq("id", String(accountingDirectCostId).trim()).maybeSingle());
      }
      if (contractorEntryId) {
        checks.push(sb.from("pulse_contractor_entries").select("description, raw_block, outgoing_item_id").eq("client_id", auth.clientId).eq("id", String(contractorEntryId).trim()).maybeSingle());
      }
      if (expenseUuid) {
        checks.push(sb.from("pulse_job_expenses").select("description").eq("client_id", auth.clientId).eq("id", String(expenseUuid).trim()).maybeSingle());
      }
      const rows = (await Promise.all(checks)).map((r) => r?.data).filter(Boolean);
      if (contractorEntryId) {
        const ceRow = rows.find((r) => Object.prototype.hasOwnProperty.call(r, "outgoing_item_id"));
        if (ceRow?.outgoing_item_id) {
          const { data: outgRow } = await sb
            .from("pulse_outgoing_items")
            .select("name, category_name, section")
            .eq("client_id", auth.clientId)
            .eq("id", ceRow.outgoing_item_id)
            .maybeSingle();
          if (outgRow) rows.push(outgRow);
        }
      }
      if (rows.some((r) => isRestrictedDirectCostRecord(r, restrictedNames))) {
        return res.status(403).json({ success: false, error: "Access denied: restricted expense." });
      }
    }

    if (req.method === "GET") {
      const lookup = await getExpensePaymentTiming({
        clientId: auth.clientId,
        clientSheetId: auth.clientSheetId,
        clientName: verifiedName,
        accountingDirectCostId: accountingDirectCostId ? String(accountingDirectCostId).trim() : null,
        expenseUuid: expenseUuid ? String(expenseUuid).trim() : null,
        contractorEntryId: contractorEntryId ? String(contractorEntryId).trim() : null,
        externalAppId: String(externalAppId || "").trim(),
      });
      return res.status(200).json(lookup);
    }

    const result = await updateExpensePaymentTiming({
      sessionUser,
      clientId: auth.clientId,
      clientSheetId: auth.clientSheetId,
      clientName: verifiedName,
      accountingDirectCostId: accountingDirectCostId ? String(accountingDirectCostId).trim() : null,
      expenseUuid: expenseUuid ? String(expenseUuid).trim() : null,
      contractorEntryId: contractorEntryId ? String(contractorEntryId).trim() : null,
      externalAppId: String(externalAppId || "").trim(),
      mode: String(mode || "override").trim(),
      overridePaymentDate: String(overridePaymentDate || "").trim(),
      overrideNote: String(overrideNote || "").trim(),
      apPaymentRunConfig,
    });

    return res.status(200).json(result);
  } catch (err) {
    console.error("Error in POST /api/portal/expense-payment-date:", err);
    const rawMsg = err?.message || "Failed to update expected payment date.";
    return res.status(400).json({
      success: false,
      error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
    });
  }
}
