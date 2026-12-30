// @ts-check
/**
 * ============================================================================
 * BANK RECON RULES & 1:N TRANSACTION SPLITS SERVICE
 * ============================================================================
 * Manages CRUD, live rule application, 1:N split persistence, and row-shift
 * split rebinding across `pulse_bank_recon_rules`,
 * `pulse_bank_recon_item_splits`, and `bank_recon_items`.
 * ============================================================================
 */

import { fetchAllPagedRows } from "./supabaseClient.js";
import { checkBankReconRulesAndSplitsSchemaStatus } from "./bankReconRulesAndSplitsSchemaStatus.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import {
  SPLIT_RECON_CATEGORY,
  MAX_RULES_PER_CLIENT,
  MAX_SPLITS_PER_ITEM,
  DEFAULT_VALID_RECON_CATEGORIES,
  ALLOWED_RECON_RULE_DIRECTIONS,
  ALLOWED_PAYEE_MATCH_MODES,
  ALLOWED_REF_MATCH_MODES,
  ALLOWED_RULE_ACTION_MODES,
  round2,
  parseMoneySafe,
  isSplitReconCategory,
  normalizeCompactEntityKey,
  matchesBankReconRule,
  expandSplitTemplateForSignedAmount,
  validateAndNormalizeItemSplits,
} from "../utils/bankReconRulesAndLearningEngine.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/bankReconRulesAndSplitsService.js must never run in browser code."
  );
}

const VALID_CAT_SET = new Set(DEFAULT_VALID_RECON_CATEGORIES);
const VALID_DIR_SET = new Set(ALLOWED_RECON_RULE_DIRECTIONS);
const VALID_PAYEE_MODE_SET = new Set(ALLOWED_PAYEE_MATCH_MODES);
const VALID_REF_MODE_SET = new Set(ALLOWED_REF_MATCH_MODES);
const VALID_ACTION_MODE_SET = new Set(ALLOWED_RULE_ACTION_MODES);

/**
 * Accepts `"2611"` (`YYMM`) or `"2026-11"` (`YYYY-MM`) and returns `"2611"`.
 * @param {any} input
 * @returns {string}
 */
export function normalizeReconMonthKey4(input) {
  const s = String(input || "").trim();
  if (/^\d{4}$/.test(s)) return s;
  const iso = /^(\d{4})[-/](0[1-9]|1[0-2])/.exec(s);
  if (iso) return `${iso[1].slice(2)}${iso[2]}`;
  return "";
}

/**
 * Computes signed gross amount for a DB `bank_recon_items` row.
 * @param {any} item
 * @param {boolean} [isQbPeriod=false]
 * @returns {number}
 */
export function getReconItemSignedGross(item, isQbPeriod = false) {
  if (!item || typeof item !== "object") return 0;
  const inAmt = Number(item.in_amount) || 0;
  const outAmt = Number(item.out_amount) || 0;
  if (Math.abs(inAmt) > 0 || Math.abs(outAmt) > 0) {
    return round2(Math.abs(inAmt) - Math.abs(outAmt));
  }
  const raw = Array.isArray(item.raw_row) ? item.raw_row : [];
  if (item.item_type === "unreconciled") {
    const rawAmt = parseMoneySafe(raw[5]);
    return round2(isQbPeriod ? -rawAmt : rawAmt);
  }
  const rOut = parseMoneySafe(raw[8]);
  const rIn = parseMoneySafe(raw[9]);
  return round2(Math.abs(rIn) - Math.abs(rOut));
}

function buildRuleEvalTx_(item, isQbPeriod = false) {
  const raw = Array.isArray(item?.raw_row) ? item.raw_row : [];
  const isUnrec = item?.item_type === "unreconciled";
  const signed = getReconItemSignedGross(item, isQbPeriod);
  return {
    date: item?.txn_date || (isUnrec ? raw[2] : raw[1]) || "",
    accountName: item?.account_name || (isUnrec ? raw[0] : raw[2]) || "",
    payee: item?.payee || (isUnrec ? raw[3] : raw[3]) || "",
    particulars: item?.particulars || (isUnrec ? raw[4] : raw[4]) || "",
    reference: item?.reference || (isUnrec ? "" : `${raw[6] || ""} ${raw[5] || ""}`).trim(),
    outAmount: signed < 0 ? Math.abs(signed) : 0,
    inAmount: signed > 0 ? signed : 0,
  };
}

function sanitizeOptionalNum_(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const n = Number(String(raw).replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) ? round2(n) : null;
}

function sanitizeOptionalDay_(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const n = parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n) || n < 1 || n > 31) return null;
  return n;
}

function sanitizeSplitTemplate_(rawTemplate) {
  if (!Array.isArray(rawTemplate)) return [];
  if (rawTemplate.length < 2 || rawTemplate.length > MAX_SPLITS_PER_ITEM) {
    throw new Error(`Split rule template must have between 2 and ${MAX_SPLITS_PER_ITEM} lines.`);
  }
  const out = [];
  let remainderCount = 0;
  for (let i = 0; i < rawTemplate.length; i++) {
    const leg = rawTemplate[i];
    if (!leg || typeof leg !== "object") throw new Error(`Split template line ${i + 1} is invalid.`);
    const mode = String(leg.allocationMode || leg.allocation_mode || "fixed").trim().toLowerCase();
    if (!["fixed", "percent", "remainder"].includes(mode)) {
      throw new Error(`Split template line ${i + 1} has an invalid allocation mode.`);
    }
    if (mode === "remainder") remainderCount += 1;
    if (remainderCount > 1) {
      throw new Error("Only one split template line can use Remainder mode.");
    }
    const cashCategory = String(leg.cashCategory || leg.cash_category || "").trim();
    if (!cashCategory || !VALID_CAT_SET.has(cashCategory)) {
      throw new Error(`Split template line ${i + 1} must select a valid category.`);
    }
    let value = null;
    if (mode !== "remainder") {
      const n = Number(String(leg.value ?? "").replace(/[£$€%,\s]/g, ""));
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`Split template line ${i + 1} must have a positive value.`);
      }
      value = round2(n);
    }
    const dir = String(leg.direction || "").trim().toLowerCase();
    out.push({
      allocationMode: mode,
      ...(value !== null ? { value } : {}),
      direction: dir === "inflow" || dir === "outflow" ? dir : "",
      cashCategory,
      plCategory: String(sanitizeFormulaInput(String(leg.plCategory ?? leg.pl_category ?? "").trim().slice(0, 160))),
      vatApplies: String(leg.vatApplies ?? leg.vat_applies ?? "No").trim().toLowerCase() === "yes" ? "Yes" : "No",
      label: String(sanitizeFormulaInput(String(leg.label ?? "").trim().slice(0, 120))),
      note: String(sanitizeFormulaInput(String(leg.note ?? "").trim().slice(0, 240))),
    });
  }
  return out;
}

/**
 * Lists all `pulse_bank_recon_rules` for a client ordered by priority.
 * @param {any} supabase
 * @param {string} clientId
 * @returns {Promise<any[]>}
 */
export async function listBankReconRules(supabase, clientId) {
  if (!supabase || !clientId) return [];
  const schema = await checkBankReconRulesAndSplitsSchemaStatus({ supabase });
  if (!schema.rulesTableReady) return [];
  const { data, error } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_bank_recon_rules")
      .select("*")
      .eq("client_id", clientId)
      .order("priority", { ascending: true })
      .order("created_at", { ascending: true })
      .range(from, to)
  );
  if (error) {
    console.warn("[bankReconRulesAndSplitsService] listBankReconRules warning:", error.message);
    return [];
  }
  return Array.isArray(data) ? data : [];
}

/**
 * Lists `pulse_bank_recon_item_splits` for a client (optionally scoped to `monthKeys`).
 * @param {any} supabase
 * @param {string} clientId
 * @param {{ monthKeys?: string[] | null }} [opts]
 * @returns {Promise<{ rows: any[], byItemId: Map<string, any[]>, byMonth: Map<string, any[]> }>}
 */
export async function listBankReconSplitsForClient(supabase, clientId, { monthKeys = null } = {}) {
  const byItemId = new Map();
  const byMonth = new Map();
  if (!supabase || !clientId) return { rows: [], byItemId, byMonth };
  const schema = await checkBankReconRulesAndSplitsSchemaStatus({ supabase });
  if (!schema.splitsTableReady) return { rows: [], byItemId, byMonth };

  const cleanMonths = Array.isArray(monthKeys)
    ? [...new Set(monthKeys.map((m) => normalizeReconMonthKey4(m)).filter(Boolean))]
    : null;
  if (cleanMonths && cleanMonths.length === 0) return { rows: [], byItemId, byMonth };

  const { data, error } = await fetchAllPagedRows((from, to) => {
    let q = supabase
      .from("pulse_bank_recon_item_splits")
      .select("*")
      .eq("client_id", clientId);
    if (cleanMonths && cleanMonths.length > 0) {
      q = q.in("month_key", cleanMonths);
    }
    return q
      .order("month_key", { ascending: true })
      .order("split_index", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to);
  });
  if (error) {
    console.warn("[bankReconRulesAndSplitsService] listBankReconSplitsForClient warning:", error.message);
    return { rows: [], byItemId, byMonth };
  }
  const rows = Array.isArray(data) ? data : [];
  for (const s of rows) {
    if (!s?.bank_recon_item_id) continue;
    if (!byItemId.has(s.bank_recon_item_id)) byItemId.set(s.bank_recon_item_id, []);
    byItemId.get(s.bank_recon_item_id).push(s);
    if (s.month_key) {
      if (!byMonth.has(s.month_key)) byMonth.set(s.month_key, []);
      byMonth.get(s.month_key).push(s);
    }
  }
  return { rows, byItemId, byMonth };
}

/**
 * Recomputes a period's summary (`actuals_summary`, `pl_adds_json`, `period_frame`, `pulse_pl_adjustments`)
 * with splits attached and invalidates recon/cash caches.
 */
async function recomputeAndPersistPeriodSummary_(supabase, ctx, monthKey4, { refreshPlAdds = false } = {}) {
  const {
    recomputeReconPeriodSummaryFromItems_,
    invalidateClientRelationalReconCache,
    isReconPeriodComplete,
    refreshClientReconLearningMap,
  } = await import("./relationalReconService.js");
  const { invalidateMasterEngineCache } = await import("./masterEngineService.js");
  const { invalidatePmaClientCache } = await import("./cacheService.js");

  const [periodRes, itemsRes, splitsRes] = await Promise.all([
    supabase
      .from("bank_recon_periods")
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("month_key", monthKey4)
      .maybeSingle(),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("bank_recon_items")
        .select("*")
        .eq("client_id", ctx.clientId)
        .eq("month_key", monthKey4)
        .order("row_index", { ascending: true })
        .range(from, to)
    ),
    listBankReconSplitsForClient(supabase, ctx.clientId, { monthKeys: [monthKey4] }),
  ]);
  if (periodRes?.error) throw new Error(`bank_recon_periods read failed: ${periodRes.error.message}`);
  if (itemsRes?.error) throw new Error(`bank_recon_items read failed: ${itemsRes.error.message}`);
  const period = periodRes?.data;
  if (!period) return null;

  const itemsWithSplits = (itemsRes.data || []).map((it) => ({
    ...it,
    splits: isSplitReconCategory(it?.category) ? (splitsRes.byItemId.get(it.id) || []) : [],
  }));

  const { periodRow, updatedUnreconItems, plAdjustmentRows } = recomputeReconPeriodSummaryFromItems_({
    period,
    items: itemsWithSplits,
  });
  const nowIso = new Date().toISOString();

  const { error: pErr } = await supabase
    .from("bank_recon_periods")
    .update({
      actuals_summary: periodRow.actuals_summary,
      pl_adds_json: periodRow.pl_adds_json,
      period_frame: periodRow.period_frame,
      row_count: periodRow.row_count,
      updated_at: nowIso,
    })
    .eq("id", period.id);
  if (pErr) throw new Error(`bank_recon_periods update failed: ${pErr.message}`);

  if (Array.isArray(updatedUnreconItems) && updatedUnreconItems.length > 0) {
    for (const u of updatedUnreconItems) {
      if (!u?.id) continue;
      const { error: uErr } = await supabase
        .from("bank_recon_items")
        .update({ cp_flag_value: u.cp_flag_value, raw_cp: u.raw_cp, updated_at: nowIso })
        .eq("id", u.id)
        .eq("client_id", ctx.clientId);
      if (uErr) throw new Error(`bank_recon_items cp_flag update failed: ${uErr.message}`);
    }
  }

  if (refreshPlAdds && Array.isArray(plAdjustmentRows)) {
    const { error: delAdjErr } = await supabase
      .from("pulse_pl_adjustments")
      .delete()
      .eq("client_id", ctx.clientId)
      .eq("month_key", monthKey4);
    if (delAdjErr) {
      throw new Error(`pulse_pl_adjustments delete failed: ${delAdjErr.message}`);
    }
    if (plAdjustmentRows.length > 0) {
      for (let i = 0; i < plAdjustmentRows.length; i += 200) {
        const { error: insAdjErr } = await supabase
          .from("pulse_pl_adjustments")
          .insert(plAdjustmentRows.slice(i, i + 200));
        if (insAdjErr) {
          throw new Error(`pulse_pl_adjustments insert failed: ${insAdjErr.message}`);
        }
      }
    }
  }

  if (isReconPeriodComplete(periodRow)) {
    await refreshClientReconLearningMap(ctx, { invalidateCache: false }).catch(() => {});
  }
  invalidateClientRelationalReconCache(ctx.clientName);
  invalidateMasterEngineCache(ctx.clientName, "recon", refreshPlAdds ? [monthKey4, "PLAdds"] : [monthKey4]);
  await import("./bankReconciliationStatusService.js")
    .then(({ invalidateBankReconStatusCache }) => invalidateBankReconStatusCache(ctx.clientName))
    .catch(() => {});
  await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId, ["cash", "views"]).catch(() => {});
  return periodRow;
}

/**
 * Inserts or updates a `pulse_bank_recon_rules` row, optionally applying it
 * immediately to matching rows in `applyToMonthKey`.
 *
 * @param {any} supabase
 * @param {{ clientId: string, clientName: string, clientSheetId?: string, masterSheetId?: string }} ctx
 * @param {any} rulePayload
 * @param {{ userEmail?: string, applyToMonthKey?: string }} [opts]
 * @returns {Promise<{ rule: any, appliedCount: number }>}
 */
export async function saveBankReconRule(
  supabase,
  ctx,
  rulePayload,
  { userEmail = "", applyToMonthKey = "" } = {}
) {
  if (!supabase || !ctx?.clientId) throw new Error("Client context is required.");
  const schema = await checkBankReconRulesAndSplitsSchemaStatus({ supabase, forceRefresh: true });
  if (!schema.rulesTableReady) {
    throw new Error("Bank reconciliation rules schema is not yet available.");
  }

  const ruleId = String(rulePayload?.id || "").trim();
  const ruleName = String(sanitizeFormulaInput(String(rulePayload?.rule_name ?? rulePayload?.ruleName ?? "").trim().slice(0, 120)));
  if (!ruleName) throw new Error("Rule name is required.");

  const rawPriority = parseInt(String(rulePayload?.priority ?? 100), 10);
  const priority = Number.isFinite(rawPriority) ? Math.max(1, Math.min(9999, rawPriority)) : 100;
  const isActive = rulePayload?.is_active !== undefined ? Boolean(rulePayload.is_active) : rulePayload?.isActive !== false;
  const direction = String(rulePayload?.direction || "any").trim().toLowerCase();
  if (!VALID_DIR_SET.has(direction)) throw new Error("Invalid rule direction.");

  const payeeMatchMode = String(rulePayload?.payee_match_mode ?? rulePayload?.payeeMatchMode ?? "contains").trim().toLowerCase();
  if (!VALID_PAYEE_MODE_SET.has(payeeMatchMode)) throw new Error("Invalid payee match mode.");

  const refMatchMode = String(rulePayload?.reference_match_mode ?? rulePayload?.referenceMatchMode ?? "any").trim().toLowerCase();
  if (!VALID_REF_MODE_SET.has(refMatchMode)) throw new Error("Invalid reference match mode.");

  const actionMode = String(rulePayload?.action_mode ?? rulePayload?.actionMode ?? "single").trim().toLowerCase();
  if (!VALID_ACTION_MODE_SET.has(actionMode)) throw new Error("Invalid rule action mode.");

  const targetCashCat = String(rulePayload?.target_cash_category ?? rulePayload?.targetCashCategory ?? "").trim();
  const targetPlCat = String(sanitizeFormulaInput(String(rulePayload?.target_pl_category ?? rulePayload?.targetPlCategory ?? "").trim().slice(0, 160)));
  const rawVat = String(rulePayload?.target_vat_applies ?? rulePayload?.targetVatApplies ?? "").trim().toLowerCase();
  const targetVat = rawVat === "yes" ? "Yes" : rawVat === "no" ? "No" : "";
  const splitTemplate =
    actionMode === "split"
      ? sanitizeSplitTemplate_(rulePayload?.split_template ?? rulePayload?.splitTemplate ?? [])
      : [];

  if (actionMode === "single" && (!targetCashCat || !VALID_CAT_SET.has(targetCashCat))) {
    throw new Error("Choose a valid target category.");
  }

  const accountNameMatch = String(sanitizeFormulaInput(String(rulePayload?.account_name_match ?? rulePayload?.accountNameMatch ?? "").trim().slice(0, 160)));
  const payeePattern = String(sanitizeFormulaInput(String(rulePayload?.payee_pattern ?? rulePayload?.payeePattern ?? "").trim().slice(0, 200)));
  const refPattern = String(sanitizeFormulaInput(String(rulePayload?.reference_pattern ?? rulePayload?.referencePattern ?? "").trim().slice(0, 200)));
  const particularsPattern = String(sanitizeFormulaInput(String(rulePayload?.particulars_pattern ?? rulePayload?.particularsPattern ?? "").trim().slice(0, 200)));
  const amountMin = sanitizeOptionalNum_(rulePayload?.amount_min ?? rulePayload?.amountMin);
  const amountMax = sanitizeOptionalNum_(rulePayload?.amount_max ?? rulePayload?.amountMax);
  const dayMin = sanitizeOptionalDay_(rulePayload?.day_of_month_min ?? rulePayload?.dayOfMonthMin);
  const dayMax = sanitizeOptionalDay_(rulePayload?.day_of_month_max ?? rulePayload?.dayOfMonthMax);

  const isHmrcRef = refMatchMode === "hmrc_vat" || refMatchMode === "hmrc_paye" || refMatchMode === "hmrc_corp_tax";
  const hasCriterion = Boolean(
    direction !== "any" ||
      accountNameMatch ||
      (payeeMatchMode !== "any" && payeePattern) ||
      isHmrcRef ||
      (refMatchMode !== "any" && refPattern) ||
      particularsPattern ||
      amountMin !== null ||
      amountMax !== null ||
      dayMin !== null ||
      dayMax !== null
  );
  if (!hasCriterion) {
    throw new Error("Add at least one matching condition (payee, reference, description, account, direction, amount, or day).");
  }

  if (!ruleId) {
    const existing = await listBankReconRules(supabase, ctx.clientId);
    if (existing.length >= MAX_RULES_PER_CLIENT) {
      throw new Error(`Maximum of ${MAX_RULES_PER_CLIENT} rules reached for this client.`);
    }
  }

  const nowIso = new Date().toISOString();
  const row = {
    client_id: ctx.clientId,
    client_name: ctx.clientName,
    rule_name: ruleName,
    priority,
    is_active: isActive,
    direction,
    account_name_match: accountNameMatch,
    payee_match_mode: payeeMatchMode,
    payee_pattern: payeePattern,
    reference_match_mode: refMatchMode,
    reference_pattern: refPattern,
    particulars_pattern: particularsPattern,
    amount_min: amountMin,
    amount_max: amountMax,
    day_of_month_min: dayMin,
    day_of_month_max: dayMax,
    action_mode: actionMode,
    target_cash_category: actionMode === "single" ? targetCashCat : "",
    target_pl_category: actionMode === "single" ? targetPlCat : "",
    target_vat_applies: actionMode === "single" ? targetVat : "",
    split_template: splitTemplate,
    updated_at: nowIso,
  };

  let savedRule = null;
  if (ruleId) {
    const { data, error } = await supabase
      .from("pulse_bank_recon_rules")
      .update(row)
      .eq("id", ruleId)
      .eq("client_id", ctx.clientId)
      .select("*")
      .single();
    if (error) throw new Error(`Failed updating bank recon rule: ${error.message}`);
    savedRule = data;
  } else {
    const { data, error } = await supabase
      .from("pulse_bank_recon_rules")
      .insert({ ...row, created_by: String(userEmail || "").slice(0, 160), created_at: nowIso })
      .select("*")
      .single();
    if (error) throw new Error(`Failed creating bank recon rule: ${error.message}`);
    savedRule = data;
  }

  let appliedCount = 0;
  const cleanMonth = normalizeReconMonthKey4(applyToMonthKey);
  if (cleanMonth && savedRule?.is_active !== false) {
    appliedCount = await applyBankReconRuleToMonth(supabase, ctx, savedRule, cleanMonth);
  } else {
    const { invalidateClientRelationalReconCache } = await import("./relationalReconService.js");
    invalidateClientRelationalReconCache(ctx.clientName);
  }

  return { rule: savedRule, appliedCount };
}

/**
 * Applies a single rule across matching `bank_recon_items` for a month.
 * @param {any} supabase
 * @param {{ clientId: string, clientName: string, clientSheetId?: string, masterSheetId?: string }} ctx
 * @param {any} rule
 * @param {string} monthKeyInput
 * @returns {Promise<number>}
 */
export async function applyBankReconRuleToMonth(supabase, ctx, rule, monthKeyInput) {
  const cleanMonth = normalizeReconMonthKey4(monthKeyInput);
  if (!supabase || !ctx?.clientId || !rule || !cleanMonth) return 0;

  const { data: periodRow } = await supabase
    .from("bank_recon_periods")
    .select("accounting_platform, platform_tag, raw_da1")
    .eq("client_id", ctx.clientId)
    .eq("month_key", cleanMonth)
    .maybeSingle();
  const isQbPeriod = /quick/i.test(String(periodRow?.platform_tag || periodRow?.raw_da1 || periodRow?.accounting_platform || ""));

  const { data: items, error } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("bank_recon_items")
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("month_key", cleanMonth)
      .in("item_type", ["reconciled", "unreconciled"])
      .order("row_index", { ascending: true })
      .range(from, to)
  );
  if (error || !Array.isArray(items) || items.length === 0) return 0;

  const schema = await checkBankReconRulesAndSplitsSchemaStatus({ supabase });
  const nowIso = new Date().toISOString();
  let appliedCount = 0;
  let touchedUnrecon = false;

  for (const item of items) {
    if (item.is_non_cash || item.metadata?.isNonCash) continue;
    const evalTx = buildRuleEvalTx_(item, isQbPeriod);
    if (!matchesBankReconRule(evalTx, rule)) continue;

    if (rule.action_mode === "split" && schema.splitsTableReady) {
      const signed = getReconItemSignedGross(item, isQbPeriod);
      const expanded = expandSplitTemplateForSignedAmount(signed, rule.split_template || []);
      if (!expanded || expanded.length === 0) continue;
      if (expanded.length === 1) {
        const singleLeg = expanded[0];
        const nextRaw = Array.isArray(item.raw_row) && item.raw_row.length > 0 ? [...item.raw_row] : null;
        if (nextRaw) {
          const colIdx = item.item_type === "unreconciled" ? 9 : 16;
          while (nextRaw.length <= colIdx) nextRaw.push("");
          nextRaw[colIdx] = singleLeg.cash_category;
          if (item.item_type === "unreconciled" && singleLeg.vat_applies) {
            while (nextRaw.length <= 10) nextRaw.push("");
            nextRaw[10] = singleLeg.vat_applies;
          }
        }
        const { error: delOldErr } = await supabase
          .from("pulse_bank_recon_item_splits")
          .delete()
          .eq("client_id", ctx.clientId)
          .eq("bank_recon_item_id", item.id);
        if (delOldErr) throw new Error(`Failed clearing old splits: ${delOldErr.message}`);
        const { error: updSingleErr } = await supabase
          .from("bank_recon_items")
          .update({
            category: singleLeg.cash_category,
            ...(singleLeg.pl_category ? { pl_category: singleLeg.pl_category } : {}),
            ...(item.item_type === "unreconciled" && singleLeg.vat_applies ? { vat_applies: singleLeg.vat_applies } : {}),
            ...(nextRaw ? { raw_row: nextRaw } : {}),
            updated_at: nowIso,
          })
          .eq("id", item.id)
          .eq("client_id", ctx.clientId);
        if (updSingleErr) throw new Error(`Failed applying collapsed single-leg rule: ${updSingleErr.message}`);
        if (item.item_type === "unreconciled") touchedUnrecon = true;
        appliedCount += 1;
        continue;
      }
      let validatedLegs;
      try {
        validatedLegs = validateAndNormalizeItemSplits(signed, expanded, DEFAULT_VALID_RECON_CATEGORIES);
      } catch {
        continue;
      }
      const { data: prevSplits } = await fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_bank_recon_item_splits")
          .select("client_id, client_name, bank_recon_item_id, month_key, split_index, cash_category, pl_category, vat_applies, net_amount, vat_amount, gross_amount, note, updated_at")
          .eq("client_id", ctx.clientId)
          .eq("bank_recon_item_id", item.id)
          .order("split_index", { ascending: true })
          .range(from, to)
      );
      const { error: delErr } = await supabase
        .from("pulse_bank_recon_item_splits")
        .delete()
        .eq("client_id", ctx.clientId)
        .eq("bank_recon_item_id", item.id);
      if (delErr) throw new Error(`Failed clearing old splits: ${delErr.message}`);
      const insertRows = validatedLegs.map((leg) => ({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        bank_recon_item_id: item.id,
        month_key: cleanMonth,
        split_index: leg.split_index,
        cash_category: leg.cash_category,
        pl_category: leg.pl_category,
        vat_applies: leg.vat_applies,
        net_amount: leg.net_amount,
        vat_amount: leg.vat_amount,
        gross_amount: leg.gross_amount,
        note: leg.note,
        updated_at: nowIso,
      }));
      const restorePrevRuleSplits_ = async () => {
        try {
          const { error: rbDelErr } = await supabase
            .from("pulse_bank_recon_item_splits")
            .delete()
            .eq("client_id", ctx.clientId)
            .eq("bank_recon_item_id", item.id);
          if (rbDelErr) console.warn("[bankReconRulesAndSplitsService] rule rollback delete warning:", rbDelErr.message);
        } catch (rbDelEx) {
          console.warn("[bankReconRulesAndSplitsService] rule rollback delete error:", rbDelEx?.message || rbDelEx);
        }
        if (Array.isArray(prevSplits) && prevSplits.length > 0) {
          try {
            const { error: rbInsErr } = await supabase
              .from("pulse_bank_recon_item_splits")
              .insert(prevSplits);
            if (rbInsErr) console.warn("[bankReconRulesAndSplitsService] rule rollback insert warning:", rbInsErr.message);
          } catch (rbInsEx) {
            console.warn("[bankReconRulesAndSplitsService] rule rollback insert error:", rbInsEx?.message || rbInsEx);
          }
        }
      };
      const { error: insErr } = await supabase.from("pulse_bank_recon_item_splits").insert(insertRows);
      if (insErr) {
        await restorePrevRuleSplits_();
        throw new Error(`Failed applying split rule: ${insErr.message}`);
      }

      const nextRaw = Array.isArray(item.raw_row) && item.raw_row.length > 0 ? [...item.raw_row] : null;
      if (nextRaw) {
        const colIdx = item.item_type === "unreconciled" ? 9 : 16;
        while (nextRaw.length <= colIdx) nextRaw.push("");
        nextRaw[colIdx] = SPLIT_RECON_CATEGORY;
      }
      const { error: updErr } = await supabase
        .from("bank_recon_items")
        .update({ category: SPLIT_RECON_CATEGORY, ...(nextRaw ? { raw_row: nextRaw } : {}), updated_at: nowIso })
        .eq("id", item.id)
        .eq("client_id", ctx.clientId);
      if (updErr) {
        await restorePrevRuleSplits_();
        throw new Error(`Failed updating split parent item: ${updErr.message}`);
      }
      if (item.item_type === "unreconciled") touchedUnrecon = true;
      appliedCount += 1;
    } else if (rule.action_mode === "single" && rule.target_cash_category) {
      if (schema.splitsTableReady && isSplitReconCategory(item.category)) {
        const { error: delSplitErr } = await supabase
          .from("pulse_bank_recon_item_splits")
          .delete()
          .eq("client_id", ctx.clientId)
          .eq("bank_recon_item_id", item.id);
        if (delSplitErr) throw new Error(`Failed clearing prior splits: ${delSplitErr.message}`);
      }
      const nextCat =
        item.item_type === "unreconciled" && rule.target_cash_category === "Outgoings" && rule.target_pl_category
          ? rule.target_pl_category
          : rule.target_cash_category;
      const nextVat = item.item_type === "unreconciled" && rule.target_vat_applies ? rule.target_vat_applies : item.vat_applies;
      const nextRaw = Array.isArray(item.raw_row) && item.raw_row.length > 0 ? [...item.raw_row] : null;
      if (nextRaw) {
        const colIdx = item.item_type === "unreconciled" ? 9 : 16;
        while (nextRaw.length <= colIdx) nextRaw.push("");
        nextRaw[colIdx] = nextCat;
        if (item.item_type === "unreconciled" && rule.target_vat_applies) {
          while (nextRaw.length <= 10) nextRaw.push("");
          nextRaw[10] = nextVat;
        }
      }
      const { error: updErr } = await supabase
        .from("bank_recon_items")
        .update({
          category: nextCat,
          ...(item.item_type === "unreconciled" && rule.target_pl_category ? { pl_category: rule.target_pl_category } : {}),
          ...(item.item_type === "unreconciled" ? { vat_applies: nextVat || "No" } : {}),
          ...(nextRaw ? { raw_row: nextRaw } : {}),
          updated_at: nowIso,
        })
        .eq("id", item.id)
        .eq("client_id", ctx.clientId);
      if (updErr) throw new Error(`Failed updating item from rule: ${updErr.message}`);
      if (item.item_type === "unreconciled") touchedUnrecon = true;
      appliedCount += 1;
    }
  }

  if (appliedCount > 0) {
    const { error: statErr } = await supabase
      .from("pulse_bank_recon_rules")
      .update({
        times_matched: (Number(rule.times_matched) || 0) + appliedCount,
        last_matched_at: nowIso,
        updated_at: nowIso,
      })
      .eq("id", rule.id)
      .eq("client_id", ctx.clientId);
    if (statErr) {
      console.warn("[bankReconRulesAndSplitsService] rule counter update warning:", statErr.message);
    }
    await recomputeAndPersistPeriodSummary_(supabase, ctx, cleanMonth, { refreshPlAdds: touchedUnrecon });
  }

  return appliedCount;
}

/**
 * Deletes a rule scoped strictly by `client_id`.
 * @param {any} supabase
 * @param {string} clientId
 * @param {string} ruleId
 * @param {{ clientName?: string }} [opts]
 */
export async function deleteBankReconRule(supabase, clientId, ruleId, { clientName = "" } = {}) {
  if (!supabase || !clientId || !ruleId) throw new Error("Rule ID and client context are required.");
  const { error } = await supabase
    .from("pulse_bank_recon_rules")
    .delete()
    .eq("client_id", clientId)
    .eq("id", ruleId);
  if (error) throw new Error(`Failed deleting bank recon rule: ${error.message}`);
  if (clientName) {
    const { invalidateClientRelationalReconCache } = await import("./relationalReconService.js");
    invalidateClientRelationalReconCache(clientName);
  }
  return { deleted: true };
}

function matchesExpectedTx_(item, expectedTx, isQbPeriod) {
  if (!item || !expectedTx || typeof expectedTx !== "object") return true;
  const expPayee = String(expectedTx.payee || "").trim().toLowerCase();
  const itPayee = String(item.payee || "").trim().toLowerCase();
  if (expPayee && itPayee && expPayee !== itPayee) return false;
  const expOut = Math.abs(Number(String(expectedTx.outAmount ?? "").replace(/[£$€,\s]/g, "")) || 0);
  const expIn = Math.abs(Number(String(expectedTx.inAmount ?? "").replace(/[£$€,\s]/g, "")) || 0);
  const expGross = expOut > 0 ? -expOut : expIn;
  if (Math.abs(expGross) >= 0.005) {
    const itGross = getReconItemSignedGross(item, isQbPeriod);
    if (Math.abs(itGross - expGross) > 0.02) return false;
  }
  return true;
}

/**
 * Saves `1:N` split allocations on a reconciled or unreconciled `bank_recon_items` row.
 * @param {any} supabase
 * @param {{ clientId: string, clientName: string, clientSheetId?: string, masterSheetId?: string }} ctx
 * @param {{ monthKey: string, itemType?: string, bankReconItemId?: string, rowNum?: number | null, splits?: any[], expectedTx?: any }} payload
 */
export async function saveBankReconItemSplits(
  supabase,
  ctx,
  { monthKey, itemType = "reconciled", bankReconItemId = "", rowNum = null, splits = [], expectedTx = null }
) {
  if (!supabase || !ctx?.clientId) throw new Error("Client context is required.");
  const schema = await checkBankReconRulesAndSplitsSchemaStatus({ supabase, forceRefresh: true });
  if (!schema.splitsTableReady) {
    throw new Error("Transaction splits schema is not yet available.");
  }

  const cleanMonth = normalizeReconMonthKey4(monthKey);
  if (!cleanMonth) throw new Error("Invalid month key.");
  const cleanType = itemType === "unreconciled" ? "unreconciled" : "reconciled";

  const { data: periodRow } = await supabase
    .from("bank_recon_periods")
    .select("accounting_platform, platform_tag, raw_da1")
    .eq("client_id", ctx.clientId)
    .eq("month_key", cleanMonth)
    .maybeSingle();
  const isQbPeriod = /quick/i.test(String(periodRow?.platform_tag || periodRow?.raw_da1 || periodRow?.accounting_platform || ""));

  let targetItem = null;
  if (bankReconItemId) {
    const { data, error } = await supabase
      .from("bank_recon_items")
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("id", bankReconItemId)
      .maybeSingle();
    if (error) throw new Error(`Failed loading bank transaction: ${error.message}`);
    if (data && (!expectedTx || matchesExpectedTx_(data, expectedTx, isQbPeriod))) {
      targetItem = data;
    }
  }
  if (!targetItem && Number.isInteger(Number(rowNum)) && Number(rowNum) >= 3) {
    const { data, error } = await supabase
      .from("bank_recon_items")
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("month_key", cleanMonth)
      .eq("item_type", cleanType)
      .eq("row_index", Number(rowNum))
      .maybeSingle();
    if (error) throw new Error(`Failed loading bank transaction by row: ${error.message}`);
    if (data && (!expectedTx || matchesExpectedTx_(data, expectedTx, isQbPeriod))) {
      targetItem = data;
    }
  }
  if (!targetItem && expectedTx) {
    const { data: candidates } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("bank_recon_items")
        .select("*")
        .eq("client_id", ctx.clientId)
        .eq("month_key", cleanMonth)
        .eq("item_type", cleanType)
        .order("row_index", { ascending: true })
        .range(from, to)
    );
    const matching = (Array.isArray(candidates) ? candidates : []).filter((c) => matchesExpectedTx_(c, expectedTx, isQbPeriod));
    if (matching.length === 1) {
      targetItem = matching[0];
    } else if (matching.length > 1) {
      const targetRow = Number.isInteger(Number(rowNum)) ? Number(rowNum) : 0;
      targetItem = [...matching].sort(
        (a, b) => Math.abs((Number(a.row_index) || 0) - targetRow) - Math.abs((Number(b.row_index) || 0) - targetRow)
      )[0];
    }
  }
  if (!targetItem) {
    throw new Error("Bank transaction could not be found. Please refresh and try again.");
  }

  const parentSignedGross = getReconItemSignedGross(targetItem, isQbPeriod);
  const normalizedLegs = validateAndNormalizeItemSplits(parentSignedGross, splits, DEFAULT_VALID_RECON_CATEGORIES);
  const nowIso = new Date().toISOString();

  const { data: prevItemSplits } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_bank_recon_item_splits")
      .select("client_id, client_name, bank_recon_item_id, month_key, split_index, cash_category, pl_category, vat_applies, net_amount, vat_amount, gross_amount, note, updated_at")
      .eq("client_id", ctx.clientId)
      .eq("bank_recon_item_id", targetItem.id)
      .order("split_index", { ascending: true })
      .range(from, to)
  );
  const { error: delErr } = await supabase
    .from("pulse_bank_recon_item_splits")
    .delete()
    .eq("client_id", ctx.clientId)
    .eq("bank_recon_item_id", targetItem.id);
  if (delErr) throw new Error(`Failed replacing existing splits: ${delErr.message}`);

  const restorePrevItemSplits_ = async () => {
    try {
      const { error: rbDelErr } = await supabase
        .from("pulse_bank_recon_item_splits")
        .delete()
        .eq("client_id", ctx.clientId)
        .eq("bank_recon_item_id", targetItem.id);
      if (rbDelErr) console.warn("[bankReconRulesAndSplitsService] split rollback delete warning:", rbDelErr.message);
    } catch (rbDelEx) {
      console.warn("[bankReconRulesAndSplitsService] split rollback delete error:", rbDelEx?.message || rbDelEx);
    }
    if (Array.isArray(prevItemSplits) && prevItemSplits.length > 0) {
      try {
        const { error: rbInsErr } = await supabase
          .from("pulse_bank_recon_item_splits")
          .insert(prevItemSplits);
        if (rbInsErr) console.warn("[bankReconRulesAndSplitsService] split rollback insert warning:", rbInsErr.message);
      } catch (rbInsEx) {
        console.warn("[bankReconRulesAndSplitsService] split rollback insert error:", rbInsEx?.message || rbInsEx);
      }
    }
  };

  const insertRows = normalizedLegs.map((leg) => ({
    client_id: ctx.clientId,
    client_name: ctx.clientName,
    bank_recon_item_id: targetItem.id,
    month_key: targetItem.month_key || cleanMonth,
    split_index: leg.split_index,
    cash_category: leg.cash_category,
    pl_category: String(sanitizeFormulaInput(leg.pl_category || "")),
    vat_applies: leg.vat_applies,
    net_amount: leg.net_amount,
    vat_amount: leg.vat_amount,
    gross_amount: leg.gross_amount,
    note: String(sanitizeFormulaInput(leg.note || "")),
    updated_at: nowIso,
  }));

  const { data: insertedSplits, error: insErr } = await supabase
    .from("pulse_bank_recon_item_splits")
    .insert(insertRows)
    .select("*");
  if (insErr) {
    await restorePrevItemSplits_();
    throw new Error(`Failed saving split lines: ${insErr.message}`);
  }

  const nextRaw = Array.isArray(targetItem.raw_row) && targetItem.raw_row.length > 0 ? [...targetItem.raw_row] : null;
  if (nextRaw) {
    const colIdx = targetItem.item_type === "unreconciled" ? 9 : 16;
    while (nextRaw.length <= colIdx) nextRaw.push("");
    nextRaw[colIdx] = SPLIT_RECON_CATEGORY;
  }
  const { error: updItemErr } = await supabase
    .from("bank_recon_items")
    .update({
      category: SPLIT_RECON_CATEGORY,
      ...(nextRaw ? { raw_row: nextRaw } : {}),
      updated_at: nowIso,
    })
    .eq("id", targetItem.id)
    .eq("client_id", ctx.clientId);
  if (updItemErr) {
    await restorePrevItemSplits_();
    throw new Error(`Failed marking parent transaction as split: ${updItemErr.message}`);
  }

  await recomputeAndPersistPeriodSummary_(supabase, ctx, targetItem.month_key || cleanMonth, {
    refreshPlAdds: targetItem.item_type === "unreconciled",
  });

  return {
    bankReconItemId: targetItem.id,
    splits: insertedSplits || insertRows,
    parentSignedGross,
  };
}

/**
 * Clears all split allocations from a transaction and restores a single category.
 * @param {any} supabase
 * @param {{ clientId: string, clientName: string, clientSheetId?: string, masterSheetId?: string }} ctx
 * @param {{ monthKey: string, itemType?: string, bankReconItemId?: string, rowNum?: number | null, fallbackCategory?: string, expectedTx?: any }} payload
 */
export async function clearBankReconItemSplits(
  supabase,
  ctx,
  { monthKey, itemType = "reconciled", bankReconItemId = "", rowNum = null, fallbackCategory = "", expectedTx = null }
) {
  if (!supabase || !ctx?.clientId) {
    throw new Error("Client context is required.");
  }
  const cleanMonth = normalizeReconMonthKey4(monthKey);
  const cleanType = itemType === "unreconciled" ? "unreconciled" : "reconciled";
  const schema = await checkBankReconRulesAndSplitsSchemaStatus({ supabase });
  const { data: periodRow } = await supabase
    .from("bank_recon_periods")
    .select("accounting_platform, platform_tag, raw_da1")
    .eq("client_id", ctx.clientId)
    .eq("month_key", cleanMonth)
    .maybeSingle();
  const isQbPeriod = /quick/i.test(String(periodRow?.platform_tag || periodRow?.raw_da1 || periodRow?.accounting_platform || ""));
  let targetItem = null;
  if (bankReconItemId) {
    const { data, error: itemErr } = await supabase
      .from("bank_recon_items")
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("id", bankReconItemId)
      .maybeSingle();
    if (itemErr) throw new Error(`Failed loading bank transaction: ${itemErr.message}`);
    if (data && (!expectedTx || matchesExpectedTx_(data, expectedTx, isQbPeriod))) {
      targetItem = data;
    }
  }
  if (!targetItem && cleanMonth && Number.isInteger(Number(rowNum)) && Number(rowNum) >= 3) {
    const { data } = await supabase
      .from("bank_recon_items")
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("month_key", cleanMonth)
      .eq("item_type", cleanType)
      .eq("row_index", Number(rowNum))
      .maybeSingle();
    if (data && (!expectedTx || matchesExpectedTx_(data, expectedTx, isQbPeriod))) targetItem = data;
  }
  if (!targetItem && cleanMonth && expectedTx) {
    const { data: candidates } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("bank_recon_items")
        .select("*")
        .eq("client_id", ctx.clientId)
        .eq("month_key", cleanMonth)
        .eq("item_type", cleanType)
        .order("row_index", { ascending: true })
        .range(from, to)
    );
    const matching = (Array.isArray(candidates) ? candidates : []).filter((c) => matchesExpectedTx_(c, expectedTx, isQbPeriod));
    if (matching.length === 1) {
      targetItem = matching[0];
    } else if (matching.length > 1) {
      const targetRow = Number.isInteger(Number(rowNum)) ? Number(rowNum) : 0;
      targetItem = [...matching].sort(
        (a, b) => Math.abs((Number(a.row_index) || 0) - targetRow) - Math.abs((Number(b.row_index) || 0) - targetRow)
      )[0];
    }
  }
  if (!targetItem) throw new Error("Bank transaction not found.");

  if (schema.splitsTableReady) {
    const { error: delErr } = await supabase
      .from("pulse_bank_recon_item_splits")
      .delete()
      .eq("client_id", ctx.clientId)
      .eq("bank_recon_item_id", targetItem.id);
    if (delErr) throw new Error(`Failed clearing split lines: ${delErr.message}`);
  }

  const signed = getReconItemSignedGross(targetItem, isQbPeriod);
  const safeFallback =
    fallbackCategory && VALID_CAT_SET.has(fallbackCategory)
      ? fallbackCategory
      : signed > 0
        ? "Revenue"
        : "Outgoings";
  const nowIso = new Date().toISOString();
  const nextRaw = Array.isArray(targetItem.raw_row) && targetItem.raw_row.length > 0 ? [...targetItem.raw_row] : null;
  if (nextRaw) {
    const colIdx = targetItem.item_type === "unreconciled" ? 9 : 16;
    while (nextRaw.length <= colIdx) nextRaw.push("");
    nextRaw[colIdx] = safeFallback;
  }
  const { error: updErr } = await supabase
    .from("bank_recon_items")
    .update({
      category: safeFallback,
      ...(nextRaw ? { raw_row: nextRaw } : {}),
      updated_at: nowIso,
    })
    .eq("id", targetItem.id)
    .eq("client_id", ctx.clientId);
  if (updErr) throw new Error(`Failed restoring transaction category: ${updErr.message}`);

  const resolvedMonth = targetItem.month_key || normalizeReconMonthKey4(monthKey);
  if (resolvedMonth) {
    await recomputeAndPersistPeriodSummary_(supabase, ctx, resolvedMonth, {
      refreshPlAdds: targetItem.item_type === "unreconciled",
    });
  }
  return { cleared: true, category: safeFallback, bankReconItemId: targetItem.id };
}

function buildSplitSignature_(itemOrTx, isQbPeriod = false) {
  const raw = Array.isArray(itemOrTx?.raw_row) ? itemOrTx.raw_row : [];
  const payee = normalizeCompactEntityKey(itemOrTx?.payee || raw[3] || itemOrTx?.particulars || raw[4] || "");
  const ref = String(itemOrTx?.reference || raw[6] || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20);
  const signed =
    itemOrTx?.out_amount !== undefined || itemOrTx?.in_amount !== undefined
      ? getReconItemSignedGross(itemOrTx, isQbPeriod)
      : round2(Math.abs(parseMoneySafe(itemOrTx?.inAmount)) - Math.abs(parseMoneySafe(itemOrTx?.outAmount)));
  return `${payee}::${Math.round(signed * 100)}::${ref}`;
}

/**
 * Re-binds existing split legs (or persists newly auto-split legs from rules)
 * after `syncReconBankTransactionsDirect` / `syncReconUnreconciledItemsDirect`
 * rewrites `bank_recon_items`.
 *
 * @param {any} supabase
 * @param {{ clientId: string, clientName: string, clientSheetId?: string, masterSheetId?: string }} ctx
 * @param {{ monthKey: string, itemType: "reconciled" | "unreconciled", incomingPayloads?: any[], previousItemsWithSplits?: any[] }} params
 */
export async function reconcileMonthBankReconSplitsAfterItemSync(
  supabase,
  ctx,
  { monthKey, itemType, incomingPayloads = [], previousItemsWithSplits = [] }
) {
  const cleanMonth = normalizeReconMonthKey4(monthKey);
  if (!supabase || !ctx?.clientId || !cleanMonth) return { reboundCount: 0 };
  const schema = await checkBankReconRulesAndSplitsSchemaStatus({ supabase });
  if (!schema.splitsTableReady) return { reboundCount: 0 };

  const { data: currentItems, error } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("bank_recon_items")
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("month_key", cleanMonth)
      .eq("item_type", itemType)
      .order("row_index", { ascending: true })
      .range(from, to)
  );
  if (error || !Array.isArray(currentItems) || currentItems.length === 0) return { reboundCount: 0, deletedCount: 0 };

  const currentItemIds = currentItems.map((it) => it.id).filter(Boolean);
  const existingSplitItemIdSet = new Set();
  for (let i = 0; i < currentItemIds.length; i += 200) {
    const chunk = currentItemIds.slice(i, i + 200);
    const { data: spRows } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_bank_recon_item_splits")
        .select("bank_recon_item_id")
        .eq("client_id", ctx.clientId)
        .in("bank_recon_item_id", chunk)
        .order("id", { ascending: true })
        .range(from, to)
    );
    for (const sr of spRows || []) {
      if (sr?.bank_recon_item_id) existingSplitItemIdSet.add(sr.bank_recon_item_id);
    }
  }

  const hasIncomingSplits = (incomingPayloads || []).some(
    (p) => Array.isArray(p?.splits) && p.splits.length >= 2
  );
  const hasPrevSplits = (previousItemsWithSplits || []).some(
    (p) => Array.isArray(p?.splits) && p.splits.length >= 2
  );
  if (!hasIncomingSplits && !hasPrevSplits && existingSplitItemIdSet.size === 0) {
    return { reboundCount: 0, deletedCount: 0 };
  }

  const { data: periodRow } = await supabase
    .from("bank_recon_periods")
    .select("accounting_platform, platform_tag, raw_da1")
    .eq("client_id", ctx.clientId)
    .eq("month_key", cleanMonth)
    .maybeSingle();
  const isQbPeriod = /quick/i.test(String(periodRow?.platform_tag || periodRow?.raw_da1 || periodRow?.accounting_platform || ""));

  const prevSplitsBySig = new Map();
  for (const prev of previousItemsWithSplits || []) {
    if (!Array.isArray(prev?.splits) || prev.splits.length < 2) continue;
    const sig = buildSplitSignature_(prev, isQbPeriod);
    if (!prevSplitsBySig.has(sig)) prevSplitsBySig.set(sig, []);
    prevSplitsBySig.get(sig).push(prev.splits);
  }

  const startRow = itemType === "unreconciled" ? 4 : 3;
  const nowIso = new Date().toISOString();
  let reboundCount = 0;
  let deletedCount = 0;

  for (const item of currentItems) {
    const idx = Number(item.row_index) - startRow;
    const payload = idx >= 0 && idx < incomingPayloads.length ? incomingPayloads[idx] : null;
    let targetSplits = null;

    if (payload && Array.isArray(payload.splits) && payload.splits.length >= 2 && isSplitReconCategory(payload.category || item.category)) {
      targetSplits = payload.splits;
    } else if (isSplitReconCategory(item.category)) {
      const sig = buildSplitSignature_(item, isQbPeriod);
      const q = prevSplitsBySig.get(sig);
      if (q && q.length > 0) targetSplits = q.shift();
    }

    if (!targetSplits) {
      if (existingSplitItemIdSet.has(item.id) && !isSplitReconCategory(item.category)) {
        const { error: cleanErr } = await supabase
          .from("pulse_bank_recon_item_splits")
          .delete()
          .eq("client_id", ctx.clientId)
          .eq("bank_recon_item_id", item.id);
        if (!cleanErr) deletedCount += 1;
      }
      continue;
    }
    const parentGross = getReconItemSignedGross(item, isQbPeriod);
    let normalized;
    try {
      normalized = validateAndNormalizeItemSplits(parentGross, targetSplits, DEFAULT_VALID_RECON_CATEGORIES);
    } catch {
      const nonZeroLegs = (Array.isArray(targetSplits) ? targetSplits : []).filter(
        (l) => Math.abs(Number(l?.gross_amount ?? l?.grossAmount ?? l?.amount) || 0) >= 0.005
      );
      if (nonZeroLegs.length >= 2) {
        try {
          normalized = validateAndNormalizeItemSplits(parentGross, nonZeroLegs, DEFAULT_VALID_RECON_CATEGORIES);
        } catch {
          normalized = null;
        }
      }
      if (!normalized) {
        if (existingSplitItemIdSet.has(item.id)) {
          const { error: cleanOrphanErr } = await supabase
            .from("pulse_bank_recon_item_splits")
            .delete()
            .eq("client_id", ctx.clientId)
            .eq("bank_recon_item_id", item.id);
          if (cleanOrphanErr) {
            console.warn("[bankReconRulesAndSplitsService] Delete orphan split warning:", cleanOrphanErr.message);
          } else {
            deletedCount += 1;
          }
        }
        const fallbackCat =
          String(nonZeroLegs[0]?.cash_category || nonZeroLegs[0]?.cashCategory || "").trim() ||
          (parentGross > 0 ? "Revenue" : "Outgoings");
        if (isSplitReconCategory(item.category) && VALID_CAT_SET.has(fallbackCat)) {
          const nextRaw = Array.isArray(item.raw_row) && item.raw_row.length > 0 ? [...item.raw_row] : null;
          if (nextRaw) {
            const colIdx = item.item_type === "unreconciled" ? 9 : 16;
            while (nextRaw.length <= colIdx) nextRaw.push("");
            nextRaw[colIdx] = fallbackCat;
          }
          const firstLegPl = String(nonZeroLegs[0]?.pl_category ?? nonZeroLegs[0]?.plCategory ?? "").trim();
          const firstLegVat = String(nonZeroLegs[0]?.vat_applies ?? nonZeroLegs[0]?.vatApplies ?? "").trim();
          const { error: revErr } = await supabase
            .from("bank_recon_items")
            .update({
              category: fallbackCat,
              ...(item.item_type === "unreconciled" && firstLegPl ? { pl_category: firstLegPl } : {}),
              ...(item.item_type === "unreconciled" && firstLegVat ? { vat_applies: firstLegVat } : {}),
              ...(nextRaw ? { raw_row: nextRaw } : {}),
              updated_at: nowIso,
            })
            .eq("id", item.id)
            .eq("client_id", ctx.clientId);
          if (revErr) console.warn("[bankReconRulesAndSplitsService] Revert orphan [Split] warning:", revErr.message);
          deletedCount += 1;
        }
        continue;
      }
    }
    const { error: delErr } = await supabase
      .from("pulse_bank_recon_item_splits")
      .delete()
      .eq("client_id", ctx.clientId)
      .eq("bank_recon_item_id", item.id);
    if (delErr) continue;

    const insRows = normalized.map((leg) => ({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      bank_recon_item_id: item.id,
      month_key: cleanMonth,
      split_index: leg.split_index,
      cash_category: leg.cash_category,
      pl_category: String(sanitizeFormulaInput(leg.pl_category || "")),
      vat_applies: leg.vat_applies,
      net_amount: leg.net_amount,
      vat_amount: leg.vat_amount,
      gross_amount: leg.gross_amount,
      note: String(sanitizeFormulaInput(leg.note || "")),
      updated_at: nowIso,
    }));
    const { error: insErr } = await supabase.from("pulse_bank_recon_item_splits").insert(insRows);
    if (!insErr) reboundCount += 1;
  }

  if (reboundCount > 0 || deletedCount > 0) {
    await recomputeAndPersistPeriodSummary_(supabase, ctx, cleanMonth, {
      refreshPlAdds: itemType === "unreconciled",
    });
  }

  return { reboundCount, deletedCount };
}
