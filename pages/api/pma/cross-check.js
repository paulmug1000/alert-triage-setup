/**
 * ============================================================================
 * ADMIN-ONLY CROSS-CHECK API: /api/pma/cross-check
 * ============================================================================
 * Strictly restricted to System Administrators (`!isReadOnlySession` and
 * `isAdmin || role === "Admin"`). Returns HTTP 403 for all other roles.
 *
 * GET:
 *   - `?mode=fleet` -> Evaluates fleet summary across all active clients
 *   - `?clientId=<uuid>&includeYear0=0|1` -> Full client cross-check matrix
 *
 * POST:
 *   - `refresh_accounting` -> Live pull of P&L + multi-month Balance Sheet
 *   - `save_signoff` -> Persists variance sign-off baseline & suppresses drift
 *   - `clear_signoff` -> Removes sign-off
 * ============================================================================
 */

import { waitUntil } from "@vercel/functions";
import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { isReadOnlySession, matchesClientName } from "../../../services/userPermissions.js";
function scheduleLogPma_(promise) {
  const safe = Promise.resolve(promise).catch((e) => console.warn("[cross-check] activity log warning:", e?.message || e));
  if (process.env.VERCEL && typeof waitUntil === "function") {
    try { waitUntil(safe); } catch {}
    return Promise.resolve();
  }
  return safe;
}
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import {
  pullNativeProfitAndLoss,
  pullNativeYear0ProfitAndLoss,
  pullHistoricalMonthsProfitAndLossArchive,
  pullNativeAccountingInvoices,
} from "../../../services/nativeAccountingPullService.js";
import { pullNativeBalanceSheetSnapshots } from "../../../services/accountingBalanceSheetPullService.js";
import { saveEmploymentAllowanceActual } from "../../../services/salariesService.js";
import {
  evaluateClientAccountingCrossCheck,
  evaluateFleetCrossCheckSummary,
  inspectAccountingNonInvoiceRevenueEntries,
  refreshFleetMissingCrossCheckData,
  saveCrossCheckSignoff,
  clearCrossCheckSignoff,
  STAFF_NON_OP_RECLASS_ITEM_KEY,
} from "../../../services/accountingCrossCheckService.js";
import { logPmaActivity } from "../../../services/pmaLogger.js";
import { invalidatePrecomputedMemoryCache } from "../../../services/triageEngine.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";

export const config = { maxDuration: 300 };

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
    "pma_crosscheck",
    sessionUser.email || getTrustedClientIp(req),
    60,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  if (req.method === "GET") {
    const mode = String(req.query.mode || "").trim().toLowerCase();
    if (mode === "fleet") {
      try {
        const onlyActive = req.query.onlyActive !== "0" && req.query.onlyActive !== "false";
        const fleet = await evaluateFleetCrossCheckSummary({ onlyActive });
        return res.status(200).json({ success: true, mode: "fleet", ...fleet });
      } catch (err) {
        return res.status(500).json({ success: false, error: err?.message || "Failed to evaluate fleet cross-check." });
      }
    }

    const rawClientId = String(req.query.clientId || "").trim();
    const rawClientName = String(req.query.clientName || "").trim();
    const includeYear0 = req.query.includeYear0 === "1" || req.query.includeYear0 === "true";

    if (!rawClientId && !rawClientName) {
      return res.status(400).json({ success: false, error: "clientId or clientName is required." });
    }

    try {
      const ctx = await resolveSupabaseSheetContext({
        clientId: rawClientId || undefined,
        clientName: rawClientName || undefined,
      });
      if (!ctx?.clientId) {
        return res.status(404).json({ success: false, error: "Client not found." });
      }
      if (rawClientId && rawClientName && !matchesClientName(ctx.clientName, rawClientName)) {
        return res.status(403).json({ success: false, error: "Client identity mismatch." });
      }
      const data = await evaluateClientAccountingCrossCheck(ctx, { includeYear0 });
      return res.status(200).json({ success: true, mode: "client", ...data });
    } catch (err) {
      return res.status(500).json({ success: false, error: err?.message || "Failed to evaluate cross-check." });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const action = String(body.action || "").trim();
    const rawClientId = String(body.clientId || "").trim();
    const rawClientName = String(body.clientName || "").trim();
    const includeYear0 = body.includeYear0 === true || body.includeYear0 === "1";

    if (!action) {
      return res.status(400).json({ success: false, error: "Missing action." });
    }

    if (action === "refresh_fleet_missing") {
      try {
        const onlyActive = body.onlyActive !== false;
        const forceBs = body.forceBs === true;
        const clientIds = Array.isArray(body.clientIds)
          ? body.clientIds.slice(0, 50).map((x) => String(x || "").trim()).filter(Boolean)
          : null;
        const refreshSummary = await refreshFleetMissingCrossCheckData({
          onlyActive,
          forceBs,
          clientIds,
        });
        const fleet = await evaluateFleetCrossCheckSummary({ onlyActive });

        await scheduleLogPma_(logPmaActivity({
          clientName: "Fleet",
          category: "CROSS_CHECK",
          action: "CROSS_CHECK_FLEET_REFRESH",
          summary: `Refreshed missing cross-check data across ${refreshSummary.clientsRefreshed}/${refreshSummary.totalProcessed} clients (${refreshSummary.totalBsSnapshots} BS snapshots, ${refreshSummary.totalHistoricalPlMonths} historical P&L months)`,
          details: {
            clientsRefreshed: refreshSummary.clientsRefreshed,
            totalProcessed: refreshSummary.totalProcessed,
            plRefreshedCount: refreshSummary.plRefreshedCount,
            bsRefreshedCount: refreshSummary.bsRefreshedCount,
            totalBsSnapshots: refreshSummary.totalBsSnapshots,
            totalHistoricalPlMonths: refreshSummary.totalHistoricalPlMonths,
            warnings: refreshSummary.warnings,
          },
          userEmail: sessionUser.email || "",
        }));
        invalidatePrecomputedMemoryCache();

        return res.status(200).json({
          success: true,
          mode: "fleet",
          refreshSummary,
          ...fleet,
        });
      } catch (err) {
        return res.status(500).json({
          success: false,
          error: err?.message || "Failed to refresh missing fleet cross-check data.",
        });
      }
    }

    if (!rawClientId && !rawClientName) {
      return res.status(400).json({ success: false, error: "clientId or clientName is required." });
    }

    const ctx = await resolveSupabaseSheetContext({
      clientId: rawClientId || undefined,
      clientName: rawClientName || undefined,
    }).catch(() => null);
    if (!ctx?.clientId) {
      return res.status(404).json({ success: false, error: "Client not found." });
    }
    if (rawClientId && rawClientName && !matchesClientName(ctx.clientName, rawClientName)) {
      return res.status(403).json({ success: false, error: "Client identity mismatch." });
    }

    try {
      if (action === "refresh_accounting") {
        const [plRes, bsRes, invRes] = await Promise.all([
          pullNativeProfitAndLoss(ctx, { persistToDb: true }),
          pullNativeBalanceSheetSnapshots(ctx, { persistToDb: true, force: true, includeYear0 }),
          pullNativeAccountingInvoices(ctx, { persistToDb: true }).catch((e) => ({
            success: false,
            lastError: e?.message || String(e),
          })),
        ]);

        let y0PlRes = null;
        if (includeYear0) {
          y0PlRes = await pullNativeYear0ProfitAndLoss(ctx, { persistToDb: true }).catch((e) => ({
            success: false,
            lastError: e?.message || String(e),
          }));
        }

        const warnings = [];
        if (plRes && plRes.success === false) {
          warnings.push(`P&L refresh: ${plRes.lastError || plRes.error || "Failed"}`);
        }
        if (bsRes && bsRes.success === false && !bsRes.skipped) {
          warnings.push(`Balance sheet refresh: ${bsRes.lastError || bsRes.reason || "Failed"}`);
        }
        if (invRes && invRes.success === false) {
          warnings.push(`Invoices/credit notes refresh: ${invRes.lastError || /** @type {any} */ (invRes).error || "Failed"}`);
        }
        if (y0PlRes && y0PlRes.success === false) {
          warnings.push(`Prior FY P&L refresh: ${y0PlRes.lastError || "Failed"}`);
        }

        const preEval = await evaluateClientAccountingCrossCheck(ctx, { includeYear0 });
        const missingPlYms = (preEval.months || []).filter((m) => !m.hasPl).map((m) => m.ym);
        let histPlRes = /** @type {any} */ (null);
        let data = preEval;
        if (missingPlYms.length > 0) {
          histPlRes = await pullHistoricalMonthsProfitAndLossArchive(ctx, missingPlYms, {
            persistToDb: true,
          }).catch((e) => ({
            success: false,
            lastError: e?.message || String(e),
          }));
          if (histPlRes?.success === false) {
            warnings.push(`Historical P&L refresh: ${histPlRes.lastError || "Failed"}`);
          } else if (histPlRes?.success) {
            data = await evaluateClientAccountingCrossCheck(ctx, { includeYear0 });
          }
        }

        await scheduleLogPma_(logPmaActivity({
          clientName: ctx.clientName,
          category: "CROSS_CHECK",
          action: "CROSS_CHECK_REFRESH",
          summary: `Refreshed accounting P&L and Balance Sheet data for ${ctx.clientName}`,
          details: {
            warnings,
            bsSnapshotsCount: bsRes?.snapshotsCount || 0,
            historicalPlMonthsFetched: histPlRes?.fetchedMonths?.length || 0,
          },
          userEmail: sessionUser.email || "",
        }));

        return res.status(200).json({
          success: true,
          warnings,
          refreshSummary: {
            plSuccess: Boolean(plRes?.success),
            bsSuccess: Boolean(bsRes?.success),
            invoicesSuccess: Boolean(invRes?.success),
            bsSnapshotsCount: bsRes?.snapshotsCount || 0,
            historicalPlMonthsFetched: histPlRes?.fetchedMonths?.length || 0,
          },
          ...data,
        });
      }

      if (action === "save_signoff") {
        const periodYm = String(body.periodYm || "").trim();
        const checkDomain = String(body.checkDomain || "").trim();
        const itemKey = String(body.itemKey || "").trim();
        const reasonTag = String(body.reasonTag || "").trim();
        const noteText = String(body.noteText || "").trim();
        const pulseAmount = Number(body.pulseAmount);
        const accountingAmount = Number(body.accountingAmount);

        if (!periodYm || !checkDomain || !itemKey) {
          return res.status(400).json({ success: false, error: "periodYm, checkDomain, and itemKey are required." });
        }
        if (!Number.isFinite(pulseAmount) || !Number.isFinite(accountingAmount)) {
          return res.status(400).json({ success: false, error: "Valid numeric pulseAmount and accountingAmount are required." });
        }

        const saved = await saveCrossCheckSignoff({
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          periodYm,
          checkDomain,
          itemKey,
          pulseAmount,
          accountingAmount,
          reasonTag,
          noteText,
          signedOffBy: sessionUser.email || sessionUser.name || "Admin",
        });

        await scheduleLogPma_(logPmaActivity({
          clientName: ctx.clientName,
          category: "CROSS_CHECK",
          action: "CROSS_CHECK_SIGNOFF",
          summary: `Signed off cross-check variance (${periodYm} / ${itemKey}): ${reasonTag || "No tag"}`,
          details: { periodYm, checkDomain, itemKey, variance: saved.signed_off_variance, reasonTag },
          userEmail: sessionUser.email || "",
        }));
        invalidatePrecomputedMemoryCache();

        const data = await evaluateClientAccountingCrossCheck(ctx, { includeYear0 });
        return res.status(200).json({ success: true, signoff: saved, ...data });
      }

      if (action === "clear_signoff") {
        const periodYm = String(body.periodYm || "").trim();
        const checkDomain = String(body.checkDomain || "").trim();
        const itemKey = String(body.itemKey || "").trim();
        if (!periodYm || !checkDomain || !itemKey) {
          return res.status(400).json({ success: false, error: "periodYm, checkDomain, and itemKey are required." });
        }

        await clearCrossCheckSignoff({
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          periodYm,
          checkDomain,
          itemKey,
        });

        await scheduleLogPma_(logPmaActivity({
          clientName: ctx.clientName,
          category: "CROSS_CHECK",
          action: "CROSS_CHECK_SIGNOFF_CLEARED",
          summary: `Cleared cross-check sign-off (${periodYm} / ${itemKey})`,
          details: { periodYm, checkDomain, itemKey },
          userEmail: sessionUser.email || "",
        }));
        invalidatePrecomputedMemoryCache();

        const data = await evaluateClientAccountingCrossCheck(ctx, { includeYear0 });
        return res.status(200).json({ success: true, ...data });
      }

      if (action === "save_reclassification") {
        const periodYm = String(body.periodYm || "").trim();
        const amount = Number(body.amount);
        const label = String(body.label || "Director lump-sum pension (non-operating)").trim().slice(0, 100);
        const noteText = String(body.noteText || "").trim().slice(0, 500);
        if (!/^\d{4}-\d{2}$/.test(periodYm)) {
          return res.status(400).json({ success: false, error: "Valid periodYm (YYYY-MM) is required." });
        }
        if (!Number.isFinite(amount) || amount <= 0) {
          return res.status(400).json({ success: false, error: "Positive numeric amount is required." });
        }

        const saved = await saveCrossCheckSignoff({
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          periodYm,
          checkDomain: "pnl_line",
          itemKey: STAFF_NON_OP_RECLASS_ITEM_KEY,
          pulseAmount: 0,
          accountingAmount: amount,
          reasonTag: label,
          noteText,
          signedOffBy: sessionUser.email || sessionUser.name || "Admin",
        });

        await scheduleLogPma_(logPmaActivity({
          clientName: ctx.clientName,
          category: "CROSS_CHECK",
          action: "CROSS_CHECK_RECLASSIFICATION",
          summary: `Reclassified ${amount.toFixed(2)} staff/pension cost to non-operating in ${periodYm} for ${ctx.clientName}`,
          details: { periodYm, amount, label, noteText },
          userEmail: sessionUser.email || "",
        }));
        invalidatePrecomputedMemoryCache();

        const data = await evaluateClientAccountingCrossCheck(ctx, { includeYear0 });
        return res.status(200).json({ success: true, reclassification: saved, ...data });
      }

      if (action === "clear_reclassification") {
        const periodYm = String(body.periodYm || "").trim();
        if (!/^\d{4}-\d{2}$/.test(periodYm)) {
          return res.status(400).json({ success: false, error: "Valid periodYm (YYYY-MM) is required." });
        }

        await clearCrossCheckSignoff({
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          periodYm,
          checkDomain: "pnl_line",
          itemKey: STAFF_NON_OP_RECLASS_ITEM_KEY,
        });

        await scheduleLogPma_(logPmaActivity({
          clientName: ctx.clientName,
          category: "CROSS_CHECK",
          action: "CROSS_CHECK_RECLASSIFICATION_CLEARED",
          summary: `Removed non-operating staff reclassification in ${periodYm} for ${ctx.clientName}`,
          details: { periodYm },
          userEmail: sessionUser.email || "",
        }));
        invalidatePrecomputedMemoryCache();

        const data = await evaluateClientAccountingCrossCheck(ctx, { includeYear0 });
        return res.status(200).json({ success: true, ...data });
      }

      if (action === "inspect_revenue_entries") {
        const periodYm = String(body.periodYm || "").trim();
        if (!/^\d{4}-\d{2}$/.test(periodYm)) {
          return res.status(400).json({ success: false, error: "Valid periodYm (YYYY-MM) is required." });
        }
        const inspected = await inspectAccountingNonInvoiceRevenueEntries(ctx, { periodYm });
        return res.status(200).json({ success: true, ...inspected });
      }

      if (action === "apply_ea_actual") {
        const periodYm = String(body.periodYm || "").trim();
        const isClearing = Boolean(body.clear);
        const amount = Number(body.amount);
        if (!/^\d{4}-\d{2}$/.test(periodYm)) {
          return res.status(400).json({ success: false, error: "Valid periodYm (YYYY-MM) is required." });
        }
        if (!isClearing && (!Number.isFinite(amount) || amount < 0 || amount > 100_000)) {
          return res.status(400).json({ success: false, error: "Valid numeric amount between 0 and 100,000 is required." });
        }

        const eaResult = await saveEmploymentAllowanceActual({
          clientSheetId: ctx.clientSheetId || ctx.masterSheetId,
          masterSheetId: ctx.masterSheetId,
          clientName: ctx.clientName,
          monthKey: periodYm,
          amount: isClearing ? 0 : amount,
          source: "cross_check_sync",
          clear: isClearing,
          sessionUser,
        });
        invalidatePrecomputedMemoryCache();

        const data = await evaluateClientAccountingCrossCheck(ctx, { includeYear0 });
        return res.status(200).json({ success: true, eaResult, ...data });
      }

      return res.status(400).json({ success: false, error: `Unsupported action: ${action}` });
    } catch (err) {
      return res.status(500).json({ success: false, error: err?.message || "Cross-check operation failed." });
    }
  }

  res.setHeader("Allow", "GET, POST");
  return res.status(405).json({ success: false, error: "Method not allowed." });
}
