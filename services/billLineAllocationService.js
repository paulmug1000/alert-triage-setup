// @ts-check
/**
 * ============================================================================
 * SUPPLIER BILL CROSS-DOMAIN LINE ALLOCATION SERVICE
 * (`services/billLineAllocationService.js`)
 * ============================================================================
 * Splits a single multi-line (or partial-amount) `accounting_direct_costs`
 * supplier bill across any combination of:
 *   - `job_expense`: Confirmed job direct-cost (`pulse_job_expenses`)
 *   - `contractor_entry`: Monthly contractor (`pulse_contractor_entries`)
 *   - `outgoing_overhead`: Overhead category (`pulse_direct_cost_allocations`)
 *
 * Uses the canonical `accounting_direct_costs.external_id` on every allocated
 * leg (no synthetic `-part1` / `-1` suffixes!), records disjoint
 * `accounting_line_ids`, reconciles `DirComp` to £0.00 across all legs, and
 * keeps the paired Google Sheet Bridge 100% consistent.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 17). Zero `sheetsClient` imports.
 * ============================================================================
 */

import crypto from "node:crypto";
import { fetchAllPagedRows, getSupabaseAdmin } from "./supabaseClient.js";
import { isQuickBooksAccountingTool } from "../utils/accountingProviderRegistry.js";
import { isMissingStage7RpcError } from "./stage7SchemaStatus.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { invalidateClientRelationalMasterCache } from "./relationalMasterService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { markClientRelationalInputsDirty, recalculateClientPureRelational } from "./calcEngine/pureRelationalCalcEngine.js";
import { scheduleOutboundSheetBridgeSync } from "./clientSheetBridgeService.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import {
  buildDirectCostLineIdsDbPatch,
  checkApPhase1SchemaStatus,
  extractDirectCostLineIds,
  getFallbackDirectCostOverheadAllocations,
  normalizeDirectCostLineIds,
} from "./apTimingAndAllocationsSchemaStatus.js";
import { normalizePaymentDateYmd, diffDaysYmd } from "../utils/expensePaymentDateEngine.js";
import { classifyExpenseCostCategoryFromCoa, normalizeExpenseCostCategory } from "../utils/directCostCategoryHelper.js";
import { attachExpenseCostCategoryPayload, checkDirectCostsV2SchemaStatus, readExpenseCostCategory } from "./directCostsV2SchemaStatus.js";
import { resolveDefaultExpenseCategoryForTenant, stepWave10BillJobBudgetPatch_ } from "./directCostsV2JobReadWriteHelpers.js";
import { isWave10DirectCostsV2Active, resolveDirectCostsSettings } from "./calcEngine/wave10DirectCostsVersion.js";
import { toSheetDateFormat } from "../utils/helpers.js";
import { computeAndPersistNativeMasterComparisons, invalidateClientNativeMasterCompCache } from "./nativeMasterComparisonService.js";
import { resolveAssignedAlertsInMemoryAndCache } from "./alertState.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/billLineAllocationService.js must never run in browser code."
  );
}

const MAX_ALLOCATION_LEGS = 20;
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function parseMoneyNum(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const cleaned = String(val ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return 0;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function buildCanonicalOutgRawBlock({ appId, netAmount, status, recDate, payDate, description }) {
  const safeAppId = String(appId || "").replace(/[{}]/g, "").trim();
  const safeStatus = String(status || "Received").replace(/[{}]/g, "").trim();
  const safeRec = String(recDate || "").replace(/[{}]/g, "").trim();
  const safePay = String(payDate || "").replace(/[{}]/g, "").trim();
  const safeDesc = sanitizeFormulaInput(String(description || "").replace(/[{}]/g, "").replace(/[\r\n]+/g, " ").trim().slice(0, 180));
  const amtStr = ROUND2(netAmount).toFixed(2);
  return `{App ID: ${safeAppId}}{Amt: ${amtStr}}{Status: ${safeStatus}}{Rec date: ${safeRec}}{Pay date: ${safePay}}{Description: ${safeDesc}}`;
}

export function normalizeProviderNetGbp(acct, options = {}) {
  const bd = acct?.bill_details && typeof acct.bill_details === "object" ? acct.bill_details : {};
  const isQb =
    isQuickBooksAccountingTool(options?.accountingTool || bd.provider || "") ||
    /^\d+(?:-L[A-Za-z0-9]+|-\d+)?$/.test(String(acct?.external_id || "").trim());
  const rateRaw = Number(bd?.parentTotals?.currencyRate ?? acct?.currency_rate ?? 1);
  const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
  const rawNet = ROUND2(parseMoneyNum(acct?.net_amount));
  const rawVat = ROUND2(parseMoneyNum(acct?.vat_amount));
  return {
    netGbp: isQb ? ROUND2(rawNet * rate) : rawNet,
    vatGbp: isQb ? ROUND2(rawVat * rate) : rawVat,
    grossGbp: isQb ? ROUND2((rawNet + rawVat) * rate) : ROUND2(rawNet + rawVat),
    hasVat: Math.abs(rawVat) > 0.005,
  };
}

function canonicalizeStatusForExpense(rawStatus) {
  const s = String(rawStatus || "").trim().toLowerCase();
  if (s === "paid") return "Paid";
  if (s === "draft") return "Draft";
  return "Received";
}

function monthYmFromDate(dateStr, fallbackYm = "") {
  const ymd = normalizePaymentDateYmd(dateStr);
  if (ymd) return ymd.slice(0, 7);
  if (/^\d{4}-\d{2}$/.test(String(fallbackYm || "").trim())) return String(fallbackYm).trim();
  return new Date().toISOString().slice(0, 7);
}

/**
 * Loads authoritative cross-domain allocation options (jobs, contractors,
 * overhead expense categories) and existing allocations for a supplier bill.
 */
export async function loadSupplierBillAllocationContext({
  clientId = "",
  clientSheetId = "",
  clientName = "",
  accountingDirectCostId = null,
  externalAppId = "",
}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Database is not configured.");
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId || clientId,
    clientName,
  });
  if (!sbCtx?.clientId) throw new Error("Client workspace could not be resolved.");
  const cid = sbCtx.clientId;

  const [status, tki, dcV2St, outgRes] = await Promise.all([
    checkApPhase1SchemaStatus({ supabase }),
    loadTenantKeyInfo(cid, { supabase }).catch(() => null),
    checkDirectCostsV2SchemaStatus({ supabase }).catch(() => ({ jobExpensesReady: false })),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_items")
        .select("id, section, name, category_name, vat_applicable, is_hidden, sheet_row_num")
        .eq("client_id", cid)
        .in("section", ["contractor", "expense"])
        .order("sort_order", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);
  const dcCfg = resolveDirectCostsSettings(tki || {});
  const defaultCostCategory = resolveDefaultExpenseCategoryForTenant(tki);

  const allOutg = Array.isArray(outgRes?.data) ? outgRes.data : [];
  const contractors = allOutg
    .filter((o) => String(o.section || "").toLowerCase() === "contractor" && !o.is_hidden && String(o.name || "").trim())
    .map((o) => ({
      id: o.id,
      name: String(o.name || "").trim(),
      vatApplicable: String(o.vat_applicable || "Yes").trim() || "Yes",
    }));
  const overheadCategories = allOutg
    .filter((o) => String(o.section || "").toLowerCase() === "expense" && !o.is_hidden && String(o.name || "").trim())
    .map((o) => ({
      id: o.id,
      name: String(o.name || "").trim(),
      categoryName: String(o.category_name || o.name || "").trim(),
      vatApplicable: String(o.vat_applicable || "Yes").trim() || "Yes",
    }));

  let existingAllocations = [];
  if (accountingDirectCostId || externalAppId) {
    if (status.allocationsTableReady) {
      const q = accountingDirectCostId
        ? supabase
            .from("pulse_direct_cost_allocations")
            .select("id, target_domain, job_expense_id, contractor_entry_id, outgoing_item_id, period_ym, net_amount, vat_amount, gross_amount, vat_applicable, description, notes, accounting_line_ids")
            .eq("client_id", cid)
            .eq("accounting_direct_cost_id", accountingDirectCostId)
            .limit(200)
        : supabase
            .from("pulse_direct_cost_allocations")
            .select("id, target_domain, job_expense_id, contractor_entry_id, outgoing_item_id, period_ym, net_amount, vat_amount, gross_amount, vat_applicable, description, notes, accounting_line_ids")
            .eq("client_id", cid)
            .eq("external_app_id", String(externalAppId).trim())
            .limit(200);
      const { data } = await q;
      existingAllocations = Array.isArray(data) ? data : [];
    } else {
      const fb = getFallbackDirectCostOverheadAllocations(tki);
      existingAllocations = fb.filter(
        (a) =>
          (accountingDirectCostId && a.accounting_direct_cost_id === accountingDirectCostId) ||
          (externalAppId && String(a.external_app_id || "").trim().toLowerCase() === String(externalAppId).trim().toLowerCase())
      );
    }
  }

  if (existingAllocations.length > 0) {
    const jobExpIds = Array.from(
      new Set(existingAllocations.map((a) => a?.job_expense_id).filter(Boolean).map(String))
    );
    if (jobExpIds.length > 0) {
      const jeCols = dcV2St?.jobExpensesReady
        ? "id, job_id, cost_category, field_notes"
        : "id, job_id, field_notes";
      const { data: jeRows } = await supabase
        .from("pulse_job_expenses")
        .select(jeCols)
        .eq("client_id", cid)
        .in("id", jobExpIds);
      const jeById = new Map((Array.isArray(jeRows) ? jeRows : []).map((je) => [String(je.id), je]));
      existingAllocations = existingAllocations.map((a) => {
        const je = a?.job_expense_id ? jeById.get(String(a.job_expense_id)) : null;
        if (!je) return a;
        const jobId = je.job_id ? String(je.job_id) : "";
        const costCategory = readExpenseCostCategory(je, defaultCostCategory);
        return { ...a, job_id: jobId, jobId, cost_category: costCategory, costCategory };
      });
    }
  }

  return {
    success: true,
    contractors,
    overheadCategories,
    existingAllocations,
    useDirectContractorCosts: Boolean(dcCfg.useDirectContractorCosts),
    useDirectPassthroughCosts: Boolean(dcCfg.useDirectPassthroughCosts),
    defaultCostCategory,
    schemaReady: status.allocationsTableReady,
  };
}

/**
 * Splits / allocates a single `accounting_direct_costs` supplier bill across
 * 1..N target legs (`job_expense`, `contractor_entry`, `outgoing_overhead`).
 *
 * @param {object} params
 * @param {any} params.sessionUser
 * @param {string} [params.clientId]
 * @param {string} [params.clientSheetId]
 * @param {string} [params.clientName]
 * @param {string | null} [params.accountingDirectCostId]
 * @param {string} [params.externalAppId]
 * @param {import("../types/pulse-domain.js").DirectCostAllocationLegInput[]} params.allocations
 * @param {boolean} [params.replaceExistingAllocations]
 */
export async function allocateSupplierBillAcrossTargets({
  sessionUser,
  clientId = "",
  clientSheetId = "",
  clientName = "",
  accountingDirectCostId = null,
  externalAppId = "",
  allocations = [],
  replaceExistingAllocations = false,
}) {
  if (!Array.isArray(allocations) || allocations.length === 0) {
    throw new Error("Please provide at least one allocation leg.");
  }
  if (allocations.length > MAX_ALLOCATION_LEGS) {
    throw new Error(`A single bill split can contain at most ${MAX_ALLOCATION_LEGS} legs.`);
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Database is not configured.");
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId || clientId,
    clientName,
  });
  if (!sbCtx?.clientId) throw new Error("Client workspace could not be resolved.");
  const cid = sbCtx.clientId;
  const resolvedClientName = sbCtx.clientName || clientName;
  const actor = String(sessionUser?.email || sessionUser?.name || "Portal user").slice(0, 120);

  const [status, tki, dcV2St] = await Promise.all([
    checkApPhase1SchemaStatus({ supabase }),
    loadTenantKeyInfo(cid, { supabase, bypassCache: true }).catch(() => null),
    checkDirectCostsV2SchemaStatus({ supabase }).catch(() => ({ jobExpensesReady: false })),
  ]);
  const isWave10Tenant = isWave10DirectCostsV2Active(tki);
  const defaultExpCat = resolveDefaultExpenseCategoryForTenant(tki);

  let acctRow = null;
  if (accountingDirectCostId) {
    const { data, error } = await supabase
      .from("accounting_direct_costs")
      .select("id, client_id, external_id, supplier_name, description, account_name, account_code, txn_date, due_date, paid_date, status, source_type, net_amount, vat_amount, gross_amount, currency_code, currency_rate, bill_details")
      .eq("client_id", cid)
      .eq("id", accountingDirectCostId)
      .maybeSingle();
    if (error) throw new Error(`Failed loading supplier bill: ${error.message}`);
    acctRow = data || null;
  } else if (externalAppId) {
    const { data, error } = await supabase
      .from("accounting_direct_costs")
      .select("id, client_id, external_id, supplier_name, description, account_name, account_code, txn_date, due_date, paid_date, status, source_type, net_amount, vat_amount, gross_amount, currency_code, currency_rate, bill_details")
      .eq("client_id", cid)
      .eq("external_id", String(externalAppId).trim())
      .limit(1);
    if (error) throw new Error(`Failed loading supplier bill: ${error.message}`);
    acctRow = data?.[0] || null;
  }
  if (!acctRow) {
    throw new Error("Supplier bill was not found in the accounting feed.");
  }

  const canonicalExtId = String(acctRow.external_id || "").trim();
  const billTotals = normalizeProviderNetGbp(acctRow, { accountingTool: tki?.accounting_tool || "" });
  const billVatRate = Number.isFinite(Number(tki?.vat_rate)) ? Math.max(0, Number(tki.vat_rate)) : 0.2;
  const billRecYmd = normalizePaymentDateYmd(acctRow.txn_date) || new Date().toISOString().slice(0, 10);
  const billDueYmd = normalizePaymentDateYmd(acctRow.due_date);
  const billPaidYmd = normalizePaymentDateYmd(acctRow.paid_date);
  const billStatus = canonicalizeStatusForExpense(acctRow.status);
  const billSheetRec = toSheetDateFormat(billRecYmd) || billRecYmd;
  const billSheetPay = toSheetDateFormat(billPaidYmd || billDueYmd || billRecYmd) || billSheetRec;
  const billDaysToPay = (() => {
    const target = billPaidYmd || billDueYmd;
    if (!target) return 30;
    const diff = diffDaysYmd(billRecYmd, target);
    return diff !== null && diff >= 0 && diff <= 3650 ? diff : 30;
  })();

  // Validate legs: non-zero, same-sign, disjoint line IDs, total <= bill net GBP + 0.02
  const seenLineIds = new Set();
  const cleanLegs = [];
  let legNetSum = 0;
  for (let i = 0; i < allocations.length; i++) {
    const raw = allocations[i];
    if (!raw || typeof raw !== "object") continue;
    const dom = String(raw.targetDomain || "").trim();
    if (dom !== "job_expense" && dom !== "contractor_entry" && dom !== "outgoing_overhead") {
      throw new Error(`Invalid target domain "${dom}" on leg ${i + 1}.`);
    }
    const netAmt = ROUND2(parseMoneyNum(raw.netAmount));
    if (Math.abs(netAmt) < 0.01) {
      throw new Error(`Allocation leg ${i + 1} must have a non-zero net amount.`);
    }
    if (allocations.length === 1 && Math.abs(billTotals.netGbp) > 0.01 && Math.sign(netAmt) !== Math.sign(billTotals.netGbp)) {
      throw new Error(`Allocation leg ${i + 1} sign must match the bill direction.`);
    }
    const lineIds = normalizeDirectCostLineIds(raw.accountingLineIds || []);
    for (const lid of lineIds) {
      if (seenLineIds.has(lid)) {
        throw new Error(`Accounting line "${lid}" cannot be allocated to more than one target.`);
      }
      seenLineIds.add(lid);
    }
    const vatApp = String(raw.vatApplicable || (billTotals.hasVat ? "Yes" : "No")).trim().toLowerCase() === "no" ? "No" : "Yes";
    const hasExplicitVat = raw.vatAmount !== undefined && raw.vatAmount !== null && String(raw.vatAmount).trim() !== "";
    const explicitVatAmt = hasExplicitVat ? ROUND2(parseMoneyNum(raw.vatAmount)) : null;
    const proratedVatAmt =
      billTotals.hasVat && Math.abs(billTotals.netGbp) > 0.005
        ? ROUND2(billTotals.vatGbp * (netAmt / billTotals.netGbp))
        : ROUND2(netAmt * billVatRate);
    const vatAmt = vatApp === "Yes" ? (explicitVatAmt !== null ? explicitVatAmt : proratedVatAmt) : 0;
    if (vatAmt !== 0 && Math.sign(vatAmt) !== Math.sign(netAmt)) {
      throw new Error(`Allocation leg ${i + 1} VAT amount sign must match the net amount direction.`);
    }
    const grossAmt = ROUND2(netAmt + vatAmt);
    const explicitYm = String(raw.periodYm || "").trim();
    const periodYm =
      /^\d{4}-\d{2}$/.test(explicitYm) && Number(explicitYm.slice(5, 7)) >= 1 && Number(explicitYm.slice(5, 7)) <= 12
        ? explicitYm
        : monthYmFromDate(billRecYmd);
    const desc = sanitizeFormulaInput(
      String(raw.description || acctRow.supplier_name || acctRow.description || "Supplier bill").trim().slice(0, 180)
    );
    const notes = sanitizeFormulaInput(String(raw.notes || "").trim().slice(0, 240));
    if (dom === "job_expense" && !String(raw.jobUuid || "").trim()) {
      throw new Error(`Allocation leg ${i + 1} requires a target job.`);
    }
    if ((dom === "contractor_entry" || dom === "outgoing_overhead") && !String(raw.outgoingItemUuid || "").trim()) {
      throw new Error(`Allocation leg ${i + 1} requires a target contractor or overhead category.`);
    }
    cleanLegs.push({
      targetDomain: dom,
      jobUuid: raw.jobUuid ? String(raw.jobUuid).trim() : null,
      retainerPeriodId: raw.retainerPeriodId ? String(raw.retainerPeriodId).trim() : null,
      outgoingItemUuid: raw.outgoingItemUuid ? String(raw.outgoingItemUuid).trim() : null,
      periodYm,
      netAmount: netAmt,
      vatAmount: vatAmt,
      grossAmount: grossAmt,
      vatApplicable: vatApp,
      description: desc,
      notes,
      accountingLineIds: lineIds,
      updateJobBudget: Boolean(raw.updateJobBudget),
      addToOverheadForecast: Boolean(raw.addToOverheadForecast),
      costCategory: raw.costCategory || raw.cost_category || "",
    });
    legNetSum = ROUND2(legNetSum + netAmt);
  }

  // Check existing placements if NOT replacing them (include unlinked placeholders matching external_app_id)
  const quotedExtId = canonicalExtId
    ? `"${canonicalExtId.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
    : "";
  const matchAcctOrUnlinkedExt_ = (q) =>
    quotedExtId
      ? q.or(`accounting_direct_cost_id.eq.${acctRow.id},and(accounting_direct_cost_id.is.null,external_app_id.eq.${quotedExtId})`)
      : q.eq("accounting_direct_cost_id", acctRow.id);
  const [exJobExpRes, exContrRes, exAllocRes] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      matchAcctOrUnlinkedExt_(
        supabase
          .from("pulse_job_expenses")
          .select("*")
          .eq("client_id", cid)
      )
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      matchAcctOrUnlinkedExt_(
        supabase
          .from("pulse_contractor_entries")
          .select("*")
          .eq("client_id", cid)
      )
        .order("id", { ascending: true })
        .range(from, to)
    ),
    status.allocationsTableReady
      ? fetchAllPagedRows((from, to) =>
          matchAcctOrUnlinkedExt_(
            supabase
              .from("pulse_direct_cost_allocations")
              .select("*")
              .eq("client_id", cid)
          )
            .order("id", { ascending: true })
            .range(from, to)
        )
      : Promise.resolve({ data: [] }),
  ]);

  const existingJobExps = Array.isArray(exJobExpRes?.data) ? exJobExpRes.data : [];
  const existingContrEntries = Array.isArray(exContrRes?.data) ? exContrRes.data : [];
  const existingAllocRows = Array.isArray(exAllocRes?.data) ? exAllocRes.data : [];
  const existingOverheadAllocs = status.allocationsTableReady
    ? existingAllocRows.filter((a) => a.target_domain === "outgoing_overhead")
    : getFallbackDirectCostOverheadAllocations(tki).filter((a) => a.accounting_direct_cost_id === acctRow.id);

  const existingSum = replaceExistingAllocations
    ? 0
    : ROUND2(
        existingJobExps.reduce((s, r) => s + parseMoneyNum(r.amount), 0) +
        existingContrEntries.reduce((s, r) => s + parseMoneyNum(r.amount), 0) +
        existingOverheadAllocs.reduce((s, r) => s + parseMoneyNum(r.net_amount), 0)
      );

  if (Math.abs(existingSum + legNetSum) > Math.abs(billTotals.netGbp) + 0.02) {
    throw new Error(
      `Total allocated net (£${ROUND2(existingSum + legNetSum).toFixed(2)}) exceeds the bill net total (£${billTotals.netGbp.toFixed(2)}).`
    );
  }

  // Pre-validate every leg target BEFORE mutating or deleting any prior allocation rows
  const targetJobsById = new Map();
  const targetOutgoingsById = new Map();
  for (const leg of cleanLegs) {
    if (leg.targetDomain === "job_expense") {
      if (!targetJobsById.has(leg.jobUuid)) {
        const { data: job, error: jobErr } = await supabase
          .from("pulse_jobs")
          .select("id, customer_name, job_name, direct_costs, jc_contractor_costs, jc_external_costs, tab_type, field_formulas, semantic_formulas, custom_formulas")
          .eq("client_id", cid)
          .eq("id", leg.jobUuid)
          .eq("tab_type", "confirmed")
          .maybeSingle();
        if (jobErr || !job?.id) {
          throw new Error("Target Confirmed job was not found.");
        }
        targetJobsById.set(leg.jobUuid, job);
      }
    } else if (leg.targetDomain === "contractor_entry") {
      if (!targetOutgoingsById.has(leg.outgoingItemUuid)) {
        const { data: outgRow, error: outgErr } = await supabase
          .from("pulse_outgoing_items")
          .select("id, section, name, sheet_row_num, monthly_ym_amounts")
          .eq("client_id", cid)
          .eq("id", leg.outgoingItemUuid)
          .maybeSingle();
        if (outgErr || !outgRow || String(outgRow.section || "").toLowerCase() !== "contractor") {
          throw new Error("Target monthly contractor was not found.");
        }
        targetOutgoingsById.set(leg.outgoingItemUuid, outgRow);
      }
    } else {
      if (!targetOutgoingsById.has(leg.outgoingItemUuid)) {
        const { data: outgRow, error: outgErr } = await supabase
          .from("pulse_outgoing_items")
          .select("id, section, name, sheet_row_num, monthly_ym_amounts")
          .eq("client_id", cid)
          .eq("id", leg.outgoingItemUuid)
          .maybeSingle();
        if (outgErr || !outgRow || String(outgRow.section || "").toLowerCase() !== "expense") {
          throw new Error("Target overhead expense category was not found.");
        }
        targetOutgoingsById.set(leg.outgoingItemUuid, outgRow);
      }
    }
  }

  // Snapshot replaced rows and touched parent balances for rollback on any failure
  const prevJobExpSnapshots = existingJobExps.map((r) => ({ ...r }));
  const prevContrSnapshots = existingContrEntries.map((r) => ({ ...r }));
  const prevAllocSnapshots = existingAllocRows.map((r) => ({ ...r }));
  const prevTkiExtraSnapshot =
    !status.allocationsTableReady && tki?.key_info_extra && typeof tki.key_info_extra === "object"
      ? JSON.parse(JSON.stringify(tki.key_info_extra))
      : null;
  const origJobDcById = new Map();
  for (const [jId, jRow] of targetJobsById.entries()) {
    origJobDcById.set(jId, {
      direct_costs: parseMoneyNum(jRow.direct_costs),
      jc_contractor_costs: jRow.jc_contractor_costs ?? null,
      jc_external_costs: jRow.jc_external_costs ?? null,
      field_formulas: jRow.field_formulas && typeof jRow.field_formulas === "object" ? { ...jRow.field_formulas } : {},
      semantic_formulas: jRow.semantic_formulas && typeof jRow.semantic_formulas === "object" ? { ...jRow.semantic_formulas } : {},
      custom_formulas: jRow.custom_formulas && typeof jRow.custom_formulas === "object" ? { ...jRow.custom_formulas } : {},
    });
  }
  const origOutgYmById = new Map();
  for (const [oId, oRow] of targetOutgoingsById.entries()) {
    const ymClone =
      oRow.monthly_ym_amounts && typeof oRow.monthly_ym_amounts === "object"
        ? { ...oRow.monthly_ym_amounts }
        : {};
    origOutgYmById.set(oId, ymClone);
  }
  // Track any replaced prior amounts per bucket so re-allocating with updateJobBudget / addToOverheadForecast does not double-bump
  const priorJobAllocByJobId = new Map();
  if (replaceExistingAllocations) {
    for (const r of existingJobExps) {
      if (!r.job_id) continue;
      const amt = parseMoneyNum(r.amount);
      const cat = readExpenseCostCategory(r, defaultExpCat);
      const prev = priorJobAllocByJobId.get(r.job_id) || { total: 0, contractor: 0, passthrough: 0 };
      prev.total = ROUND2(prev.total + amt);
      if (cat === "passthrough") prev.passthrough = ROUND2(prev.passthrough + amt);
      else prev.contractor = ROUND2(prev.contractor + amt);
      priorJobAllocByJobId.set(r.job_id, prev);
    }
  }
  const priorOverheadAllocByKey = new Map();
  if (replaceExistingAllocations) {
    for (const a of existingOverheadAllocs) {
      if (a.outgoing_item_id && a.period_ym) {
        const k = `${a.outgoing_item_id}::${a.period_ym}`;
        priorOverheadAllocByKey.set(k, ROUND2((priorOverheadAllocByKey.get(k) || 0) + parseMoneyNum(a.net_amount)));
      }
    }
  }
  const deletedPrevJobExpIds = [];
  const deletedPrevContrIds = [];
  const deletedPrevAllocIds = [];
  const insertedJobExpIds = [];
  const insertedContrIds = [];
  const insertedAllocIds = [];
  const mutatedJobDcIds = new Set();
  const mutatedOutgIds = new Set();

  const rollbackAllocationWrites_ = async () => {
    try {
      if (insertedAllocIds.length > 0) {
        const { error: e } = await supabase.from("pulse_direct_cost_allocations").delete().eq("client_id", cid).in("id", insertedAllocIds);
        if (e) console.warn("[billLineAllocationService] Rollback alloc delete warning:", e.message);
      }
      if (insertedJobExpIds.length > 0) {
        const { error: e } = await supabase.from("pulse_job_expenses").delete().eq("client_id", cid).in("id", insertedJobExpIds);
        if (e) console.warn("[billLineAllocationService] Rollback job expense delete warning:", e.message);
      }
      if (insertedContrIds.length > 0) {
        const { error: e } = await supabase.from("pulse_contractor_entries").delete().eq("client_id", cid).in("id", insertedContrIds);
        if (e) console.warn("[billLineAllocationService] Rollback contractor delete warning:", e.message);
      }
      if (deletedPrevJobExpIds.length > 0) {
        const toRestore = prevJobExpSnapshots.filter((r) => deletedPrevJobExpIds.includes(r.id));
        if (toRestore.length > 0) {
          const { error: e } = await supabase.from("pulse_job_expenses").upsert(toRestore, { onConflict: "id" });
          if (e) console.warn("[billLineAllocationService] Rollback job expense restore warning:", e.message);
        }
      }
      if (deletedPrevContrIds.length > 0) {
        const toRestore = prevContrSnapshots.filter((r) => deletedPrevContrIds.includes(r.id));
        if (toRestore.length > 0) {
          const { error: e } = await supabase.from("pulse_contractor_entries").upsert(toRestore, { onConflict: "id" });
          if (e) console.warn("[billLineAllocationService] Rollback contractor restore warning:", e.message);
        }
      }
      if (status.allocationsTableReady && deletedPrevAllocIds.length > 0) {
        const toRestore = prevAllocSnapshots.filter((r) => deletedPrevAllocIds.includes(r.id));
        if (toRestore.length > 0) {
          const { error: e } = await supabase.from("pulse_direct_cost_allocations").upsert(toRestore, { onConflict: "id" });
          if (e) console.warn("[billLineAllocationService] Rollback alloc restore warning:", e.message);
        }
      }
      for (const jId of mutatedJobDcIds) {
        if (origJobDcById.has(jId)) {
          const orig = origJobDcById.get(jId);
          const rbPatch = isWave10Tenant
            ? orig
            : {
                direct_costs: orig.direct_costs,
                field_formulas: orig.field_formulas,
                semantic_formulas: orig.semantic_formulas,
                custom_formulas: orig.custom_formulas,
              };
          const { error: e } = await supabase.from("pulse_jobs").update(rbPatch).eq("client_id", cid).eq("id", jId);
          if (e) console.warn("[billLineAllocationService] Rollback job direct_costs warning:", e.message);
        }
      }
      for (const oId of mutatedOutgIds) {
        if (origOutgYmById.has(oId)) {
          const { error: e } = await supabase.from("pulse_outgoing_items").update({ monthly_ym_amounts: origOutgYmById.get(oId) }).eq("client_id", cid).eq("id", oId);
          if (e) console.warn("[billLineAllocationService] Rollback outgoing ym warning:", e.message);
        }
      }
      if (!status.allocationsTableReady && prevTkiExtraSnapshot) {
        const { error: e } = await supabase.from("tenant_key_info").update({ key_info_extra: prevTkiExtraSnapshot }).eq("client_id", cid);
        if (e) console.warn("[billLineAllocationService] Rollback key_info_extra warning:", e.message);
      }
    } catch (rbErr) {
      console.error("[billLineAllocationService] Rollback warning:", rbErr?.message || rbErr);
    }
  };

  // If replacing existing allocations, clear prior legs cleanly
  const touchedTabs = new Set();
  const touchedOutgoingMonths = new Set();
  const createdRecords = [];
  const overheadFallbackEntries = [];

  // Attempt atomic multi-table RPC (Migration 0081) when typed allocations table is ready
  let committedAllocViaRpc = false;
  if (status.allocationsTableReady && typeof supabase.rpc === "function") {
    const rpcDelExpIds = replaceExistingAllocations ? existingJobExps.map((r) => r.id).filter(Boolean) : [];
    const rpcDelContrIds = replaceExistingAllocations ? existingContrEntries.map((r) => r.id).filter(Boolean) : [];
    const rpcTouchedOutgoingMonths = new Set();
    if (replaceExistingAllocations && rpcDelExpIds.length > 0) touchedTabs.add("Confirmed");
    if (replaceExistingAllocations && rpcDelContrIds.length > 0) {
      for (const ce of existingContrEntries) {
        if (ce.outgoing_item_id && ce.period_ym) rpcTouchedOutgoingMonths.add(`${ce.outgoing_item_id}::${ce.period_ym}`);
      }
      touchedTabs.add("Outgoings");
      touchedTabs.add("OutgNotes");
    }

    const occupiedByJob = new Map();
    const nextOrderByJob = new Map();
    const nextBlockOrderByOutgYm = new Map();
    const jobIdsNeeded = [...new Set(cleanLegs.filter((l) => l.targetDomain === "job_expense").map((l) => l.jobUuid))];
    const contrKeysNeeded = [
      ...new Set(
        cleanLegs
          .filter((l) => l.targetDomain === "contractor_entry")
          .map((l) => `${l.outgoingItemUuid}::${l.periodYm}`)
      ),
    ];

    await Promise.all([
      ...jobIdsNeeded.map(async (jId) => {
        const { data: currExps } = await supabase
          .from("pulse_job_expenses")
          .select("id, row_offset, slot_index, slot_order")
          .eq("client_id", cid)
          .eq("job_id", jId)
          .limit(500);
        const filtered = (currExps || []).filter((e) => !rpcDelExpIds.includes(e.id));
        occupiedByJob.set(
          jId,
          new Set(filtered.map((e) => `${Number(e.row_offset) || 0}:${Number(e.slot_index) || 0}`))
        );
        nextOrderByJob.set(
          jId,
          filtered.reduce((m, e) => Math.max(m, Number(e.slot_order) || 0), -1) + 1
        );
      }),
      ...contrKeysNeeded.map(async (ck) => {
        const [oId, pYm] = ck.split("::");
        const { data: existingMonthEntries } = await supabase
          .from("pulse_contractor_entries")
          .select("id, block_order")
          .eq("client_id", cid)
          .eq("outgoing_item_id", oId)
          .eq("period_ym", pYm)
          .limit(200);
        const filtered = (existingMonthEntries || []).filter((r) => !rpcDelContrIds.includes(r.id));
        nextBlockOrderByOutgYm.set(
          ck,
          filtered.reduce((m, r) => Math.max(m, Number(r.block_order) || 0), -1) + 1
        );
      }),
    ]);

    const rpcJobExps = [];
    const rpcContrEntries = [];
    const rpcJobBudgetPatches = new Map();
    const rpcOverheadPatches = new Map();
    const rpcAllocs = [];
    const rpcCreatedRecords = [];
    const rpcSubtractedJobs = new Set();
    const rpcSubtractedOverhead = new Set();
    const rpcJobDcWorking = new Map();
    const rpcJobContrWorking = new Map();
    const rpcJobPtWorking = new Map();
    for (const [jId, jRow] of targetJobsById.entries()) {
      rpcJobDcWorking.set(jId, parseMoneyNum(jRow.direct_costs));
      rpcJobContrWorking.set(jId, jRow.jc_contractor_costs ?? null);
      rpcJobPtWorking.set(jId, jRow.jc_external_costs ?? null);
    }
    const rpcOutgYmWorking = new Map();
    for (const [oId, oRow] of targetOutgoingsById.entries()) {
      rpcOutgYmWorking.set(
        oId,
        oRow.monthly_ym_amounts && typeof oRow.monthly_ym_amounts === "object"
          ? { ...oRow.monthly_ym_amounts }
          : {}
      );
    }

    for (const leg of cleanLegs) {
      if (leg.targetDomain === "job_expense") {
        const job = targetJobsById.get(leg.jobUuid);
        const occ = occupiedByJob.get(job.id) || new Set();
        let chosenOffset = 0;
        let chosenSlot = 0;
        outerRpc: for (let off = 0; off < 100; off++) {
          for (let sl = 0; sl < 3; sl++) {
            if (!occ.has(`${off}:${sl}`)) {
              chosenOffset = off;
              chosenSlot = sl;
              break outerRpc;
            }
          }
        }
        occ.add(`${chosenOffset}:${chosenSlot}`);
        occupiedByJob.set(job.id, occ);
        const nextOrd = nextOrderByJob.get(job.id) || 0;
        nextOrderByJob.set(job.id, nextOrd + 1);
        const expUuid = crypto.randomUUID();
        const linePatch = buildDirectCostLineIdsDbPatch(
          { accounting_line_ids: leg.accountingLineIds, field_notes: {} },
          { typedReady: status.jobExpensesLineAllocReady, existingFieldNotes: {} }
        );
        const legCostCat = leg.costCategory
          ? normalizeExpenseCostCategory(leg.costCategory, defaultExpCat)
          : classifyExpenseCostCategoryFromCoa({
              accountName: acctRow.account_name || "",
              accountCode: acctRow.account_code || "",
              contractorCategories: tki?.contractor_categories || [],
              passthroughCategories: tki?.passthrough_categories || [],
              defaultCategory: defaultExpCat,
            });
        const expRowPayload = attachExpenseCostCategoryPayload({
          id: expUuid,
          client_id: cid,
          client_name: resolvedClientName,
          job_id: job.id,
          retainer_period_id: leg.retainerPeriodId || null,
          accounting_direct_cost_id: acctRow.id,
          row_offset: chosenOffset,
          slot_index: chosenSlot,
          slot_order: nextOrd,
          description: leg.description,
          amount: leg.netAmount,
          vat_applicable: leg.vatApplicable,
          received_date: billSheetRec,
          original_received_date: billSheetRec,
          days_to_pay: billDaysToPay,
          status: billStatus,
          external_app_id: canonicalExtId,
          is_placeholder: false,
          raw_cells: [
            leg.description,
            leg.netAmount,
            leg.vatApplicable,
            billSheetRec,
            billDaysToPay,
            billStatus,
            canonicalExtId,
          ],
          accounting_line_ids: Array.isArray(linePatch.accounting_line_ids) ? linePatch.accounting_line_ids : leg.accountingLineIds,
          ...(linePatch.field_notes ? { field_notes: { ...linePatch.field_notes } } : {}),
        }, legCostCat, { jobExpensesReady: Boolean(dcV2St?.jobExpensesReady) });
        rpcJobExps.push(expRowPayload);
        if (leg.updateJobBudget && Math.abs(leg.netAmount) > 0.005) {
          const step = stepWave10BillJobBudgetPatch_({
            job,
            costCat: legCostCat,
            netAmount: leg.netAmount,
            priorBucket: priorJobAllocByJobId.get(job.id) || null,
            subtractPrior: replaceExistingAllocations && !rpcSubtractedJobs.has(job.id),
            workingDc: rpcJobDcWorking.get(job.id) ?? 0,
            workingContr: rpcJobContrWorking.get(job.id) ?? null,
            workingPt: rpcJobPtWorking.get(job.id) ?? null,
            isWave10: isWave10Tenant,
          });
          rpcSubtractedJobs.add(job.id);
          rpcJobDcWorking.set(job.id, step.nextDc);
          rpcJobContrWorking.set(job.id, step.nextContr);
          rpcJobPtWorking.set(job.id, step.nextPt);
          const prevJobPatch = rpcJobBudgetPatches.get(job.id) || {};
          const nextFf = { ...(prevJobPatch.field_formulas || (job.field_formulas && typeof job.field_formulas === "object" ? job.field_formulas : {})) };
          const nextSf = { ...(prevJobPatch.semantic_formulas || (job.semantic_formulas && typeof job.semantic_formulas === "object" ? job.semantic_formulas : {})) };
          const nextCf = { ...(prevJobPatch.custom_formulas || (job.custom_formulas && typeof job.custom_formulas === "object" ? job.custom_formulas : {})) };
          for (const fk of step.clearFormulaKeys || []) {
            delete nextFf[fk];
            delete nextSf[fk];
            if (fk === "jc_contractor_costs") delete nextCf["0:10"];
            if (fk === "jc_external_costs") delete nextCf["0:16"];
            if (fk === "direct_costs") delete nextCf["0:33"];
          }
          rpcJobBudgetPatches.set(job.id, { ...prevJobPatch, ...step.patch, field_formulas: nextFf, semantic_formulas: nextSf, custom_formulas: nextCf });
        }
        rpcAllocs.push({
          id: crypto.randomUUID(),
          client_id: cid,
          client_name: resolvedClientName,
          accounting_direct_cost_id: acctRow.id,
          external_app_id: canonicalExtId,
          accounting_line_ids: leg.accountingLineIds,
          target_domain: "job_expense",
          job_expense_id: expUuid,
          contractor_entry_id: null,
          outgoing_item_id: null,
          period_ym: leg.periodYm,
          net_amount: leg.netAmount,
          vat_amount: leg.vatAmount,
          gross_amount: leg.grossAmount,
          vat_applicable: leg.vatApplicable,
          description: leg.description,
          notes: leg.notes,
          created_by: actor,
        });
        rpcCreatedRecords.push({
          targetDomain: "job_expense",
          jobExpenseId: expUuid,
          jobUuid: job.id,
          contractorEntryId: null,
          outgoingItemId: null,
          leg,
        });
        touchedTabs.add("Confirmed");
      } else if (leg.targetDomain === "contractor_entry") {
        const outgRow = targetOutgoingsById.get(leg.outgoingItemUuid);
        const ck = `${outgRow.id}::${leg.periodYm}`;
        const nextBlk = nextBlockOrderByOutgYm.get(ck) || 0;
        nextBlockOrderByOutgYm.set(ck, nextBlk + 1);
        const ceUuid = crypto.randomUUID();
        rpcContrEntries.push({
          id: ceUuid,
          client_id: cid,
          client_name: resolvedClientName,
          outgoing_item_id: outgRow.id,
          accounting_direct_cost_id: acctRow.id,
          entry_type: "bill",
          period_ym: leg.periodYm,
          sheet_row_num: outgRow.sheet_row_num ?? null,
          block_order: nextBlk,
          external_app_id: canonicalExtId,
          amount: leg.netAmount,
          status: billStatus,
          received_date: billSheetRec,
          payment_date: billSheetPay,
          description: leg.description,
          is_placeholder: false,
          raw_block: buildCanonicalOutgRawBlock({
            appId: canonicalExtId,
            netAmount: leg.netAmount,
            status: billStatus,
            recDate: billSheetRec,
            payDate: billSheetPay,
            description: leg.description,
          }),
          accounting_line_ids: status.contractorEntriesLineAllocReady ? leg.accountingLineIds : [],
        });
        rpcTouchedOutgoingMonths.add(ck);
        rpcAllocs.push({
          id: crypto.randomUUID(),
          client_id: cid,
          client_name: resolvedClientName,
          accounting_direct_cost_id: acctRow.id,
          external_app_id: canonicalExtId,
          accounting_line_ids: leg.accountingLineIds,
          target_domain: "contractor_entry",
          job_expense_id: null,
          contractor_entry_id: ceUuid,
          outgoing_item_id: outgRow.id,
          period_ym: leg.periodYm,
          net_amount: leg.netAmount,
          vat_amount: leg.vatAmount,
          gross_amount: leg.grossAmount,
          vat_applicable: leg.vatApplicable,
          description: leg.description,
          notes: leg.notes,
          created_by: actor,
        });
        rpcCreatedRecords.push({
          targetDomain: "contractor_entry",
          jobExpenseId: null,
          contractorEntryId: ceUuid,
          outgoingItemId: outgRow.id,
          leg,
        });
        touchedTabs.add("Outgoings");
        touchedTabs.add("OutgNotes");
      } else {
        const outgRow = targetOutgoingsById.get(leg.outgoingItemUuid);
        if (leg.addToOverheadForecast) {
          const ymMap = rpcOutgYmWorking.get(outgRow.id) || {};
          const ohKey = `${outgRow.id}::${leg.periodYm}`;
          const priorSub =
            replaceExistingAllocations && !rpcSubtractedOverhead.has(ohKey)
              ? priorOverheadAllocByKey.get(ohKey) || 0
              : 0;
          rpcSubtractedOverhead.add(ohKey);
          ymMap[leg.periodYm] = ROUND2(parseMoneyNum(ymMap[leg.periodYm]) - priorSub + leg.netAmount);
          rpcOutgYmWorking.set(outgRow.id, ymMap);
          rpcOverheadPatches.set(outgRow.id, { id: outgRow.id, monthly_ym_amounts: ymMap });
          touchedTabs.add("Outgoings");
        }
        rpcAllocs.push({
          id: crypto.randomUUID(),
          client_id: cid,
          client_name: resolvedClientName,
          accounting_direct_cost_id: acctRow.id,
          external_app_id: canonicalExtId,
          accounting_line_ids: leg.accountingLineIds,
          target_domain: "outgoing_overhead",
          job_expense_id: null,
          contractor_entry_id: null,
          outgoing_item_id: outgRow.id,
          period_ym: leg.periodYm,
          net_amount: leg.netAmount,
          vat_amount: leg.vatAmount,
          gross_amount: leg.grossAmount,
          vat_applicable: leg.vatApplicable,
          description: leg.description,
          notes: leg.notes,
          created_by: actor,
        });
        rpcCreatedRecords.push({
          targetDomain: "outgoing_overhead",
          jobExpenseId: null,
          contractorEntryId: null,
          outgoingItemId: outgRow.id,
          outgoingItemName: outgRow.name || "Overhead",
          leg,
        });
      }
    }

    const rpcTouchedArr = [...rpcTouchedOutgoingMonths].map((k) => {
      const [outgoing_item_id, period_ym] = k.split("::");
      return { outgoing_item_id, period_ym };
    });

    const rpcRes = await supabase.rpc("allocate_supplier_bill_tx", {
      p_client_id: cid,
      p_accounting_direct_cost_id: acctRow.id,
      p_max_abs_net_gbp: Math.abs(billTotals.netGbp),
      p_del_job_exp_ids: rpcDelExpIds,
      p_del_contr_ids: rpcDelContrIds,
      p_clear_prev_allocs: Boolean(replaceExistingAllocations),
      p_job_expenses: rpcJobExps,
      p_contractor_entries: rpcContrEntries,
      p_job_budget_patches: [...rpcJobBudgetPatches.values()],
      p_overhead_patches: [...rpcOverheadPatches.values()],
      p_touched_contractor_months: rpcTouchedArr,
      p_allocations: rpcAllocs,
    });
    if (!rpcRes?.error && rpcRes?.data?.ok) {
      createdRecords.push(...rpcCreatedRecords);
      committedAllocViaRpc = true;
    } else if (rpcRes?.error && !isMissingStage7RpcError(rpcRes.error)) {
      throw new Error(`Failed allocating supplier bill atomically: ${rpcRes.error.message}`);
    } else {
      touchedTabs.clear();
    }
  }

  if (!committedAllocViaRpc) {
  try {
    if (replaceExistingAllocations) {
      if (existingJobExps.length > 0) {
        const delIds = existingJobExps.map((r) => r.id);
        const { error: delExpErr } = await supabase
          .from("pulse_job_expenses")
          .delete()
          .eq("client_id", cid)
          .in("id", delIds);
        if (delExpErr) throw new Error(`Failed clearing previous job expense allocations: ${delExpErr.message}`);
        deletedPrevJobExpIds.push(...delIds);
        touchedTabs.add("Confirmed");
      }
      if (existingContrEntries.length > 0) {
        const delIds = existingContrEntries.map((r) => r.id);
        for (const ce of existingContrEntries) {
          if (ce.outgoing_item_id && ce.period_ym) touchedOutgoingMonths.add(`${ce.outgoing_item_id}::${ce.period_ym}`);
        }
        const { error: delCeErr } = await supabase
          .from("pulse_contractor_entries")
          .delete()
          .eq("client_id", cid)
          .in("id", delIds);
        if (delCeErr) throw new Error(`Failed clearing previous contractor allocations: ${delCeErr.message}`);
        deletedPrevContrIds.push(...delIds);
        touchedTabs.add("Outgoings");
        touchedTabs.add("OutgNotes");
      }
      if (status.allocationsTableReady && existingAllocRows.length > 0) {
        const delAllocIds = existingAllocRows.map((r) => r.id).filter(Boolean);
        const { error: delAllocErr } = await supabase
          .from("pulse_direct_cost_allocations")
          .delete()
          .eq("client_id", cid)
          .in("id", delAllocIds);
        if (delAllocErr) throw new Error(`Failed clearing previous allocation records: ${delAllocErr.message}`);
        deletedPrevAllocIds.push(...delAllocIds);
      }
    }

    const subtractedJobBudgets = new Set();
    const subtractedOverheadKeys = new Set();

    for (const leg of cleanLegs) {
      if (leg.targetDomain === "job_expense") {
        const job = targetJobsById.get(leg.jobUuid);
        const { data: currExps } = await supabase
          .from("pulse_job_expenses")
          .select("id, row_offset, slot_index, slot_order")
          .eq("client_id", cid)
          .eq("job_id", job.id)
          .limit(500);
        const occupied = new Set((currExps || []).map((e) => `${Number(e.row_offset) || 0}:${Number(e.slot_index) || 0}`));
        let chosenOffset = 0;
        let chosenSlot = 0;
        outer: for (let off = 0; off < 100; off++) {
          for (let sl = 0; sl < 3; sl++) {
            if (!occupied.has(`${off}:${sl}`)) {
              chosenOffset = off;
              chosenSlot = sl;
              break outer;
            }
          }
        }
        const nextOrder = (currExps || []).reduce((m, e) => Math.max(m, Number(e.slot_order) || 0), -1) + 1;
        const linePatch = buildDirectCostLineIdsDbPatch(
          { accounting_line_ids: leg.accountingLineIds, field_notes: {} },
          { typedReady: status.jobExpensesLineAllocReady, existingFieldNotes: {} }
        );
        const rawCells = [
          leg.description,
          leg.netAmount,
          leg.vatApplicable,
          billSheetRec,
          billDaysToPay,
          billStatus,
          canonicalExtId,
        ];
        const fallbackCostCat = leg.costCategory
          ? normalizeExpenseCostCategory(leg.costCategory, defaultExpCat)
          : classifyExpenseCostCategoryFromCoa({
              accountName: acctRow.account_name || "",
              accountCode: acctRow.account_code || "",
              contractorCategories: tki?.contractor_categories || [],
              passthroughCategories: tki?.passthrough_categories || [],
              defaultCategory: defaultExpCat,
            });
        const { data: insExp, error: insExpErr } = await supabase
          .from("pulse_job_expenses")
          .insert(attachExpenseCostCategoryPayload({
            client_id: cid,
            client_name: resolvedClientName,
            job_id: job.id,
            retainer_period_id: leg.retainerPeriodId || null,
            accounting_direct_cost_id: acctRow.id,
            row_offset: chosenOffset,
            slot_index: chosenSlot,
            slot_order: nextOrder,
            description: leg.description,
            amount: leg.netAmount,
            vat_applicable: leg.vatApplicable,
            received_date: billSheetRec,
            original_received_date: billSheetRec,
            days_to_pay: billDaysToPay,
            status: billStatus,
            external_app_id: canonicalExtId,
            is_placeholder: false,
            raw_cells: rawCells,
            ...linePatch,
          }, fallbackCostCat, { jobExpensesReady: Boolean(dcV2St?.jobExpensesReady) }))
          .select("id")
          .single();
        if (insExpErr) throw new Error(`Failed creating job expense allocation: ${insExpErr.message}`);
        insertedJobExpIds.push(insExp.id);

        if (leg.updateJobBudget && Math.abs(leg.netAmount) > 0.005) {
          const step = stepWave10BillJobBudgetPatch_({
            job,
            costCat: fallbackCostCat,
            netAmount: leg.netAmount,
            priorBucket: priorJobAllocByJobId.get(job.id) || null,
            subtractPrior: replaceExistingAllocations && !subtractedJobBudgets.has(job.id),
            workingDc: parseMoneyNum(job.direct_costs),
            workingContr: job.jc_contractor_costs ?? null,
            workingPt: job.jc_external_costs ?? null,
            isWave10: isWave10Tenant,
          });
          subtractedJobBudgets.add(job.id);
          const nextFf = { ...(job.field_formulas && typeof job.field_formulas === "object" ? job.field_formulas : {}) };
          const nextSf = { ...(job.semantic_formulas && typeof job.semantic_formulas === "object" ? job.semantic_formulas : {}) };
          const nextCf = { ...(job.custom_formulas && typeof job.custom_formulas === "object" ? job.custom_formulas : {}) };
          for (const fk of step.clearFormulaKeys || []) {
            delete nextFf[fk];
            delete nextSf[fk];
            if (fk === "jc_contractor_costs") delete nextCf["0:10"];
            if (fk === "jc_external_costs") delete nextCf["0:16"];
            if (fk === "direct_costs") delete nextCf["0:33"];
          }
          const { id: _ignoredId, ...budUpdate } = step.patch;
          const fullBudUpdate = { ...budUpdate, field_formulas: nextFf, semantic_formulas: nextSf, custom_formulas: nextCf };
          const { error: budErr } = await supabase
            .from("pulse_jobs")
            .update(fullBudUpdate)
            .eq("client_id", cid)
            .eq("id", job.id);
          if (budErr) throw new Error(`Failed updating job direct cost budget: ${budErr.message}`);
          job.direct_costs = step.nextDc;
          job.field_formulas = nextFf;
          job.semantic_formulas = nextSf;
          job.custom_formulas = nextCf;
          if (isWave10Tenant) {
            job.jc_contractor_costs = step.nextContr;
            job.jc_external_costs = step.nextPt;
          }
          mutatedJobDcIds.add(job.id);
        }

        createdRecords.push({
          targetDomain: "job_expense",
          jobExpenseId: insExp.id,
          jobUuid: job.id,
          contractorEntryId: null,
          outgoingItemId: null,
          leg,
        });
        touchedTabs.add("Confirmed");
      } else if (leg.targetDomain === "contractor_entry") {
        const outgRow = targetOutgoingsById.get(leg.outgoingItemUuid);
        const { data: existingMonthEntries } = await supabase
          .from("pulse_contractor_entries")
          .select("id, block_order")
          .eq("client_id", cid)
          .eq("outgoing_item_id", outgRow.id)
          .eq("period_ym", leg.periodYm)
          .limit(200);
        const nextBlockOrder = (existingMonthEntries || []).reduce((m, r) => Math.max(m, Number(r.block_order) || 0), -1) + 1;
        const rawBlock = buildCanonicalOutgRawBlock({
          appId: canonicalExtId,
          netAmount: leg.netAmount,
          status: billStatus,
          recDate: billSheetRec,
          payDate: billSheetPay,
          description: leg.description,
        });
        const linePatch = status.contractorEntriesLineAllocReady
          ? { accounting_line_ids: leg.accountingLineIds }
          : {};
        const { data: insCe, error: insCeErr } = await supabase
          .from("pulse_contractor_entries")
          .insert({
            client_id: cid,
            client_name: resolvedClientName,
            outgoing_item_id: outgRow.id,
            accounting_direct_cost_id: acctRow.id,
            entry_type: "bill",
            period_ym: leg.periodYm,
            sheet_row_num: outgRow.sheet_row_num ?? null,
            block_order: nextBlockOrder,
            external_app_id: canonicalExtId,
            amount: leg.netAmount,
            status: billStatus,
            received_date: billSheetRec,
            payment_date: billSheetPay,
            description: leg.description,
            is_placeholder: false,
            raw_block: rawBlock,
            ...linePatch,
          })
          .select("id")
          .single();
        if (insCeErr) throw new Error(`Failed creating contractor allocation: ${insCeErr.message}`);
        insertedContrIds.push(insCe.id);

        touchedOutgoingMonths.add(`${outgRow.id}::${leg.periodYm}`);
        createdRecords.push({
          targetDomain: "contractor_entry",
          jobExpenseId: null,
          contractorEntryId: insCe.id,
          outgoingItemId: outgRow.id,
          leg,
        });
        touchedTabs.add("Outgoings");
        touchedTabs.add("OutgNotes");
      } else {
        // outgoing_overhead
        const outgRow = targetOutgoingsById.get(leg.outgoingItemUuid);
        if (leg.addToOverheadForecast) {
          const ymMap = outgRow.monthly_ym_amounts && typeof outgRow.monthly_ym_amounts === "object"
            ? { ...outgRow.monthly_ym_amounts }
            : {};
          const ohKey = `${outgRow.id}::${leg.periodYm}`;
          const priorSub =
            replaceExistingAllocations && !subtractedOverheadKeys.has(ohKey)
              ? priorOverheadAllocByKey.get(ohKey) || 0
              : 0;
          subtractedOverheadKeys.add(ohKey);
          ymMap[leg.periodYm] = ROUND2(parseMoneyNum(ymMap[leg.periodYm]) - priorSub + leg.netAmount);
          const { error: ohErr } = await supabase
            .from("pulse_outgoing_items")
            .update({ monthly_ym_amounts: ymMap })
            .eq("client_id", cid)
            .eq("id", outgRow.id);
          if (ohErr) throw new Error(`Failed updating overhead forecast: ${ohErr.message}`);
          outgRow.monthly_ym_amounts = ymMap;
          mutatedOutgIds.add(outgRow.id);
          touchedTabs.add("Outgoings");
        }
        const allocRec = {
          targetDomain: "outgoing_overhead",
          jobExpenseId: null,
          contractorEntryId: null,
          outgoingItemId: outgRow.id,
          outgoingItemName: outgRow.name || "Overhead",
          leg,
        };
        createdRecords.push(allocRec);
        overheadFallbackEntries.push({
          client_id: cid,
          accounting_direct_cost_id: acctRow.id,
          external_app_id: canonicalExtId,
          target_domain: "outgoing_overhead",
          outgoing_item_id: outgRow.id,
          outgoing_item_name: outgRow.name || "Overhead",
          period_ym: leg.periodYm,
          net_amount: leg.netAmount,
          vat_amount: leg.vatAmount,
          gross_amount: leg.grossAmount,
          vat_applicable: leg.vatApplicable,
          received_date: billSheetRec,
          paid_date: billSheetPay,
          status: billStatus,
          description: leg.description,
          notes: leg.notes,
          accounting_line_ids: leg.accountingLineIds,
        });
      }
    }

    // Recompute touched contractor monthly totals from pulse_contractor_entries
    for (const key of touchedOutgoingMonths) {
      const [outgId, ym] = key.split("::");
      if (!outgId || !ym) continue;
      const [{ data: entries }, { data: outgRow }] = await Promise.all([
        supabase
          .from("pulse_contractor_entries")
          .select("amount, entry_type")
          .eq("client_id", cid)
          .eq("outgoing_item_id", outgId)
          .eq("period_ym", ym)
          .limit(500),
        supabase
          .from("pulse_outgoing_items")
          .select("monthly_ym_amounts")
          .eq("client_id", cid)
          .eq("id", outgId)
          .maybeSingle(),
      ]);
      const total = ROUND2(
        (entries || [])
          .filter((e) => e.entry_type !== "note")
          .reduce((s, e) => s + parseMoneyNum(e.amount), 0)
      );
      const nextYmMap =
        outgRow?.monthly_ym_amounts && typeof outgRow.monthly_ym_amounts === "object"
          ? { ...outgRow.monthly_ym_amounts }
          : {};
      nextYmMap[ym] = total;
      const { error: sumErr } = await supabase
        .from("pulse_outgoing_items")
        .update({ monthly_ym_amounts: nextYmMap })
        .eq("client_id", cid)
        .eq("id", outgId);
      if (sumErr) throw new Error(`Failed syncing contractor monthly total: ${sumErr.message}`);
      mutatedOutgIds.add(outgId);
    }

    // Persist allocation ledger rows (typed table when 0073 ready, else key_info_extra fallback)
    if (status.allocationsTableReady) {
      const allocRows = createdRecords.map((cr) => ({
        client_id: cid,
        client_name: resolvedClientName,
        accounting_direct_cost_id: acctRow.id,
        external_app_id: canonicalExtId,
        accounting_line_ids: cr.leg.accountingLineIds,
        target_domain: cr.targetDomain,
        job_expense_id: cr.jobExpenseId || null,
        contractor_entry_id: cr.contractorEntryId || null,
        outgoing_item_id: cr.outgoingItemId || null,
        period_ym: cr.leg.periodYm,
        net_amount: cr.leg.netAmount,
        vat_amount: cr.leg.vatAmount,
        gross_amount: cr.leg.grossAmount,
        vat_applicable: cr.leg.vatApplicable,
        description: cr.leg.description,
        notes: cr.leg.notes,
        created_by: actor,
      }));
      const { data: insAllocs, error: allocInsErr } = await supabase
        .from("pulse_direct_cost_allocations")
        .insert(allocRows)
        .select("id");
      if (allocInsErr) {
        throw new Error(`Failed saving direct cost allocation ledger: ${allocInsErr.message}`);
      }
      if (Array.isArray(insAllocs)) insertedAllocIds.push(...insAllocs.map((r) => r.id));
    } else if (overheadFallbackEntries.length > 0 || replaceExistingAllocations) {
      const { data: tkiRows } = await supabase
        .from("tenant_key_info")
        .select("key_info_extra")
        .eq("client_id", cid)
        .limit(1);
      const nextExtra =
        tkiRows?.[0]?.key_info_extra && typeof tkiRows[0].key_info_extra === "object"
          ? { ...tkiRows[0].key_info_extra }
          : {};
      const prevList = Array.isArray(nextExtra.directCostOverheadAllocations)
        ? nextExtra.directCostOverheadAllocations
        : [];
      const filtered = replaceExistingAllocations
        ? prevList.filter((a) => a.accounting_direct_cost_id !== acctRow.id)
        : prevList;
      nextExtra.directCostOverheadAllocations = [...filtered, ...overheadFallbackEntries];
      const { error: fbErr } = await supabase
        .from("tenant_key_info")
        .update({ key_info_extra: nextExtra })
        .eq("client_id", cid);
      if (fbErr) throw new Error(`Failed saving overhead allocation fallback: ${fbErr.message}`);
    }
  } catch (writeErr) {
    await rollbackAllocationWrites_();
    throw writeErr;
  }
  }

  // Trigger pure-relational recalc, DirComp recompute, cache invalidation & Sheet Bridge sync
  try {
    await markClientRelationalInputsDirty(cid).catch(() => {});
    await recalculateClientPureRelational({
      clientId: cid,
      clientName: resolvedClientName,
      persist: true,
      dirtyDomains: ["confirmed", "outgoings", "cash"],
    });
  } finally {
    invalidateClientRelationalMasterCache(resolvedClientName);
    invalidateClientNativeMasterCompCache(resolvedClientName);
    await invalidatePmaClientCache(
      sbCtx.clientSheetId,
      sbCtx.masterSheetId,
      ["jobs", "outgoings", "cash", "views", "directcosts"]
    ).catch(() => {});
  }

  await computeAndPersistNativeMasterComparisons(sbCtx, {
    source: "db",
    domains: ["dir"],
  }).catch((err) => {
    console.warn("[billLineAllocationService] DirComp recompute warning:", err?.message || err);
  });

  if (Math.abs(existingSum + legNetSum - billTotals.netGbp) <= 0.02) {
    await resolveAssignedAlertsInMemoryAndCache(null, {
      clientName: resolvedClientName,
      expenseIds: [canonicalExtId],
    }).catch(() => {});
  }

  if (touchedTabs.size > 0 && sbCtx.clientSheetId && sbCtx.sheetBridgeMode === "live") {
    try {
      scheduleOutboundSheetBridgeSync(resolvedClientName, [...touchedTabs]);
    } catch {
      // Non-fatal
    }
  }

  return {
    success: true,
    accountingDirectCostId: acctRow.id,
    externalAppId: canonicalExtId,
    legsCreated: createdRecords.length,
    totalAllocatedNet: ROUND2(existingSum + legNetSum),
    billNetTotal: billTotals.netGbp,
    unallocatedRemainder: ROUND2(billTotals.netGbp - (existingSum + legNetSum)),
    allocations: createdRecords.map((cr) => ({
      targetDomain: cr.targetDomain,
      jobExpenseId: cr.jobExpenseId,
      contractorEntryId: cr.contractorEntryId,
      outgoingItemId: cr.outgoingItemId,
      periodYm: cr.leg.periodYm,
      netAmount: cr.leg.netAmount,
      vatAmount: cr.leg.vatAmount,
      grossAmount: cr.leg.grossAmount,
      accountingLineIds: cr.leg.accountingLineIds,
    })),
  };
}

/**
 * Copies `accounting_direct_cost_id` and `accounting_line_ids` onto moved
 * expense slot rows after a cross-job move reconciles the destination job.
 */
export async function applyMovedExpenseSlotMetadataDirect(
  supabase,
  clientId,
  jobId,
  movedSlotMeta = [],
  relocations = []
) {
  if (!supabase || !clientId || !jobId || !Array.isArray(movedSlotMeta) || movedSlotMeta.length === 0) return;
  try {
    const apStatus = await checkApPhase1SchemaStatus({ supabase });
    const normId = (v) => String(v || "").replace(/^'/, "").trim().toLowerCase();
    const usedIds = new Set();
    for (const meta of movedSlotMeta) {
      const fromVRow = Number(meta.rowOffset) + 2;
      const fromVSlot = Number(meta.slotIndex) + 1;
      const reloc = Array.isArray(relocations)
        ? relocations.find(
            (r) => !r?.isEmpty && Number(r?.fromRow) === fromVRow && Number(r?.fromSlot) === fromVSlot
          )
        : null;
      const targetRowOffset = reloc ? Math.max(0, Number(reloc.toRow) - 2) : Math.max(0, Number(meta.rowOffset) || 0);
      const targetSlotIndex = reloc ? Math.max(0, Number(reloc.toSlot) - 1) : Math.max(0, Number(meta.slotIndex) || 0);
      let { data: placedRow } = await supabase
        .from("pulse_job_expenses")
        .select("id, external_app_id, field_notes, accounting_direct_cost_id")
        .eq("client_id", clientId)
        .eq("job_id", jobId)
        .eq("row_offset", targetRowOffset)
        .eq("slot_index", targetSlotIndex)
        .maybeSingle();
      const wantedAppId = normId(meta.externalAppId);
      if (placedRow?.id && (usedIds.has(placedRow.id) || (wantedAppId && normId(placedRow.external_app_id) !== wantedAppId))) {
        placedRow = null;
      }
      if (!placedRow?.id && wantedAppId) {
        const { data: jobExps } = await supabase
          .from("pulse_job_expenses")
          .select("id, external_app_id, field_notes, accounting_direct_cost_id")
          .eq("client_id", clientId)
          .eq("job_id", jobId)
          .limit(500);
        placedRow =
          (jobExps || []).find(
            (r) =>
              !usedIds.has(r.id) &&
              normId(r.external_app_id) === wantedAppId &&
              (!r.accounting_direct_cost_id || (meta.accountingDirectCostId && r.accounting_direct_cost_id === meta.accountingDirectCostId))
          ) || null;
      }
      if (!placedRow?.id) continue;
      usedIds.add(placedRow.id);
      const metaPatch = {};
      if (meta.accountingDirectCostId && !placedRow.accounting_direct_cost_id) {
        metaPatch.accounting_direct_cost_id = meta.accountingDirectCostId;
      }
      const lineIds = extractDirectCostLineIds({ accounting_line_ids: meta.accountingLineIds });
      if (lineIds.length > 0) {
        Object.assign(
          metaPatch,
          buildDirectCostLineIdsDbPatch(
            { accounting_line_ids: lineIds, field_notes: placedRow.field_notes },
            { typedReady: apStatus.jobExpensesLineAllocReady, existingFieldNotes: placedRow.field_notes }
          )
        );
      }
      if (Object.keys(metaPatch).length > 0) {
        const { error: metaErr } = await supabase
          .from("pulse_job_expenses")
          .update(metaPatch)
          .eq("client_id", clientId)
          .eq("id", placedRow.id);
        if (metaErr) throw metaErr;
      }
    }
  } catch (err) {
    console.warn("[billLineAllocationService] applyMovedExpenseSlotMetadataDirect warning:", err?.message || err);
  }
}
