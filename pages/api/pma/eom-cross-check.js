/**
 * ============================================================================
 * EOM GUIDED P&L CROSS-CHECK API: /api/pma/eom-cross-check
 * ============================================================================
 * Accessible to System Administrators AND authorized ClientManagers (for
 * their assigned clients only). Standard / Portal-only users receive HTTP 403.
 * Read-only sessions may GET, but all POST mutations return HTTP 403.
 *
 * GET:
 *   - `?clientId=<uuid>&monthKey=YYYY-MM` (or `clientName`)
 *     -> Returns full 5-step single-month EoM P&L Cross Check payload.
 *
 * POST:
 *   - `sync_and_evaluate` -> Pulls fresh Invoices, Direct Costs & P&L, then
 *     re-evaluates and persists the customer revenue snapshot (preserving notes).
 *     Does NOT auto-complete the EoM task (completion is explicit in Step 5).
 *   - `save_signoff` / `clear_signoff` -> Shared `pulse_cross_check_signoffs`.
 *   - `save_reclassification` / `clear_reclassification` -> Non-op staff reclass.
 *   - `apply_ea_actual` -> Apply or revert actual Employment Allowance.
 *   - `inspect_revenue_entries` -> Live non-invoice P&L revenue entries.
 * ============================================================================
 */

import { waitUntil } from "@vercel/functions";
import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
function scheduleEomLogPma_(promise) {
  const safe = Promise.resolve(promise).catch((e) => console.warn("[eom-cross-check] activity log warning:", e?.message || e));
  if (process.env.VERCEL && typeof waitUntil === "function") {
    try { waitUntil(safe); } catch {}
    return Promise.resolve();
  }
  return safe;
}
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { isReadOnlySession, isUserAuthorizedForClient, matchesClientName } from "../../../services/userPermissions.js";
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { getSupabaseAdmin } from "../../../services/supabaseClient.js";
import { redisClient } from "../../../services/redisClient.js";
import {
  pullNativeProfitAndLoss,
  pullHistoricalMonthsProfitAndLossArchive,
  pullNativeAccountingInvoices,
  pullNativeAccountingDirectCosts,
} from "../../../services/nativeAccountingPullService.js";
import { saveEmploymentAllowanceActual } from "../../../services/salariesService.js";
import {
  inspectAccountingNonInvoiceRevenueEntries,
  saveCrossCheckSignoff,
  clearCrossCheckSignoff,
  STAFF_NON_OP_RECLASS_ITEM_KEY,
  VALID_CROSS_CHECK_DOMAINS,
} from "../../../services/accountingCrossCheckService.js";
import { evaluateEomSingleMonthCrossCheck } from "../../../services/eomCrossCheckService.js";
import { logPmaActivity } from "../../../services/pmaLogger.js";
import { invalidatePrecomputedMemoryCache } from "../../../services/triageEngine.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";

export const config = { maxDuration: 300 };

const EOM_REVENUE_CHECKS_STATE_KEY = "eom_revenue_checks_state";
const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function formatRoleError(errOrMsg, isSysAdmin, fallback = "EoM cross-check request failed.") {
  const raw = typeof errOrMsg === "string" ? errOrMsg : (errOrMsg?.message || fallback);
  return isSysAdmin ? raw : sanitizeSpreadsheetTerms(raw);
}

async function persistCustomerComparisonSnapshot(clientName, monthKey, customerComparison, userEmail) {
  if (!clientName || !monthKey || !customerComparison) return;
  const cacheKey = `pulse:eom:revcheck:${clientName}:${monthKey}`;
  if (redisClient?.isOpen) {
    try {
      await redisClient.set(cacheKey, JSON.stringify(customerComparison), { EX: 86400 * 60 });
    } catch {
      // Best-effort cache update
    }
  }
  const sb = getSupabaseAdmin();
  if (!sb) return;
  try {
    const { data: existing } = await sb
      .from("system_config")
      .select("value")
      .eq("key", EOM_REVENUE_CHECKS_STATE_KEY)
      .maybeSingle();
    const prevChecks =
      existing?.value && typeof existing.value === "object" && existing.value.checks && typeof existing.value.checks === "object"
        ? { ...existing.value.checks }
        : {};
    const revKey = `${clientName}::${monthKey}`;
    const prevNotes = prevChecks[revKey]?.notes && typeof prevChecks[revKey].notes === "object" ? prevChecks[revKey].notes : {};
    const nowIso = new Date().toISOString();
    prevChecks[revKey] = {
      clientName,
      monthKey,
      comparedAt: nowIso,
      totalPulseRevenue: customerComparison.totalPulseRevenue || 0,
      totalAccountingRevenue: customerComparison.totalAccountingRevenue || 0,
      totalVariance: customerComparison.totalVariance || 0,
      matchedCount: customerComparison.matchedCount || 0,
      discrepancyCount: customerComparison.discrepancyCount || 0,
      comparisonData: customerComparison.comparisonData || {},
      notes: { ...prevNotes, ...(customerComparison.notes || {}) },
      updatedBy: userEmail || "User",
      targetMonthLabel: customerComparison.targetMonthLabel || "",
    };
    const { error: eomRevErr } = await sb.from("system_config").upsert(
      {
        key: EOM_REVENUE_CHECKS_STATE_KEY,
        value: {
          checks: prevChecks,
          seededAt: existing?.value?.seededAt || nowIso,
          updatedAt: nowIso,
        },
        description: "EOM revenue comparison checks migrated from EomRevenueChecks tab",
        updated_by: userEmail || "System (EOM Cross Check)",
      },
      { onConflict: "key" }
    );
    if (eomRevErr) {
      console.warn("[eom-cross-check] Snapshot persist warning:", eomRevErr.message);
    }
  } catch (err) {
    console.warn("[eom-cross-check] Snapshot persist warning:", err?.message || err);
  }
}

export default async function handler(req, res) {
  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  const isReadOnly = isReadOnlySession(sessionUser);
  const roleStr = String(sessionUser?.role || "").trim();
  const isFullAdmin = Boolean(sessionUser?.isAdmin || roleStr === "Admin");
  const isSysAdmin = Boolean(!isReadOnly && (roleStr === "Admin" || (sessionUser?.isAdmin && roleStr !== "ClientManager")));
  const isAdminOrCmRole = Boolean(isFullAdmin || roleStr === "ClientManager");

  if (!isAdminOrCmRole) {
    return res.status(403).json({
      success: false,
      error: "Admin or client manager access is required.",
    });
  }

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit(
    "pma_eom_crosscheck",
    sessionUser.email || getTrustedClientIp(req),
    60,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please retry shortly." });
  }

  const resolveAuthorizedClient = async (rawClientId, rawClientName) => {
    if (!rawClientId && !rawClientName) {
      return { ok: false, status: 400, error: "clientId or clientName is required." };
    }
    const ctx = await resolveSupabaseSheetContext({
      clientId: rawClientId || undefined,
      clientName: rawClientName || undefined,
    }).catch(() => null);
    if (!isFullAdmin) {
      if (rawClientName && !isUserAuthorizedForClient(sessionUser, rawClientName)) {
        return { ok: false, status: 403, error: "Not authorized for this client." };
      }
      if (ctx?.clientName && !isUserAuthorizedForClient(sessionUser, ctx.clientName)) {
        return { ok: false, status: 403, error: "Not authorized for this client." };
      }
    }
    if (!ctx?.clientId) {
      if (!isFullAdmin) {
        return { ok: false, status: 403, error: "Not authorized for this client." };
      }
      return { ok: false, status: 404, error: "Client not found." };
    }
    if (rawClientId && rawClientName && !matchesClientName(ctx.clientName, rawClientName)) {
      return { ok: false, status: 403, error: "Client identity mismatch." };
    }
    return { ok: true, ctx };
  };

  if (req.method === "GET") {
    const rawClientId = String(req.query.clientId || "").trim();
    const rawClientName = String(req.query.clientName || "").trim();
    const monthKey = String(req.query.monthKey || "").trim();

    if (!MONTH_KEY_RE.test(monthKey)) {
      return res.status(400).json({ success: false, error: "Valid monthKey (YYYY-MM) is required." });
    }

    const authRes = await resolveAuthorizedClient(rawClientId, rawClientName);
    if (!authRes.ok) {
      return res.status(authRes.status).json({ success: false, error: authRes.error });
    }

    try {
      const data = await evaluateEomSingleMonthCrossCheck(authRes.ctx, { monthKey, isSysAdmin });
      return res.status(200).json({ success: true, ...data });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: formatRoleError(err, isSysAdmin, "Failed to evaluate EoM cross-check."),
      });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (isReadOnly) {
      return res.status(403).json({ success: false, error: "Read-only session cannot modify data." });
    }

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const action = String(body.action || "").trim();
    const rawClientId = String(body.clientId || "").trim();
    const rawClientName = String(body.clientName || "").trim();
    const monthKey = String(body.monthKey || "").trim();

    if (!action) {
      return res.status(400).json({ success: false, error: "Missing action." });
    }
    if (!MONTH_KEY_RE.test(monthKey)) {
      return res.status(400).json({ success: false, error: "Valid monthKey (YYYY-MM) is required." });
    }

    const authRes = await resolveAuthorizedClient(rawClientId, rawClientName);
    if (!authRes.ok) {
      return res.status(authRes.status).json({ success: false, error: authRes.error });
    }
    const { ctx } = authRes;

    try {
      if (action === "sync_and_evaluate") {
        const [plRes, invRes, dcRes] = await Promise.all([
          pullNativeProfitAndLoss(ctx, { persistToDb: true }).catch((e) => ({
            success: false,
            lastError: e?.message || String(e),
          })),
          pullNativeAccountingInvoices(ctx, { persistToDb: true }).catch((e) => ({
            success: false,
            lastError: e?.message || String(e),
          })),
          pullNativeAccountingDirectCosts(ctx, { persistToDb: true }).catch((e) => ({
            success: false,
            lastError: e?.message || String(e),
          })),
        ]);

        const warnings = [];
        if (plRes && plRes.success === false) {
          warnings.push(formatRoleError(`P&L refresh: ${plRes.lastError || /** @type {any} */ (plRes).error || "Failed"}`, isSysAdmin));
        }
        if (invRes && invRes.success === false) {
          warnings.push(formatRoleError(`Invoices refresh: ${invRes.lastError || /** @type {any} */ (invRes).error || "Failed"}`, isSysAdmin));
        }
        if (dcRes && dcRes.success === false) {
          warnings.push(formatRoleError(`Direct costs refresh: ${dcRes.lastError || /** @type {any} */ (dcRes).error || "Failed"}`, isSysAdmin));
        }

        let data = await evaluateEomSingleMonthCrossCheck(ctx, { monthKey, isSysAdmin });
        if (!data.preflight?.hasPl) {
          const histRes = await pullHistoricalMonthsProfitAndLossArchive(ctx, [monthKey], {
            persistToDb: true,
          }).catch((e) => ({ success: false, lastError: e?.message || String(e) }));
          if (histRes && histRes.success === false) {
            warnings.push(formatRoleError(`Historical P&L refresh: ${histRes.lastError || "Failed"}`, isSysAdmin));
          } else if (histRes?.success) {
            data = await evaluateEomSingleMonthCrossCheck(ctx, { monthKey, isSysAdmin });
          }
        }

        await persistCustomerComparisonSnapshot(
          ctx.clientName,
          monthKey,
          data.steps?.revenue?.customerComparison,
          sessionUser.email || ""
        );

        await scheduleEomLogPma_(logPmaActivity({
          clientName: ctx.clientName,
          category: "EOM",
          action: "EOM_CROSS_CHECK_SYNC",
          summary: `Synced accounting data and ran EoM cross check for ${ctx.clientName} (${data.targetMonthLabel || monthKey})`,
          details: {
            monthKey,
            warningsCount: warnings.length,
            stepsNeedingReviewCount: data.stepsNeedingReviewCount,
          },
          userEmail: sessionUser.email || "",
        }));

        return res.status(200).json({ success: true, warnings, ...data });
      }

      if (action === "save_signoff") {
        const periodYm = String(body.periodYm || monthKey).trim();
        const checkDomain = String(body.checkDomain || "").trim();
        const itemKey = String(body.itemKey || "").trim();
        const reasonTag = String(body.reasonTag || "").trim().slice(0, 100);
        const noteText = String(body.noteText || "").trim().slice(0, 500);
        const pulseAmount = Number(body.pulseAmount);
        const accountingAmount = Number(body.accountingAmount);

        if (periodYm !== "LIFETIME" && !MONTH_KEY_RE.test(periodYm)) {
          return res.status(400).json({ success: false, error: "Invalid periodYm." });
        }
        if (!VALID_CROSS_CHECK_DOMAINS.has(checkDomain) || !itemKey) {
          return res.status(400).json({ success: false, error: "Valid checkDomain and itemKey are required." });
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
          signedOffBy: sessionUser.email || sessionUser.name || "User",
        });

        await scheduleEomLogPma_(logPmaActivity({
          clientName: ctx.clientName,
          category: "EOM",
          action: "EOM_CROSS_CHECK_SIGNOFF",
          summary: `Signed off EoM cross check variance (${periodYm} / ${itemKey}): ${reasonTag || "No tag"}`,
          details: { periodYm, checkDomain, itemKey, variance: saved.signed_off_variance, reasonTag },
          userEmail: sessionUser.email || "",
        }));
        invalidatePrecomputedMemoryCache();

        const data = await evaluateEomSingleMonthCrossCheck(ctx, { monthKey, isSysAdmin });
        return res.status(200).json({ success: true, signoff: saved, ...data });
      }

      if (action === "clear_signoff") {
        const periodYm = String(body.periodYm || monthKey).trim();
        const checkDomain = String(body.checkDomain || "").trim();
        const itemKey = String(body.itemKey || "").trim();
        if ((periodYm !== "LIFETIME" && !MONTH_KEY_RE.test(periodYm)) || !VALID_CROSS_CHECK_DOMAINS.has(checkDomain) || !itemKey) {
          return res.status(400).json({ success: false, error: "Invalid sign-off target." });
        }

        await clearCrossCheckSignoff({
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          periodYm,
          checkDomain,
          itemKey,
        });

        await scheduleEomLogPma_(logPmaActivity({
          clientName: ctx.clientName,
          category: "EOM",
          action: "EOM_CROSS_CHECK_SIGNOFF_CLEARED",
          summary: `Removed EoM cross check sign-off (${periodYm} / ${itemKey})`,
          details: { periodYm, checkDomain, itemKey },
          userEmail: sessionUser.email || "",
        }));
        invalidatePrecomputedMemoryCache();

        const data = await evaluateEomSingleMonthCrossCheck(ctx, { monthKey, isSysAdmin });
        return res.status(200).json({ success: true, ...data });
      }

      if (action === "save_reclassification") {
        const amount = Number(body.amount);
        const label = String(body.label || "Director lump-sum pension (non-operating)").trim().slice(0, 100);
        const noteText = String(body.noteText || "").trim().slice(0, 500);
        if (!Number.isFinite(amount) || amount <= 0) {
          return res.status(400).json({ success: false, error: "Positive numeric amount is required." });
        }

        const saved = await saveCrossCheckSignoff({
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          periodYm: monthKey,
          checkDomain: "pnl_line",
          itemKey: STAFF_NON_OP_RECLASS_ITEM_KEY,
          pulseAmount: 0,
          accountingAmount: amount,
          reasonTag: label,
          noteText,
          signedOffBy: sessionUser.email || sessionUser.name || "User",
        });

        invalidatePrecomputedMemoryCache();
        const data = await evaluateEomSingleMonthCrossCheck(ctx, { monthKey, isSysAdmin });
        return res.status(200).json({ success: true, reclassification: saved, ...data });
      }

      if (action === "clear_reclassification") {
        await clearCrossCheckSignoff({
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          periodYm: monthKey,
          checkDomain: "pnl_line",
          itemKey: STAFF_NON_OP_RECLASS_ITEM_KEY,
        });

        invalidatePrecomputedMemoryCache();
        const data = await evaluateEomSingleMonthCrossCheck(ctx, { monthKey, isSysAdmin });
        return res.status(200).json({ success: true, ...data });
      }

      if (action === "apply_ea_actual") {
        const isClearing = Boolean(body.clear);
        const amount = Number(body.amount);
        if (!isClearing && (!Number.isFinite(amount) || amount < 0 || amount > 100_000)) {
          return res.status(400).json({ success: false, error: "Valid numeric amount between 0 and 100,000 is required." });
        }

        const eaResult = await saveEmploymentAllowanceActual({
          clientSheetId: ctx.clientSheetId || ctx.masterSheetId,
          masterSheetId: ctx.masterSheetId,
          clientName: ctx.clientName,
          monthKey,
          amount: isClearing ? 0 : amount,
          source: "eom_cross_check_sync",
          clear: isClearing,
          sessionUser,
        });
        invalidatePrecomputedMemoryCache();

        const data = await evaluateEomSingleMonthCrossCheck(ctx, { monthKey, isSysAdmin });
        return res.status(200).json({ success: true, eaResult, ...data });
      }

      if (action === "inspect_revenue_entries") {
        const inspected = await inspectAccountingNonInvoiceRevenueEntries(ctx, { periodYm: monthKey });
        if (!isSysAdmin && inspected && typeof inspected === "object") {
          return res.status(200).json({
            success: true,
            ...inspected,
            ...(Array.isArray(inspected.entries)
              ? {
                  entries: inspected.entries.map((e) => ({
                    ...e,
                    description: sanitizeSpreadsheetTerms(e?.description || ""),
                    accountName: sanitizeSpreadsheetTerms(e?.accountName || ""),
                    contactOrNarration: sanitizeSpreadsheetTerms(e?.contactOrNarration || ""),
                  })),
                }
              : {}),
          });
        }
        return res.status(200).json({ success: true, ...inspected });
      }

      return res.status(400).json({ success: false, error: `Unsupported action: ${action}` });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: formatRoleError(err, isSysAdmin, "EoM cross-check operation failed."),
      });
    }
  }

  res.setHeader("Allow", "GET, POST");
  return res.status(405).json({ success: false, error: "Method not allowed." });
}
