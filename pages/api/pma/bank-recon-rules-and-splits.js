// @ts-check
/**
 * ============================================================================
 * PMA BANK RECON RULES & 1:N TRANSACTION SPLITS API
 * ============================================================================
 * GET  /api/pma/bank-recon-rules-and-splits?clientId=...&clientName=...&monthKey=...
 * POST /api/pma/bank-recon-rules-and-splits
 *      Actions: save_rule | delete_rule | save_item_splits | clear_item_splits
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "../../../services/supabaseClient.js";
import { resolveLiveSessionUser, getTrustedClientIp, checkRateLimit } from "../../../services/authService.js";
import {
  assertSetupClientSheetBinding,
  canAccessPma,
  canViewSalariesAndDividends,
  isReadOnlySession,
} from "../../../services/userPermissions.js";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveSupabaseSheetContext } from "../../../services/masterEngineService.js";
import { checkBankReconRulesAndSplitsSchemaStatus } from "../../../services/bankReconRulesAndSplitsSchemaStatus.js";
import {
  listBankReconRules,
  listBankReconSplitsForClient,
  saveBankReconRule,
  deleteBankReconRule,
  saveBankReconItemSplits,
  clearBankReconItemSplits,
  normalizeReconMonthKey4,
} from "../../../services/bankReconRulesAndSplitsService.js";
import { assertTrustedOrigin, sanitizeSpreadsheetTerms } from "../../../utils/helpers.js";
import { isSplitReconCategory } from "../../../utils/bankReconRulesAndLearningEngine.js";

const RESTRICTED_CAT_SET = new Set(["salaries", "dividends"]);

function isRestrictedCategory_(cat) {
  return RESTRICTED_CAT_SET.has(String(cat || "").trim().toLowerCase());
}

function ruleTouchesRestrictedCategory_(rule) {
  if (!rule || typeof rule !== "object") return false;
  if (isRestrictedCategory_(rule.target_cash_category || rule.targetCashCategory)) return true;
  const tpl = Array.isArray(rule.split_template || rule.splitTemplate)
    ? (rule.split_template || rule.splitTemplate)
    : [];
  return tpl.some((leg) => isRestrictedCategory_(leg?.cashCategory || leg?.cash_category));
}

function splitsTouchRestrictedCategory_(splits) {
  return (Array.isArray(splits) ? splits : []).some((leg) =>
    isRestrictedCategory_(leg?.cash_category || leg?.cashCategory)
  );
}

function redactRestrictedRule_(rule) {
  if (!rule || typeof rule !== "object") return rule;
  return {
    ...rule,
    rule_name: "Restricted rule",
    payee_pattern: "",
    reference_pattern: "",
    particulars_pattern: "",
    target_cash_category: "",
    target_pl_category: "",
    split_template: [],
    isRestricted: true,
  };
}

function redactRestrictedSplit_(split) {
  if (!split || typeof split !== "object") return split;
  return {
    ...split,
    cash_category: "Restricted",
    gross_amount: 0,
    net_amount: 0,
    vat_amount: 0,
    note: "",
    pl_category: "",
    isRestricted: true,
  };
}

/**
 * @param {any} req
 * @param {any} res
 */
export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  if (!isSupabaseConfigured()) {
    return res.status(503).json({ success: false, error: "Database is not configured." });
  }

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Authentication required." });
  }
  if (!canAccessPma(sessionUser)) {
    return res.status(403).json({ success: false, error: "Access denied." });
  }

  const isAdmin = Boolean(!isReadOnlySession(sessionUser) && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const canViewSal = canViewSalariesAndDividends(sessionUser);
  const fmtErr = (msg, fallback) =>
    isAdmin ? String(msg || fallback) : sanitizeSpreadsheetTerms(String(msg || fallback));

  installSheetIdBoundary(req, res, sessionUser);

  const rl = await checkRateLimit(
    req.method === "GET" ? "pma-bank-recon-rules-read" : "pma-bank-recon-rules-write",
    String(sessionUser?.email || getTrustedClientIp(req)).toLowerCase(),
    req.method === "GET" ? 90 : 40,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many requests. Please try again shortly." });
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;
    if (isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only sessions cannot modify rules or splits." });
    }
  }

  const params = req.method === "GET" ? (req.query || {}) : (req.body || {});
  const rawClientId = String(params.clientId || "").trim();
  const rawClientName = String(params.clientName || "").trim();
  if (!rawClientId && !rawClientName) {
    return res.status(400).json({ success: false, error: "Client identifier is required." });
  }

  const bindAuth = await assertSetupClientSheetBinding(sessionUser, {
    clientId: rawClientId,
    clientName: rawClientName,
    clientSheetId: String(params.clientSheetId || "").trim(),
    masterSheetId: String(params.masterSheetId || "").trim(),
  });
  if (!bindAuth.authorized) {
    return res.status(bindAuth.status || 403).json({
      success: false,
      error: "Access denied to this client.",
    });
  }

  const ctx = await resolveSupabaseSheetContext({
    ...(rawClientId ? { clientId: rawClientId } : {}),
    ...(rawClientName ? { clientName: rawClientName } : {}),
  });
  if (!ctx?.clientId) {
    return res.status(404).json({ success: false, error: "Client not found." });
  }

  const sb = getSupabaseAdmin();
  if (!sb) {
    return res.status(503).json({ success: false, error: "Database client unavailable." });
  }

  try {
    if (req.method === "GET") {
      const schemaStatus = await checkBankReconRulesAndSplitsSchemaStatus({ supabase: sb });
      const rawRules = schemaStatus.rulesTableReady ? await listBankReconRules(sb, ctx.clientId) : [];
      const rules = canViewSal
        ? rawRules
        : rawRules.map((r) => (ruleTouchesRestrictedCategory_(r) ? redactRestrictedRule_(r) : r));

      const monthKey4 = normalizeReconMonthKey4(params.monthKey || "");
      let splitsByItemId = {};
      if (monthKey4 && schemaStatus.splitsTableReady) {
        const splitBundle = await listBankReconSplitsForClient(sb, ctx.clientId, { monthKeys: [monthKey4] });
        for (const [itemId, legs] of splitBundle.byItemId.entries()) {
          splitsByItemId[itemId] = canViewSal
            ? legs
            : legs.map((leg) => (isRestrictedCategory_(leg?.cash_category) ? redactRestrictedSplit_(leg) : leg));
        }
      }

      return res.status(200).json({
        success: true,
        schemaStatus,
        rules,
        splitsByItemId,
      });
    }

    const action = String(req.body?.action || "").trim();
    if (action === "save_rule") {
      const rulePayload = req.body?.rule || req.body || {};
      if (!canViewSal && ruleTouchesRestrictedCategory_(rulePayload)) {
        return res.status(403).json({
          success: false,
          error: "You do not have permission to configure rules for Salaries or Dividends.",
        });
      }
      if (rulePayload?.id && !canViewSal) {
        const { data: existingRule } = await sb
          .from("pulse_bank_recon_rules")
          .select("id, target_cash_category, split_template")
          .eq("id", String(rulePayload.id))
          .eq("client_id", ctx.clientId)
          .maybeSingle();
        if (existingRule && ruleTouchesRestrictedCategory_(existingRule)) {
          return res.status(403).json({
            success: false,
            error: "You do not have permission to edit restricted rules.",
          });
        }
      }
      const applyToMonthKey = String(req.body?.applyToMonthKey || "").trim();
      const result = await saveBankReconRule(sb, ctx, rulePayload, {
        userEmail: String(sessionUser?.email || ""),
        applyToMonthKey,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === "delete_rule") {
      const ruleId = String(req.body?.ruleId || "").trim();
      if (!ruleId) return res.status(400).json({ success: false, error: "ruleId is required." });
      if (!canViewSal) {
        const { data: existingRule } = await sb
          .from("pulse_bank_recon_rules")
          .select("id, target_cash_category, split_template")
          .eq("id", ruleId)
          .eq("client_id", ctx.clientId)
          .maybeSingle();
        if (existingRule && ruleTouchesRestrictedCategory_(existingRule)) {
          return res.status(403).json({
            success: false,
            error: "You do not have permission to delete restricted rules.",
          });
        }
      }
      await deleteBankReconRule(sb, ctx.clientId, ruleId, { clientName: ctx.clientName });
      return res.status(200).json({ success: true, deleted: true });
    }

    if (action === "save_item_splits") {
      const splits = Array.isArray(req.body?.splits) ? req.body.splits : [];
      const bankReconItemId = String(req.body?.bankReconItemId || "").trim();
      if (!canViewSal && splitsTouchRestrictedCategory_(splits)) {
        return res.status(403).json({
          success: false,
          error: "You do not have permission to allocate Salaries or Dividends splits.",
        });
      }
      if (!canViewSal && bankReconItemId) {
        const [{ data: existingItem }, { data: existingSplits }] = await Promise.all([
          sb
            .from("bank_recon_items")
            .select("category")
            .eq("client_id", ctx.clientId)
            .eq("id", bankReconItemId)
            .maybeSingle(),
          sb
            .from("pulse_bank_recon_item_splits")
            .select("cash_category")
            .eq("client_id", ctx.clientId)
            .eq("bank_recon_item_id", bankReconItemId)
            .limit(50),
        ]);
        if (
          (existingItem && isRestrictedCategory_(existingItem.category)) ||
          splitsTouchRestrictedCategory_(existingSplits || [])
        ) {
          return res.status(403).json({
            success: false,
            error: "You do not have permission to modify Salaries or Dividends transactions.",
          });
        }
      }
      const result = await saveBankReconItemSplits(sb, ctx, {
        monthKey: String(req.body?.monthKey || ""),
        itemType: req.body?.itemType === "unreconciled" ? "unreconciled" : "reconciled",
        bankReconItemId,
        rowNum: req.body?.rowNum ?? null,
        expectedTx: req.body?.expectedTx || null,
        splits,
      });
      return res.status(200).json({ success: true, ...result });
    }

    if (action === "clear_item_splits") {
      const bankReconItemId = String(req.body?.bankReconItemId || "").trim();
      const fallbackCategory = String(req.body?.fallbackCategory || "").trim();
      if (!bankReconItemId && !req.body?.expectedTx) {
        return res.status(400).json({ success: false, error: "bankReconItemId or transaction details are required." });
      }
      if (!canViewSal && isRestrictedCategory_(fallbackCategory)) {
        return res.status(403).json({
          success: false,
          error: "You do not have permission to assign Salaries or Dividends.",
        });
      }
      if (!canViewSal && bankReconItemId) {
        const [{ data: existingItem }, { data: existingSplits }] = await Promise.all([
          sb
            .from("bank_recon_items")
            .select("category")
            .eq("client_id", ctx.clientId)
            .eq("id", bankReconItemId)
            .maybeSingle(),
          sb
            .from("pulse_bank_recon_item_splits")
            .select("cash_category")
            .eq("client_id", ctx.clientId)
            .eq("bank_recon_item_id", bankReconItemId)
            .limit(50),
        ]);
        if (
          (existingItem && isRestrictedCategory_(existingItem.category)) ||
          splitsTouchRestrictedCategory_(existingSplits || [])
        ) {
          return res.status(403).json({
            success: false,
            error: "You do not have permission to clear restricted splits.",
          });
        }
      }
      const result = await clearBankReconItemSplits(sb, ctx, {
        monthKey: String(req.body?.monthKey || ""),
        itemType: req.body?.itemType === "unreconciled" ? "unreconciled" : "reconciled",
        bankReconItemId,
        rowNum: req.body?.rowNum ?? null,
        expectedTx: req.body?.expectedTx || null,
        fallbackCategory,
      });
      return res.status(200).json({ success: true, ...result });
    }

    return res.status(400).json({
      success: false,
      error: `Unsupported action "${action}".`,
    });
  } catch (err) {
    const rawMsg = err?.message || "Failed to process bank recon rules or splits request.";
    const status =
      /not found/i.test(rawMsg)
        ? 404
        : /required|invalid|must|cannot|unrecognised|at least|total|maximum/i.test(rawMsg)
          ? 400
          : /not yet available/i.test(rawMsg)
            ? 503
            : 500;
    if (status >= 500) {
      console.error("[api/pma/bank-recon-rules-and-splits] Error:", rawMsg);
    }
    return res.status(status).json({
      success: false,
      error: fmtErr(rawMsg, "Failed to update bank reconciliation rules or splits."),
    });
  }
}

void isSplitReconCategory;
