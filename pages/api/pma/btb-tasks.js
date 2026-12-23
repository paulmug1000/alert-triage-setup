/**
 * ============================================================================
 * ADMIN-ONLY BEYOND THE BLUEPRINT TASKS API: /api/pma/btb-tasks
 * ============================================================================
 * Strictly restricted to System Administrators (`!isReadOnlySession` and
 * `isAdmin || role === "Admin"`). Returns HTTP 403 for all other roles.
 *
 * GET:
 *   - `?mode=workspace&monthYm=YYYY-MM` -> Guided monthly close + conversations state
 *   - `?mode=payment_tracker&includePaidRecent=0|1` -> BD fees R:V vs Xero 403 bills
 *   - `?mode=potential_invoices&monthYm=YYYY-MM&includeEndingUninvoiced=0|1`
 *
 * POST:
 *   - `apply_step1_dates`
 *   - `apply_step2_balance_sheet`
 *   - `apply_step3_bd_fees`
 *   - `create_xero_win_fee_bills`
 *   - `apply_step4_dash_nos`
 *   - `mark_step5_email_done`
 *   - `apply_payment_statuses`
 *   - `update_conversations_config`
 * ============================================================================
 */

import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { isReadOnlySession } from "../../../services/userPermissions.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";
import {
  applyBdFeesPaymentStatuses,
  applyStep1Dates,
  applyStep2BalanceSheet,
  applyStep3BdFees,
  applyStep4DashNos,
  createXeroWinFeeDraftBills,
  getBdFeesPaymentTracker,
  getBtbWorkspaceState,
  getPotentialInvoicesPreview,
  markStep5EmailDone,
  updateConversationsConfig,
} from "../../../services/btbTasksService.js";

export const config = { maxDuration: 120 };

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  const isSysAdmin = Boolean(
    !isReadOnlySession(sessionUser) && (sessionUser?.isAdmin || sessionUser?.role === "Admin")
  );
  if (!isSysAdmin) {
    return res.status(403).json({ success: false, error: "System administrator access is required." });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit(
    "pma_btb_tasks",
    sessionUser.email || getTrustedClientIp(req),
    60,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  if (req.method === "GET") {
    const mode = String(req.query.mode || "workspace").trim().toLowerCase();
    try {
      if (mode === "payment_tracker") {
        const includePaidRecent = req.query.includePaidRecent === "1" || req.query.includePaidRecent === "true";
        const data = await getBdFeesPaymentTracker({ includePaidRecent });
        return res.status(200).json({ success: true, mode, ...data });
      }

      if (mode === "potential_invoices") {
        const monthYm = String(req.query.monthYm || "").trim();
        const includeEndingUninvoiced =
          req.query.includeEndingUninvoiced === "1" || req.query.includeEndingUninvoiced === "true";
        const data = await getPotentialInvoicesPreview({ monthYm, includeEndingUninvoiced });
        return res.status(200).json({ success: true, mode, ...data });
      }

      const monthYm = String(req.query.monthYm || "").trim();
      const deadlineText = String(req.query.deadlineText || "").trim();
      const data = await getBtbWorkspaceState({ monthYm, deadlineText });
      return res.status(200).json({ success: true, mode: "workspace", ...data });
    } catch (err) {
      const code = Number(err?.statusCode) || 500;
      return res.status(code).json({ success: false, error: err?.message || "Failed to load Beyond the Blueprint task data." });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const action = String(body.action || "").trim();
    const userEmail = sessionUser.email || sessionUser.name || "Admin";

    if (!action) {
      return res.status(400).json({ success: false, error: "Missing action." });
    }

    try {
      if (action === "apply_step1_dates") {
        const { monthYm, deliveredDateYmd, numberAsOfText } = body;
        const result = await applyStep1Dates({ monthYm, deliveredDateYmd, numberAsOfText, userEmail });
        return res.status(200).json(result);
      }

      if (action === "apply_step2_balance_sheet") {
        const {
          monthYm,
          cashParts,
          cashOverride,
          directorsLoan,
          updateDirectorsLoan,
          accountsReceivable,
          accountsPayable,
          taxAccrualItems,
          taxAccrualNote,
        } = body;
        const result = await applyStep2BalanceSheet({
          monthYm,
          cashParts,
          cashOverride,
          directorsLoan,
          updateDirectorsLoan,
          accountsReceivable,
          accountsPayable,
          taxAccrualItems,
          taxAccrualNote,
          userEmail,
        });
        return res.status(200).json(result);
      }

      if (action === "apply_step3_bd_fees") {
        const { monthYm, rows, allowDuplicateMonth } = body;
        if (Array.isArray(rows) && rows.length > 100) {
          return res.status(400).json({ success: false, error: "Maximum 100 rows per request." });
        }
        const result = await applyStep3BdFees({ monthYm, rows, allowDuplicateMonth: Boolean(allowDuplicateMonth), userEmail });
        return res.status(200).json(result);
      }

      if (action === "create_xero_win_fee_bills") {
        const { monthYm, bills, updateBdFeesStatuses } = body;
        if (Array.isArray(bills) && bills.length > 20) {
          return res.status(400).json({ success: false, error: "Maximum 20 bills per request." });
        }
        const result = await createXeroWinFeeDraftBills({
          monthYm,
          bills,
          updateBdFeesStatuses: updateBdFeesStatuses !== false,
          userEmail,
        });
        return res.status(200).json(result);
      }

      if (action === "apply_step4_dash_nos") {
        const { monthYm, earningsByPartner, winFeesByPartner } = body;
        const result = await applyStep4DashNos({ monthYm, earningsByPartner, winFeesByPartner, userEmail });
        return res.status(200).json(result);
      }

      if (action === "mark_step5_email_done") {
        const { monthYm, deadlineText } = body;
        const result = await markStep5EmailDone({ monthYm, deadlineText, userEmail });
        return res.status(200).json(result);
      }

      if (action === "apply_payment_statuses") {
        const { updates } = body;
        if (Array.isArray(updates) && updates.length > 200) {
          return res.status(400).json({ success: false, error: "Maximum 200 status updates per request." });
        }
        const result = await applyBdFeesPaymentStatuses({ updates, userEmail });
        return res.status(200).json(result);
      }

      if (action === "update_conversations_config") {
        const { targetCell, syncNow } = body;
        const conversations = await updateConversationsConfig({ targetCell, syncNow: Boolean(syncNow), userEmail });
        return res.status(200).json({ success: true, conversations });
      }

      return res.status(400).json({ success: false, error: `Unknown action: ${action}` });
    } catch (err) {
      const code = Number(err?.statusCode) || 500;
      return res.status(code).json({ success: false, error: err?.message || "Failed executing BtB task." });
    }
  }

  return res.status(405).json({ success: false, error: "Method not allowed." });
}
