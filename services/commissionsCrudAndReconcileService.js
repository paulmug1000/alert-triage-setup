// Split module from services/commissionsService.js — verbatim extraction (no logic changes).

import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured } from "./supabaseClient.js";
import { checkCommissionsSchemaStatus, isMissingCommissionsSchemaError } from "./commissionsSchemaStatus.js";
import { computeFyCalendar, loadTenantKeyInfo, upsertTenantKeyInfo } from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { computePayrollTaxesForMonthlySalary } from "./calcEngine/salariesCalc.js";
import { ukTaxYearCodeForYm } from "../utils/payrollCalcCore.js";
import { loadClientYmLookups_ } from "./relationalWorkspaceInputsService.js";
import { applyNormalizedCellWrite_, parseDeliveryFraction_, tryAllocateTemplateSheetRow } from "./relationalWorkspaceCore.js";
import { convertSalariesColMapToSemanticMap, convertSalariesSemanticMapToColMap } from "./phase8BridgeLayoutService.js";
import { checkContractorCategoriesSchemaStatus } from "./contractorCategoriesSchemaStatus.js";
import { planOutgoingsContractorCategoryLayout_, applyContractorCategoryLayoutUpdates_ } from "./contractorCategoriesService.js";
import { isContractorHeaderByLegacySignals } from "../utils/contractorCategoriesHelpers.js";
import { canViewSalariesAndDividends } from "./userPermissions.js";
import { isWave10DirectCostsV2Active, resolveDirectCostsSettings } from "./calcEngine/wave10DirectCostsVersion.js";
import { checkDirectCostsV2SchemaStatus } from "./directCostsV2SchemaStatus.js";
import { resolveSupabaseSheetContext } from "./masterEngineCore.js";
import { clearPortalFeatureFlagsMemoryCache } from "./portalDataService.js";
import { isPlaceholderExpense, sanitizeFormulaInput, sanitizeSpreadsheetTerms } from "../utils/helpers.js";
import { buildPushedDateFields, getLondonTodayYmd } from "../utils/pipelineDateShiftHelpers.js";
import { VALID_CALC_BASES, VALID_PAYEE_TYPES, VALID_PAYMENT_TRIGGERS, VALID_RETAINER_DURATION_MODES, VALID_SPREAD_ANCHORS, VALID_TIMING_OVERRIDE_MODES, addMonthsToYm, computeCommissionAgreementTotal, computeJobFeeAndMarginForCommission, extractCrmCommissionPayeeName, extractCrmCommissionPayeeNames, extractDirectCostSupplierPayees, generateCommissionInstalments, getMonthEndYmd, getTodayLondonYmd, isCopiedToConfirmedFlag, isPrototypeSafeKey, isRetainerJobRow, normalizeClientCommissionsConfig, normalizeLikelihoodPct, normalizePayeeAliasKey, normalizePercentRate, parseCrmCommissionRateOrAmount, parseCrmCommissionTerms, resolveRetainerCommissionPassthroughCosts, round2, splitCommissionRateEvenly, toIsoYmdFromAny, toNum } from "./commissionsScheduleEngine.js";
import { COMMISSION_NOTE_MARKER, ISO_YM_RE, SALARIES_SUBCOL_KEYS, SYSTEM_COMM_ROW_DELIVERY_NAME, SYSTEM_COMM_ROW_NONDELIVERY_NAME, UUID_RE, allocateFreeRowNumForSupabase_, appendAutoCommissionSalaryNote, buildPlaceCommAppId, ensureCommissionExpenseRow_, getSystemCommissionBucket, isAnySystemCommissionExpenseRow_, isEmployeeForecastOverrideMap, isSystemCommissionEmployeeRow, normText, readCommissionActualByYmMap, readPayrollSplitByYmMap, registerExternalPayeeInConfig_, resolveEmployeeMonthlyBaseSalaryForecast, runChunkedParallel_, sanitizeJsonStringField } from "./commissionsSharedHelpers.js";
import { syncClientCommissionsBeforeRecalc } from "./commissionsService.js";
import { formatClientNameDisplay } from "../utils/noClientNameHelpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/commissionsCrudAndReconcileService.js must never run in browser code.");
}

// READ PAYLOADS & JOB TOTALS
// ============================================================================

function computeJobTotalsByJobId(agreements = [], instalments = []) {
  const byJob = {};
  const agrById = new Map(agreements.map((a) => [a.id, a]));

  for (const inst of instalments || []) {
    if (!inst || inst.status === "cancelled") continue;
    const agr = agrById.get(inst.commission_id);
    const jobId = inst.job_id || agr?.job_id || null;
    if (!jobId) continue;
    if (!byJob[jobId]) {
      byJob[jobId] = {
        totalUnweightedCommission: 0,
        totalEffectiveCommission: 0,
        payableCommission: 0,
        paidCommission: 0,
        scheduledCommission: 0,
        pipelineCommission: 0,
        agreementCount: 0,
      };
    }
    const u = round2(toNum(inst.unweighted_amount, 0));
    const e = round2(toNum(inst.effective_amount, 0));
    byJob[jobId].totalUnweightedCommission = round2(byJob[jobId].totalUnweightedCommission + u);
    byJob[jobId].totalEffectiveCommission = round2(byJob[jobId].totalEffectiveCommission + e);
    if (inst.status === "payable") byJob[jobId].payableCommission = round2(byJob[jobId].payableCommission + e);
    else if (inst.status === "paid" || inst.status === "invoiced") byJob[jobId].paidCommission = round2(byJob[jobId].paidCommission + e);
    else if (inst.status === "pipeline") byJob[jobId].pipelineCommission = round2(byJob[jobId].pipelineCommission + e);
    else byJob[jobId].scheduledCommission = round2(byJob[jobId].scheduledCommission + e);
  }

  for (const agr of agreements || []) {
    if (!agr?.job_id) continue;
    if (!byJob[agr.job_id]) {
      byJob[agr.job_id] = {
        totalUnweightedCommission: 0,
        totalEffectiveCommission: 0,
        payableCommission: 0,
        paidCommission: 0,
        scheduledCommission: 0,
        pipelineCommission: 0,
        agreementCount: 0,
      };
    }
    byJob[agr.job_id].agreementCount += 1;
  }

  return byJob;
}

function computeSeriesTotalsBySeriesId(agreements = [], instalments = []) {
  const bySeries = {};
  const agrById = new Map((agreements || []).map((a) => [a.id, a]));

  const ensureEntry = (sid) => {
    if (!bySeries[sid]) {
      bySeries[sid] = {
        totalUnweightedCommission: 0,
        totalEffectiveCommission: 0,
        payableCommission: 0,
        paidCommission: 0,
        scheduledCommission: 0,
        pipelineCommission: 0,
        agreementCount: 0,
      };
    }
    return bySeries[sid];
  };

  for (const inst of instalments || []) {
    if (!inst || inst.status === "cancelled") continue;
    const agr = agrById.get(inst.commission_id);
    const seriesId = agr?.retainer_series_id || null;
    if (!seriesId) continue;
    const target = ensureEntry(seriesId);
    const u = round2(toNum(inst.unweighted_amount, 0));
    const e = round2(toNum(inst.effective_amount, 0));
    target.totalUnweightedCommission = round2(target.totalUnweightedCommission + u);
    target.totalEffectiveCommission = round2(target.totalEffectiveCommission + e);
    if (inst.status === "payable") target.payableCommission = round2(target.payableCommission + e);
    else if (inst.status === "paid" || inst.status === "invoiced") target.paidCommission = round2(target.paidCommission + e);
    else if (inst.status === "pipeline") target.pipelineCommission = round2(target.pipelineCommission + e);
    else target.scheduledCommission = round2(target.scheduledCommission + e);
  }

  for (const agr of agreements || []) {
    if (!agr?.retainer_series_id) continue;
    ensureEntry(agr.retainer_series_id).agreementCount += 1;
  }

  return bySeries;
}

export async function loadClientJobCommissionTotalsMap({ clientId = undefined, supabase: supabaseOverride = null } = {}) {
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!clientId || !supabase) return { schemaReady: false, jobTotalsByJobId: {}, seriesTotalsBySeriesId: {} };
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) return { schemaReady: false, jobTotalsByJobId: {}, seriesTotalsBySeriesId: {} };

  const [agrRes, instRes] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_commissions")
        .select("id, job_id, retainer_series_id")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("id, commission_id, job_id, status, unweighted_amount, effective_amount")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);
  if (agrRes.error || instRes.error) {
    return { schemaReady: false, jobTotalsByJobId: {}, seriesTotalsBySeriesId: {} };
  }
  const agrRows = agrRes.data || [];
  const instRows = instRes.data || [];
  return {
    schemaReady: true,
    jobTotalsByJobId: computeJobTotalsByJobId(agrRows, instRows),
    seriesTotalsBySeriesId: computeSeriesTotalsBySeriesId(agrRows, instRows),
  };
}

export async function loadClientCommissionsPayload({ clientId = undefined, clientName = "", supabase: supabaseOverride = null } = {}) {
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!clientId || !supabase) {
    return {
      schemaReady: false,
      isJobCosting: false,
      wave10DirectCostsActive: false,
      useDirectContractorCosts: false,
      useDirectPassthroughCosts: false,
      settings: normalizeClientCommissionsConfig({}),
      agreements: [],
      instalments: [],
      aliases: [],
      employees: [],
      contractors: [],
      expenseCategories: [],
      externalPayees: [],
      discoveredCrmPayees: [],
      jobTotalsByJobId: {},
      seriesTotalsBySeriesId: {},
      deals: [],
      summary: { totalPayable: 0, totalScheduled: 0, totalPipelineWeighted: 0, totalPaid: 0, unlinkedCount: 0 },
    };
  }
  const [schema, tenantKeyInfo, empRes, outgRes, syncCfg] = await Promise.all([
    checkCommissionsSchemaStatus(supabase),
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
    supabase.from("pulse_employees").select("id, employee_name, role_title, delivery_pct, raw_scalars").eq("client_id", clientId),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_items")
        .select("id, name, section, row_type, category_name, vat_applicable, delivery_pct, sheet_row_num")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    loadTenantConnectorConfig({ clientId, clientName }, { supabase }).catch(() => null),
  ]);

  const availableCrmHeaders = Array.from(
    new Set((Array.isArray(syncCfg?.crm_raw_headers) ? syncCfg.crm_raw_headers : []).map((h) => String(h ?? "").trim()).filter(Boolean))
  );
  const availableLeadSourcesSeed = Array.from(
    new Set(
      [
        ...(Array.isArray(tenantKeyInfo?.lead_sources) ? tenantKeyInfo.lead_sources : []),
        ...(Array.isArray(tenantKeyInfo?.standard_lead_sources) ? tenantKeyInfo.standard_lead_sources : []),
        ...(Array.isArray(tenantKeyInfo?.key_info_extra?.clientLeadSources) ? tenantKeyInfo.key_info_extra.clientLeadSources : []),
      ]
        .map((s) => String(s ?? "").trim())
        .filter(Boolean)
    )
  );

  const settings = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  const isClientJobCosting = String(tenantKeyInfo?.job_costing_style || "").trim().toLowerCase() === "jobcosting";
  const employees = (empRes.data || [])
    .filter((e) => !isSystemCommissionEmployeeRow(e) && String(e?.employee_name || "").trim())
    .map((e) => ({
      id: e.id,
      name: String(e.employee_name || "").trim(),
      roleTitle: String(e.role_title || "").trim(),
      deliveryPct: toNum(e.delivery_pct, 0),
    }));
  const allOutgoingClean = (outgRes.data || []).filter(
    (c) =>
      c?.row_type !== "header" &&
      !isAnySystemCommissionExpenseRow_(c) &&
      String(c?.name || "").trim() &&
      normText(c.name) !== "hide"
  );
  const expenseCategories = allOutgoingClean
    .filter((c) => c.section === "expense" || (Number(c.sheet_row_num) >= 126 && Number(c.sheet_row_num) <= 223))
    .map((c) => ({
      id: c.id,
      name: String(c.name || "").trim(),
      vatApplicable: String(c.vat_applicable || "No").trim(),
      deliveryPct: toNum(c.delivery_pct, 0),
      costType: toNum(c.delivery_pct, 0) >= 0.5 ? "delivery" : "non_delivery",
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const contractors = allOutgoingClean
    .filter((c) => c.section === "contractor" || (Number(c.sheet_row_num) >= 13 && Number(c.sheet_row_num) <= 110))
    .map((c) => ({
      id: c.id,
      name: String(c.name || "").trim(),
      categoryName: String(c.category_name || "").trim(),
      vatApplicable: String(c.vat_applicable || "No").trim(),
      deliveryPct: toNum(c.delivery_pct, 1),
    }));

  const mergeExternalPayeesList = (agrs = [], directCostPayees = []) => {
    const byNorm = /** @type {Map<string, Record<string, any>>} */ (new Map());
    for (const ep of /** @type {Record<string, any>[]} */ (settings.externalPayees || [])) {
      const n = normalizePayeeAliasKey(ep?.name);
      if (n && !byNorm.has(n)) byNorm.set(n, { ...ep, source: ep?.source || "saved" });
    }
    for (const a of agrs || []) {
      if (a?.payee_type !== "contractor") continue;
      const nm = String(a?.payee_display_name || "").trim();
      const n = normalizePayeeAliasKey(nm);
      if (!nm || !n || byNorm.has(n)) continue;
      byNorm.set(n, {
        id: `ext_${n.replace(/[^a-z0-9]+/g, "_").slice(0, 32)}_${byNorm.size + 1}`,
        name: nm,
        vatApplicable: "No",
        defaultCostType: "delivery",
        source: "saved",
      });
    }
    for (const dc of directCostPayees || []) {
      const nm = String(dc?.name || "").trim();
      const n = normalizePayeeAliasKey(nm);
      if (!nm || !n || byNorm.has(n)) continue;
      byNorm.set(n, { ...dc, source: "direct_cost" });
    }
    return [...byNorm.values()].sort((a, b) => a.name.localeCompare(b.name));
  };

  if (!schema.schemaReady) {
    return {
      schemaReady: false,
      isJobCosting: isClientJobCosting,
      wave10DirectCostsActive: isWave10DirectCostsV2Active(tenantKeyInfo),
      useDirectContractorCosts: resolveDirectCostsSettings(tenantKeyInfo).useDirectContractorCosts,
      useDirectPassthroughCosts: resolveDirectCostsSettings(tenantKeyInfo).useDirectPassthroughCosts,
      settings,
      agreements: [],
      instalments: [],
      aliases: [],
      employees,
      contractors,
      expenseCategories,
      externalPayees: mergeExternalPayeesList([], []),
      discoveredCrmPayees: [],
      jobTotalsByJobId: {},
      seriesTotalsBySeriesId: {},
      deals: [],
      availableCrmHeaders,
      availableLeadSources: availableLeadSourcesSeed,
      summary: { totalPayable: 0, totalScheduled: 0, totalPipelineWeighted: 0, totalPaid: 0, unlinkedCount: 0 },
    };
  }

  const mappedPayeeCol = String(settings.crmFieldMappings?.commissionPayee || "").trim();
  const dcV2JobsStatus = await checkDirectCostsV2SchemaStatus({ supabase }).catch(() => ({ jobsReady: false }));
  const jobSelectCols = dcV2JobsStatus?.jobsReady
    ? "id, tab_type, customer_name, job_name, project_code, lead_source, revenue, direct_costs, recharged_expenses, start_date, end_date, no_end_date, likelihood_pct, job_type, uneven_split, retainer_series_id, copied_to_confirmed, is_job_costing, jc_job_revenue, jc_start_date, jc_end_date, jc_contractor_costs, jc_external_costs, jc_prop_succ_fee_pct, job_costing_opt_out, extra_fields"
    : "id, tab_type, customer_name, job_name, project_code, lead_source, revenue, direct_costs, recharged_expenses, start_date, end_date, no_end_date, likelihood_pct, job_type, uneven_split, retainer_series_id, copied_to_confirmed, is_job_costing, jc_job_revenue, jc_start_date, jc_end_date, jc_contractor_costs, jc_external_costs, jc_prop_succ_fee_pct, extra_fields";
  const [agrRes, instRes, aliasRes, jobsRes, seriesRes, accDcRes, crmDealsRes] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_commissions")
        .select("*")
        .eq("client_id", clientId)
        .order("sort_order", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("scheduled_ym", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    supabase.from("pulse_commission_payee_aliases").select("*").eq("client_id", clientId).order("alias_normalized", { ascending: true }),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_jobs")
        .select(jobSelectCols)
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    supabase
      .from("pulse_retainer_series")
      // coupled-select-ok: pre-0096 safe slim select; Wave 10 bucket read comes from pulse_jobs
      .select(
        "id, tab_type, series_type, customer_name, series_name, project_code, base_revenue, base_direct_costs, start_date, end_date, no_end_date"
      )
      .eq("client_id", clientId),
    (async () => {
      try {
        return await fetchAllPagedRows((from, to) =>
          supabase
            .from("accounting_direct_costs")
            .select("id, supplier_name, vat_amount, bill_details")
            .eq("client_id", clientId)
            .order("id", { ascending: true })
            .range(from, to)
        );
      } catch {
        return { data: [] };
      }
    })(),
    mappedPayeeCol
      ? (async () => {
          try {
            return await fetchAllPagedRows((from, to) =>
              supabase
                .from("crm_deals_raw")
                .select("id, raw_payload")
                .eq("client_id", clientId)
                .order("id", { ascending: true })
                .range(from, to)
            );
          } catch {
            return { data: [] };
          }
        })()
      : Promise.resolve({ data: [] }),
  ]);

  if (agrRes.error) throw new Error(`Failed loading commission agreements: ${agrRes.error.message}`);
  if (instRes.error) throw new Error(`Failed loading commission instalments: ${instRes.error.message}`);
  if (aliasRes.error) throw new Error(`Failed loading commission payee aliases: ${aliasRes.error.message}`);

  const agreements = agrRes.data || [];
  const instalments = instRes.data || [];
  const aliases = aliasRes.data || [];
  const isJobCosting = Boolean(isClientJobCosting || (jobsRes.data || []).some((j) => Boolean(j?.is_job_costing)));
  const jobsById = new Map((jobsRes.data || []).map((j) => [j.id, j]));
  const seriesById = new Map((seriesRes.data || []).map((s) => [s.id, s]));
  const empById = new Map(employees.map((e) => [e.id, e]));
  const allOutById = new Map(allOutgoingClean.map((c) => [c.id, c]));
  const expCatById = new Map(expenseCategories.map((c) => [c.id, c]));
  const contrById = new Map(contractors.map((c) => [c.id, c]));
  const directCostPayees = extractDirectCostSupplierPayees(accDcRes?.data || []);
  const externalPayees = mergeExternalPayeesList(agreements, directCostPayees);

  const aliasesByNorm = new Map();
  for (const al of aliases) {
    if (al?.alias_normalized) aliasesByNorm.set(al.alias_normalized, al);
  }
  const employeesByNorm = new Map();
  for (const emp of employees) {
    const k = normalizePayeeAliasKey(emp.name);
    if (k && !employeesByNorm.has(k)) employeesByNorm.set(k, emp);
  }
  const savedExtByNorm = new Map();
  for (const ep of externalPayees) {
    if (ep.source === "direct_cost") continue;
    const k = normalizePayeeAliasKey(ep.name);
    if (k && !savedExtByNorm.has(k)) savedExtByNorm.set(k, ep);
  }
  const contractorsByNorm = new Map();
  for (const c of contractors) {
    const k = normalizePayeeAliasKey(c.name);
    if (k && !contractorsByNorm.has(k)) contractorsByNorm.set(k, c);
  }
  const knownSingleKeys = new Set([
    ...aliasesByNorm.keys(),
    ...employeesByNorm.keys(),
    ...savedExtByNorm.keys(),
    ...contractorsByNorm.keys(),
  ]);

  const headerIndexMap = new Map();
  if (Array.isArray(syncCfg?.crm_raw_headers)) {
    syncCfg.crm_raw_headers.forEach((h, idx) => {
      const cleanH = String(h ?? "").trim().toLowerCase();
      if (cleanH && !headerIndexMap.has(cleanH)) headerIndexMap.set(cleanH, idx);
    });
  }

  const discoveredByNorm = new Map();
  if (mappedPayeeCol) {
    for (const cd of crmDealsRes?.data || []) {
      const rawVal = readCrmDealPayloadField_(cd, mappedPayeeCol, headerIndexMap);
      for (const tok of extractCrmCommissionPayeeNames(rawVal, { knownSingleKeys })) {
        const norm = normalizePayeeAliasKey(tok);
        if (!norm) continue;
        const prev = discoveredByNorm.get(norm);
        if (!prev) {
          discoveredByNorm.set(norm, { name: tok, normalized: norm, dealCount: 1 });
        } else {
          prev.dealCount += 1;
        }
      }
    }
  }
  for (const agr of agreements) {
    if (!agr?.crm_raw_payee && agr?.payee_type !== "unlinked") continue;
    for (const tok of extractCrmCommissionPayeeNames(agr.crm_raw_payee || agr.payee_display_name, { knownSingleKeys })) {
      const norm = normalizePayeeAliasKey(tok);
      if (!norm) continue;
      if (!discoveredByNorm.has(norm)) {
        discoveredByNorm.set(norm, { name: tok, normalized: norm, dealCount: 1 });
      }
    }
  }

  const discoveredCrmPayees = [...discoveredByNorm.values()]
    .map((entry) => {
      const al = aliasesByNorm.get(entry.normalized) || null;
      if (al) {
        const resolvedPayeeName =
          al.payee_type === "employee"
            ? empById.get(al.employee_id)?.name || al.alias_raw || ""
            : settings.aliasTargetNames?.[al.alias_normalized] ||
              contrById.get(al.outgoing_item_id)?.name ||
              expCatById.get(al.outgoing_item_id)?.name ||
              al.alias_raw ||
              "";
        return {
          ...entry,
          status: "aliased",
          resolvedPayeeType: al.payee_type,
          resolvedPayeeName,
        };
      }
      if (employeesByNorm.has(entry.normalized)) {
        const emp = employeesByNorm.get(entry.normalized);
        return {
          ...entry,
          status: "matched",
          resolvedPayeeType: "employee",
          resolvedPayeeName: emp.name,
        };
      }
      if (savedExtByNorm.has(entry.normalized)) {
        const ep = savedExtByNorm.get(entry.normalized);
        return {
          ...entry,
          status: "matched",
          resolvedPayeeType: "contractor",
          resolvedPayeeName: ep.name,
        };
      }
      if (contractorsByNorm.has(entry.normalized)) {
        const contr = contractorsByNorm.get(entry.normalized);
        return {
          ...entry,
          status: "matched",
          resolvedPayeeType: "contractor",
          resolvedPayeeName: contr.name,
        };
      }
      return {
        ...entry,
        status: "unmapped",
        resolvedPayeeType: "",
        resolvedPayeeName: "",
      };
    })
    .sort((a, b) => {
      const aUn = a.status === "unmapped" ? 0 : 1;
      const bUn = b.status === "unmapped" ? 0 : 1;
      if (aUn !== bUn) return aUn - bUn;
      if (b.dealCount !== a.dealCount) return b.dealCount - a.dealCount;
      return a.name.localeCompare(b.name);
    })
    .slice(0, 200);

  const instsByAgrId = new Map();
  for (const inst of instalments) {
    if (!instsByAgrId.has(inst.commission_id)) instsByAgrId.set(inst.commission_id, []);
    instsByAgrId.get(inst.commission_id).push(inst);
  }
  const seriesJobsBySeriesId = new Map();
  for (const j of jobsRes.data || []) {
    if (!j?.retainer_series_id) continue;
    if (!seriesJobsBySeriesId.has(j.retainer_series_id)) seriesJobsBySeriesId.set(j.retainer_series_id, []);
    seriesJobsBySeriesId.get(j.retainer_series_id).push(j);
  }
  for (const list of seriesJobsBySeriesId.values()) {
    list.sort((a, b) => String(a?.start_date || "").localeCompare(String(b?.start_date || "")));
  }

  let totalPayable = 0;
  let totalScheduled = 0;
  let totalPipelineWeighted = 0;
  let totalPaid = 0;
  let unlinkedCount = 0;

  for (const agr of agreements) {
    if (agr.payee_type === "unlinked") unlinkedCount += 1;
  }
  for (const inst of instalments) {
    const amt = round2(toNum(inst.effective_amount, 0));
    if (inst.status === "payable") totalPayable = round2(totalPayable + amt);
    else if (inst.status === "scheduled") totalScheduled = round2(totalScheduled + amt);
    else if (inst.status === "pipeline") totalPipelineWeighted = round2(totalPipelineWeighted + amt);
    else if (inst.status === "paid" || inst.status === "invoiced") totalPaid = round2(totalPaid + amt);
  }

  const commDateRules = tenantKeyInfo?.date_adjustment_rules || {};
  const commTodayYmd = getLondonTodayYmd();

  const enrichedAgreements = agreements.map((agr) => {
    const job = agr.job_id ? jobsById.get(agr.job_id) || null : null;
    const series = agr.retainer_series_id ? seriesById.get(agr.retainer_series_id) || null : null;
    const emp = agr.employee_id ? empById.get(agr.employee_id) || null : null;
    const outItem = agr.outgoing_item_id ? allOutById.get(agr.outgoing_item_id) || null : null;
    const expCat = agr.outgoing_item_id ? expCatById.get(agr.outgoing_item_id) || null : null;
    const contr = agr.outgoing_item_id ? contrById.get(agr.outgoing_item_id) || null : null;
    const agrInsts = instsByAgrId.get(agr.id) || [];
    const activeAgrInstSum = round2(
      agrInsts
        .filter((i) => i && i.status !== "cancelled")
        .reduce((s, i) => s + toNum(i.unweighted_amount ?? i.effective_amount, 0), 0)
    );
    const seriesJobs = series ? seriesJobsBySeriesId.get(series.id) || [] : [];
    const firstSJob = seriesJobs[0] || null;
    const lastSJob = seriesJobs[seriesJobs.length - 1] || null;
    const feeCtx = computeJobFeeAndMarginForCommission(job, undefined, tenantKeyInfo);
    const agrIsJobCosting = Boolean((job ? job.is_job_costing : isJobCosting) || isWave10DirectCostsV2Active(tenantKeyInfo));
    const serExtCosts = series ? resolveRetainerCommissionPassthroughCosts({ job, fallbackJob: firstSJob, allDirectCosts: toNum(series?.base_direct_costs, 0), tenantKeyInfo }) : 0;
    const serDeductibleCosts = series ? serExtCosts : toNum(series?.base_direct_costs, 0);
    const calculatedTotal = series
      ? activeAgrInstSum > 0
        ? activeAgrInstSum
        : computeCommissionAgreementTotal({
            agreement: agr,
            feeRevenue: toNum(series.base_revenue, 0),
            grossMargin: round2(toNum(series.base_revenue, 0) - serDeductibleCosts),
            allDirectMargin: round2(toNum(series.base_revenue, 0) - toNum(series?.base_direct_costs, 0)),
          })
      : computeCommissionAgreementTotal({
          agreement: agr,
          feeRevenue: feeCtx.feeRevenue,
          grossMargin: feeCtx.grossMargin,
          allDirectMargin: feeCtx.allDirectMargin,
        });

    const resolvedPayeeDisplayName =
      agr.payee_type === "employee"
        ? emp?.name || agr.payee_display_name || "Employee"
        : agr.payee_type === "contractor"
          ? expCat
            ? agr.payee_display_name || expCat.name
            : contr?.name || agr.payee_display_name || "External payee"
          : agr.payee_display_name || "Unlinked payee";

    const costType = expCat
      ? expCat.costType
      : outItem
        ? toNum(outItem.delivery_pct, 1) >= 0.5
          ? "delivery"
          : "non_delivery"
        : "delivery";

    const isVarTag = normText(job?.uneven_split).startsWith("[varretainer]");
    const isVariableRetainer = Boolean(series ? normText(series.series_type) === "variable" : isVarTag);
    const isRetainer = Boolean(series || isVarTag || isRetainerJobRow(job));
    const jobRevenue = series
      ? round2(toNum(series.base_revenue, 0))
      : round2(toNum(job?.is_job_costing && job?.jc_job_revenue != null ? job.jc_job_revenue : job?.revenue, 0));
    const jobStartDate = series
      ? String(series.start_date || firstSJob?.start_date || "").trim()
      : String((job?.is_job_costing && job?.jc_start_date ? job.jc_start_date : job?.start_date) || "").trim();
    const rawJobEndDate = series
      ? String(series.end_date || lastSJob?.end_date || "").trim()
      : String((job?.is_job_costing && job?.jc_end_date ? job.jc_end_date : job?.end_date) || "").trim();
    const jobNoEndDate = series ? Boolean(series.no_end_date) : Boolean(job?.no_end_date);
    const jobEndDate = jobNoEndDate ? "No end date" : rawJobEndDate;
    const resolvedJobId = agr.job_id || firstSJob?.id || null;
    const agrPushedFields = normText(agr.tab_type) === "pipeline" ? buildPushedDateFields({ jobType: isRetainer ? "Retainer" : "Project", startDate: jobStartDate, endDate: rawJobEndDate, noEndDate: jobNoEndDate, likelihoodPct: series ? (firstSJob?.likelihood_pct ?? 0.5) : (job?.likelihood_pct ?? 0.5), copiedToConfirmed: Boolean((job && isCopiedToConfirmedFlag(job.copied_to_confirmed)) || (firstSJob && isCopiedToConfirmedFlag(firstSJob.copied_to_confirmed))), dateRules: commDateRules, isPipeline: true, todayYmd: commTodayYmd }) : {};

    return {
      id: agr.id,
      clientId: agr.client_id,
      jobId: resolvedJobId,
      retainerSeriesId: agr.retainer_series_id,
      tabType: agr.tab_type,
      isRetainer,
      isVariableRetainer,
      isJobCosting: agrIsJobCosting,
      externalCosts: series ? serExtCosts : feeCtx.externalCosts || 0,
      jobRevenue,
      jobStartDate,
      jobEndDate,
      jobNoEndDate,
      ...agrPushedFields,
      payeeType: agr.payee_type,
      employeeId: agr.employee_id,
      outgoingItemId: agr.outgoing_item_id,
      expenseItemId: expCat?.id || null,
      expenseCategoryName: expCat?.name || "",
      costType,
      payeeDisplayName: resolvedPayeeDisplayName,
      calcBasis: agr.calc_basis,
      ratePct: toNum(agr.rate_pct, 0),
      fixedAmount: toNum(agr.fixed_amount, 0),
      calculatedTotal,
      paymentTrigger: agr.payment_trigger,
      spreadMonths: Number(agr.spread_months) || 1,
      spreadAnchor: agr.spread_anchor || "confirmation",
      retainerDurationMode: agr.retainer_duration_mode || "ongoing",
      retainerDurationMonths: agr.retainer_duration_months ?? null,
      timingOverrideMode: agr.timing_override_mode || "inherit",
      timingCutoffDay: agr.timing_cutoff_day ?? null,
      timingLagDays: agr.timing_lag_days ?? null,
      customSchedule: Array.isArray(agr.custom_schedule) ? agr.custom_schedule : [],
      source: agr.source || "manual",
      crmLocked: Boolean(agr.crm_locked),
      crmRawPayee: agr.crm_raw_payee || "",
      crmRawRate: agr.crm_raw_rate || "",
      crmRawTerms: agr.crm_raw_terms || "",
      notes: agr.notes || "",
      customerName: job?.customer_name || series?.customer_name || "",
      jobName: job?.job_name || series?.series_name || "",
      projectCode: job?.project_code || series?.project_code || "",
      instalmentCount: agrInsts.length,
      updatedAt: agr.updated_at,
    };
  });

  const agrMap = new Map(enrichedAgreements.map((a) => [a.id, a]));
  const enrichedInstalments = instalments.map((inst) => {
    const agr = agrMap.get(inst.commission_id) || null;
    const job = inst.job_id ? jobsById.get(inst.job_id) || null : null;
    const isVarTag = normText(job?.uneven_split).startsWith("[varretainer]");
    const isVariableRetainer = Boolean(agr?.isVariableRetainer || isVarTag);
    const isRetainer = Boolean(
      agr?.isRetainer || agr?.retainerSeriesId || job?.retainer_series_id || isVarTag || isRetainerJobRow(job)
    );
    const rawInstJobRev = job
      ? round2(toNum(job?.is_job_costing && job?.jc_job_revenue != null ? job.jc_job_revenue : job?.revenue, 0))
      : null;
    const jobRevenue =
      rawInstJobRev !== null && (rawInstJobRev > 0 || agr?.jobRevenue === undefined || agr?.jobRevenue === null)
        ? rawInstJobRev
        : (agr?.jobRevenue ?? null);
    return {
      id: inst.id,
      commissionId: inst.commission_id,
      jobId: inst.job_id || agr?.jobId || null,
      retainerSeriesId: agr?.retainerSeriesId || job?.retainer_series_id || null,
      retainerPeriodId: inst.retainer_period_id,
      isRetainer,
      isVariableRetainer,
      jobRevenue,
      jobInvoiceId: inst.job_invoice_id,
      accountingDirectCostId: inst.accounting_direct_cost_id,
      instalmentIndex: Number(inst.instalment_index) || 0,
      status: inst.status,
      triggerDate: inst.trigger_date || "",
      scheduledYm: inst.scheduled_ym || "",
      paymentDate: inst.payment_date || "",
      unweightedAmount: round2(toNum(inst.unweighted_amount, 0)),
      likelihoodPct: toNum(inst.likelihood_pct, 1),
      effectiveAmount: round2(toNum(inst.effective_amount, 0)),
      isManualOverride: Boolean(inst.is_manual_override),
      overrideYm: inst.override_ym || "",
      overridePaymentDate: inst.override_payment_date || "",
      overrideAmount: inst.override_amount ?? null,
      paidMonthYm: inst.paid_month_ym || "",
      paidDate: inst.paid_date || "",
      externalBillId: inst.external_bill_id || "",
      description: inst.description || "",
      payeeType: agr?.payeeType || "contractor",
      payeeDisplayName: agr?.payeeDisplayName || "",
      expenseCategoryName: agr?.expenseCategoryName || "",
      costType: agr?.costType || "delivery",
      customerName: job?.customer_name || agr?.customerName || "",
      jobName: job?.job_name || agr?.jobName || "",
      projectCode: job?.project_code || agr?.projectCode || "",
      tabType: job?.tab_type || agr?.tabType || "confirmed",
    };
  });

  const deals = [];
  const addedSeriesIds = new Set();
  for (const s of seriesRes.data || []) {
    if (!s?.id) continue;
    addedSeriesIds.add(s.id);
    const serTab = normText(s.tab_type) === "pipeline" ? "pipeline" : "confirmed";
    const feeRev = round2(toNum(s.base_revenue, 0));
    const directCosts = round2(toNum(s.base_direct_costs, 0));
    const seriesJobs = seriesJobsBySeriesId.get(s.id) || [];
    if (serTab === "pipeline" && seriesJobs.length > 0 && seriesJobs.every((sj) => isCopiedToConfirmedFlag(sj.copied_to_confirmed))) continue;
    const firstSeriesJob = seriesJobs[0] || null;
    const lastSeriesJob = seriesJobs[seriesJobs.length - 1] || null;
    const serNoEnd = Boolean(s.no_end_date);
    const serStart = String(s.start_date || firstSeriesJob?.start_date || "").trim();
    const serEnd = serNoEnd ? "No end date" : String(s.end_date || lastSeriesJob?.end_date || "").trim();
    const serExtCosts = resolveRetainerCommissionPassthroughCosts({ job: firstSeriesJob, allDirectCosts: directCosts, tenantKeyInfo });
    const serLikelihood = serTab === "pipeline" ? normalizeLikelihoodPct(firstSeriesJob?.likelihood_pct ?? 0.5, "pipeline") : 1;
    const serPushedFields = serTab === "pipeline" ? buildPushedDateFields({ jobType: "Retainer", startDate: serStart, endDate: serNoEnd ? "" : String(s.end_date || lastSeriesJob?.end_date || "").trim(), noEndDate: serNoEnd, likelihoodPct: serLikelihood, copiedToConfirmed: false, dateRules: commDateRules, isPipeline: true, todayYmd: commTodayYmd }) : {};
    deals.push({
      dealKey: `series:${s.id}`,
      jobId: firstSeriesJob?.id || null,
      retainerSeriesId: s.id,
      tabType: serTab,
      isRetainer: true,
      isVariableRetainer: normText(s.series_type) === "variable",
      isJobCosting,
      customerName: String(s.customer_name || "").trim(),
      jobName: String(s.series_name || "").trim(),
      projectCode: String(s.project_code || "").trim(),
      startDate: serStart,
      endDate: serEnd,
      noEndDate: serNoEnd,
      ...serPushedFields,
      feeRevenue: feeRev,
      rechargedExpenses: 0,
      directCosts,
      externalCosts: serExtCosts,
      grossMargin: round2(feeRev - (isJobCosting ? serExtCosts : directCosts)),
      likelihoodPct: serLikelihood,
    });
  }
  for (const j of jobsRes.data || []) {
    if (!j?.id) continue;
    if (j.retainer_series_id && addedSeriesIds.has(j.retainer_series_id)) continue;
    const jTab = normText(j.tab_type) === "pipeline" ? "pipeline" : "confirmed";
    if (jTab === "pipeline" && isCopiedToConfirmedFlag(j.copied_to_confirmed)) continue;
    const feeCtx = computeJobFeeAndMarginForCommission(j, undefined, tenantKeyInfo);
    const isVarTag = normText(j.uneven_split).startsWith("[varretainer]");
    const isRet = Boolean(j.retainer_series_id || isVarTag || isRetainerJobRow(j));
    const jNoEnd = Boolean(j.no_end_date);
    const jStart = String((j.is_job_costing && j.jc_start_date ? j.jc_start_date : j.start_date) || "").trim();
    const rawJEnd = String((j.is_job_costing && j.jc_end_date ? j.jc_end_date : j.end_date) || "").trim();
    const jEnd = jNoEnd ? "No end date" : rawJEnd;
    const jLikelihood = jTab === "pipeline" ? normalizeLikelihoodPct(j.likelihood_pct, "pipeline") : 1;
    const jPushedFields = jTab === "pipeline" ? buildPushedDateFields({ jobType: isRet ? "Retainer" : "Project", startDate: jStart, endDate: rawJEnd, noEndDate: jNoEnd, likelihoodPct: jLikelihood, copiedToConfirmed: false, dateRules: commDateRules, isPipeline: true, todayYmd: commTodayYmd }) : {};
    deals.push({
      dealKey: `job:${j.id}`,
      jobId: j.id,
      retainerSeriesId: j.retainer_series_id || null,
      tabType: jTab,
      isRetainer: isRet,
      isVariableRetainer: isVarTag,
      isJobCosting: Boolean(j.is_job_costing || isJobCosting),
      customerName: String(j.customer_name || "").trim(),
      jobName: String(j.job_name || "").trim(),
      projectCode: String(j.project_code || "").trim(),
      startDate: jStart,
      endDate: jEnd,
      noEndDate: jNoEnd,
      ...jPushedFields,
      feeRevenue: feeCtx.feeRevenue,
      rechargedExpenses: round2(toNum(j.recharged_expenses, 0)),
      directCosts: feeCtx.directCosts,
      externalCosts: feeCtx.externalCosts || 0,
      grossMargin: feeCtx.grossMargin,
      likelihoodPct: jLikelihood,
    });
  }

  const availableLeadSources = Array.from(
    new Set([
      ...availableLeadSourcesSeed,
      ...(jobsRes.data || []).map((j) => String(j?.lead_source || "").trim()).filter(Boolean),
    ])
  ).sort((a, b) => a.localeCompare(b));

  return {
    schemaReady: true,
    clientId,
    clientName: clientName || tenantKeyInfo?.client_name || "",
    isJobCosting,
    wave10DirectCostsActive: isWave10DirectCostsV2Active(tenantKeyInfo),
    useDirectContractorCosts: resolveDirectCostsSettings(tenantKeyInfo).useDirectContractorCosts,
    useDirectPassthroughCosts: resolveDirectCostsSettings(tenantKeyInfo).useDirectPassthroughCosts,
    settings,
    availableCrmHeaders,
    availableLeadSources,
    agreements: enrichedAgreements,
    instalments: enrichedInstalments,
    aliases: aliases.map((al) => ({
      id: al.id,
      aliasRaw: al.alias_raw,
      aliasNormalized: al.alias_normalized,
      payeeType: al.payee_type,
      employeeId: al.employee_id,
      outgoingItemId: al.outgoing_item_id,
      resolvedPayeeName:
        al.payee_type === "employee"
          ? empById.get(al.employee_id)?.name || ""
          : settings.aliasTargetNames?.[al.alias_normalized] ||
            contrById.get(al.outgoing_item_id)?.name ||
            expCatById.get(al.outgoing_item_id)?.name ||
            al.alias_raw ||
            "",
    })),
    employees,
    contractors,
    expenseCategories,
    externalPayees,
    discoveredCrmPayees,
    deals,
    jobTotalsByJobId: computeJobTotalsByJobId(agreements, instalments),
    seriesTotalsBySeriesId: computeSeriesTotalsBySeriesId(agreements, instalments),
    summary: {
      totalPayable,
      totalScheduled,
      totalPipelineWeighted,
      totalPaid,
      unlinkedCount,
    },
  };
}

// ============================================================================
// MUTATIONS (CRUD, OVERRIDES, INLINE CONTRACTOR CREATION, SETTINGS, ALIASES)
// ============================================================================

async function createInlineCommissionContractor_({
  supabase,
  clientId,
  clientName,
  vendorName,
  vatFlag = "No",
  invTiming = "Curr",
  payTiming = "Curr",
  deliveryPct = 1,
  categoryName = "Commissions",
}) {
  const cleanName = String(vendorName || "").trim();
  if (!cleanName) throw Object.assign(new Error("Contractor name is required."), { statusCode: 400 });

  const [{ schemaReady: catSchemaReady }, { data: contractorsRaw, error: fetchErr }] = await Promise.all([
    checkContractorCategoriesSchemaStatus(supabase),
    fetchAllPagedRows((from, to) =>
      supabase.from("pulse_outgoing_items").select("*").eq("client_id", clientId).order("id", { ascending: true }).range(from, to)
    ),
  ]);
  if (fetchErr) throw new Error(`Failed loading contractors: ${fetchErr.message}`);

  const contractors = (contractorsRaw || []).filter(
    (row) => row?.section === "contractor" || (Number(row?.sheet_row_num) >= 13 && Number(row?.sheet_row_num) <= 110)
  );
  const existingMatch = contractors.find(
    (c) => c?.row_type !== "header" && normText(c?.name) === cleanName.toLowerCase()
  );
  if (existingMatch?.id) return existingMatch;

  const sbCtx = await resolveSupabaseSheetContext({ clientId, clientName }).catch(() => ({
    clientId,
    clientName,
  }));

  let newRow = null;
  let sortOrder = 111;
  let resolvedCategoryName = "";

  const hasAnyHeaders = contractors.some(
    (row) => row?.row_type === "header" || (!row?.row_type && isContractorHeaderByLegacySignals(row))
  );
  if (catSchemaReady && (hasAnyHeaders || categoryName)) {
    const plan = planOutgoingsContractorCategoryLayout_({
      existingRows: contractors,
      operation: { type: "add_contractor", categoryName: String(categoryName || "Commissions").trim() },
    });
    newRow = plan.targetRow;
    sortOrder = plan.sortOrder;
    resolvedCategoryName = plan.resolvedCategoryName;
    if (plan.rowMoves.length > 0 || plan.itemUpdates.length > 0 || plan.obsoleteEmptyRowIds.length > 0) {
      await applyContractorCategoryLayoutUpdates_({
        supabase,
        sbCtx,
        rowMoves: plan.rowMoves,
        itemUpdates: plan.itemUpdates,
        obsoleteEmptyRowIds: plan.obsoleteEmptyRowIds,
        reordered: plan.reordered,
      });
    }
  } else {
    newRow = await tryAllocateTemplateSheetRow(sbCtx, "outgoings", 13, 110);
    if (newRow !== null) {
      sortOrder = newRow;
    } else {
      const maxSort = contractors.reduce((m, c) => Math.max(m, Number(c?.sort_order) || 110), 110);
      sortOrder = maxSort + 1;
    }
  }

  const cleanDelPct = Math.max(0, Math.min(1, toNum(deliveryPct, 1)));
  const pctStr = `${Math.round(cleanDelPct * 10000) / 100}%`;
  const rawScalars = {};
  const customFormulas = {};
  const r0 = newRow !== null ? newRow - 1 : 12;

  applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(cleanName));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, sanitizeFormulaInput(String(vatFlag || "No")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, sanitizeFormulaInput(String(invTiming || "Curr")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, sanitizeFormulaInput(String(payTiming || "Curr")));
  applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, pctStr);

  const insertPayload = {
    client_id: clientId,
    client_name: clientName || sbCtx.clientName || "",
    section: "contractor",
    ...(catSchemaReady ? { row_type: "item", category_name: resolvedCategoryName } : {}),
    sort_order: sortOrder,
    sheet_row_num: newRow,
    name: cleanName,
    vat_applicable: String(vatFlag || "No").trim() || "No",
    invoice_timing: String(invTiming || "Curr").trim() || "Curr",
    payment_timing: String(payTiming || "Curr").trim() || "Curr",
    delivery_pct: parseDeliveryFraction_(pctStr, 1),
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: {},
    monthly_ym_amounts: {},
    fy_totals: {},
    raw_scalars: rawScalars,
    custom_formulas: customFormulas,
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  };

  const { data: inserted, error: insErr } = await supabase
    .from("pulse_outgoing_items")
    .insert(insertPayload)
    .select("*")
    .single();
  if (insErr) throw new Error(`Failed creating inline commission contractor: ${insErr.message}`);
  return inserted;
}

export async function upsertClientJobCommission({
  clientId = undefined,
  clientName = "",
  payload = /** @type {Record<string, any>} */ ({}),
  userEmail = "",
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    throw Object.assign(new Error("Valid clientId UUID is required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }

  const tenantKeyInfo = await loadTenantKeyInfo(clientId, { supabase }).catch(() => null);
  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);

  const commissionId = payload.id && UUID_RE.test(String(payload.id)) ? String(payload.id) : null;
  const jobId = payload.jobId && UUID_RE.test(String(payload.jobId)) ? String(payload.jobId) : null;
  const retainerSeriesId =
    payload.retainerSeriesId && UUID_RE.test(String(payload.retainerSeriesId)) ? String(payload.retainerSeriesId) : null;

  if (!jobId && !retainerSeriesId) {
    throw Object.assign(new Error("Either jobId or retainerSeriesId is required."), { statusCode: 400 });
  }

  // Verify job / retainer series belongs to this clientId
  let resolvedTabType = String(payload.tabType || "confirmed").trim().toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
  if (jobId) {
    const { data: jobRow, error: jobErr } = await supabase
      .from("pulse_jobs")
      .select("id, tab_type, retainer_series_id")
      .eq("client_id", clientId)
      .eq("id", jobId)
      .maybeSingle();
    if (jobErr || !jobRow) throw Object.assign(new Error("Job not found for this client."), { statusCode: 404 });
    resolvedTabType = normText(jobRow.tab_type) === "pipeline" ? "pipeline" : "confirmed";
  } else if (retainerSeriesId) {
    const { data: serRow, error: serErr } = await supabase
      .from("pulse_retainer_series")
      .select("id, tab_type")
      .eq("client_id", clientId)
      .eq("id", retainerSeriesId)
      .maybeSingle();
    if (serErr || !serRow) throw Object.assign(new Error("Retainer series not found for this client."), { statusCode: 404 });
    resolvedTabType = normText(serRow.tab_type) === "pipeline" ? "pipeline" : "confirmed";
  }

  let payeeType = String(payload.payeeType || "contractor").trim().toLowerCase();
  if (!VALID_PAYEE_TYPES.has(payeeType)) {
    throw Object.assign(new Error("Invalid payeeType."), { statusCode: 400 });
  }

  let employeeId = payload.employeeId && UUID_RE.test(String(payload.employeeId)) ? String(payload.employeeId) : null;
  let outgoingItemId =
    payload.outgoingItemId && UUID_RE.test(String(payload.outgoingItemId)) ? String(payload.outgoingItemId) : null;
  let payeeDisplayName = sanitizeJsonStringField(payload.externalPayeeName || payload.payeeDisplayName || payload.newContractorName || "");

  if (payeeType === "employee") {
    if (!employeeId) throw Object.assign(new Error("employeeId is required for employee commissions."), { statusCode: 400 });
    const { data: empRow, error: empErr } = await supabase
      .from("pulse_employees")
      .select("id, employee_name, raw_scalars")
      .eq("client_id", clientId)
      .eq("id", employeeId)
      .maybeSingle();
    if (empErr || !empRow || isSystemCommissionEmployeeRow(empRow)) {
      throw Object.assign(new Error("Selected employee was not found."), { statusCode: 404 });
    }
    payeeDisplayName = empRow.employee_name || payeeDisplayName;
    outgoingItemId = null;
  } else if (payeeType === "contractor") {
    const requestedDelFrac =
      payload.newContractorDeliveryPct !== undefined && payload.newContractorDeliveryPct !== null
        ? toNum(payload.newContractorDeliveryPct, clientConfig.defaultPayeeDeliveryPct)
        : clientConfig.defaultPayeeDeliveryPct;
    const requestedCostType =
      String(payload.costType || "").trim().toLowerCase() === "non_delivery" || requestedDelFrac < 0.5
        ? "non_delivery"
        : "delivery";
    const requestedVat = String(payload.newContractorVat || "No").trim() || "No";

    if (outgoingItemId) {
      const { data: outRow, error: outErr } = await supabase
        .from("pulse_outgoing_items")
        .select("id, name, section, vat_applicable, delivery_pct")
        .eq("client_id", clientId)
        .eq("id", outgoingItemId)
        .maybeSingle();
      if (outErr || !outRow || (outRow.section !== "expense" && outRow.section !== "contractor")) {
        throw Object.assign(new Error("Selected cost category or payee was not found."), { statusCode: 404 });
      }
      if (outRow.section === "expense") {
        if (!payeeDisplayName) {
          throw Object.assign(new Error("External payee name is required."), { statusCode: 400 });
        }
      } else if (payload.expenseItemId || String(payload.externalPayeeName || "").trim()) {
        payeeDisplayName = payeeDisplayName || outRow.name;
        const resolvedExpRow = await ensureCommissionExpenseRow_({
          supabase,
          clientId,
          clientName,
          costType:
            String(payload.costType || "").trim()
              ? requestedCostType
              : toNum(outRow.delivery_pct, 1) >= 0.5
                ? "delivery"
                : "non_delivery",
          preferredItemId: payload.expenseItemId || null,
          clientConfig,
          vatFlag: outRow.vat_applicable || requestedVat,
        });
        outgoingItemId = resolvedExpRow.id;
      } else {
        // Backwards-compatible legacy contractor row when caller explicitly picked a contractor outgoingItemId
        payeeDisplayName = payeeDisplayName || outRow.name;
      }
    } else {
      if (!payeeDisplayName) {
        throw Object.assign(new Error("External payee name is required."), { statusCode: 400 });
      }
      const resolvedExpRow = await ensureCommissionExpenseRow_({
        supabase,
        clientId,
        clientName,
        costType: requestedCostType,
        preferredItemId: payload.expenseItemId || null,
        clientConfig,
        vatFlag: requestedVat,
      });
      outgoingItemId = resolvedExpRow.id;
    }

    await registerExternalPayeeInConfig_({
      supabase,
      clientId,
      clientName,
      payeeName: payeeDisplayName,
      vatFlag: requestedVat,
      defaultCostType: requestedCostType,
      ...(requestedCostType === "delivery"
        ? { deliveryExpenseItemId: outgoingItemId }
        : { nonDeliveryExpenseItemId: outgoingItemId }),
    }).catch(() => {});
    employeeId = null;
  } else {
    employeeId = null;
    outgoingItemId = null;
  }

  const calcBasis = String(payload.calcBasis || "pct_fee_revenue").trim();
  if (!VALID_CALC_BASES.has(calcBasis)) {
    throw Object.assign(new Error("Invalid calcBasis."), { statusCode: 400 });
  }
  const ratePct = calcBasis === "fixed_amount" ? 0 : Math.max(0, Math.min(1, normalizePercentRate(payload.ratePct)));
  const fixedAmount =
    calcBasis === "fixed_amount" ? round2(Math.max(0, Math.min(10_000_000, toNum(payload.fixedAmount, 0)))) : 0;

  const paymentTrigger = String(payload.paymentTrigger || clientConfig.defaultPaymentTrigger).trim();
  if (!VALID_PAYMENT_TRIGGERS.has(paymentTrigger)) {
    throw Object.assign(new Error("Invalid paymentTrigger."), { statusCode: 400 });
  }
  const spreadMonths = Math.max(
    1,
    Math.min(
      120,
      Math.trunc(
        toNum(
          payload.spreadMonths,
          paymentTrigger === "monthly_spread" ? clientConfig.defaultSpreadMonths : 1
        )
      )
    )
  );
  const spreadAnchor = VALID_SPREAD_ANCHORS.has(String(payload.spreadAnchor || "").trim())
    ? String(payload.spreadAnchor).trim()
    : paymentTrigger === "monthly_spread"
      ? clientConfig.defaultSpreadAnchor || "confirmation"
      : "confirmation";

  const retainerDurationMode = VALID_RETAINER_DURATION_MODES.has(String(payload.retainerDurationMode || "").trim())
    ? String(payload.retainerDurationMode).trim()
    : clientConfig.defaultRetainerDurationMode || "ongoing";
  const retainerDurationMonths =
    retainerDurationMode === "first_x_months"
      ? Math.max(
          1,
          Math.min(
            120,
            Math.trunc(toNum(payload.retainerDurationMonths, clientConfig.defaultRetainerDurationMonths || 12))
          )
        )
      : null;

  const timingOverrideMode = VALID_TIMING_OVERRIDE_MODES.has(String(payload.timingOverrideMode || "").trim())
    ? String(payload.timingOverrideMode).trim()
    : "inherit";
  const timingCutoffDay =
    timingOverrideMode === "cutoff_day" && payload.timingCutoffDay != null
      ? Math.max(1, Math.min(31, Math.trunc(toNum(payload.timingCutoffDay, clientConfig.employeePayrollCutoffDay))))
      : null;
  const timingLagDays =
    timingOverrideMode === "days_after_trigger" && payload.timingLagDays != null
      ? Math.max(0, Math.min(365, Math.trunc(toNum(payload.timingLagDays, 0))))
      : null;

  const customSchedule = Array.isArray(payload.customSchedule)
    ? payload.customSchedule.slice(0, 48).map((m) => ({
        label: sanitizeJsonStringField(m?.label || ""),
        sharePct: m?.sharePct !== undefined && m?.sharePct !== "" ? toNum(m.sharePct, 0) : undefined,
        fixedAmount: m?.fixedAmount !== undefined && m?.fixedAmount !== "" ? round2(toNum(m.fixedAmount, 0)) : undefined,
        targetYm: ISO_YM_RE.test(String(m?.targetYm || "").trim()) ? String(m.targetYm).trim() : "",
        paymentDate: toIsoYmdFromAny(m?.paymentDate, ""),
      }))
    : [];

  const existingAgreement =
    commissionId
      ? (
          await supabase
            .from("pulse_job_commissions")
            .select("id, source, crm_locked")
            .eq("client_id", clientId)
            .eq("id", commissionId)
            .maybeSingle()
        )?.data || null
      : null;

  const resolvedCrmLocked =
    payload.crmLocked !== undefined
      ? Boolean(payload.crmLocked)
      : existingAgreement && existingAgreement.source && existingAgreement.source !== "manual"
        ? true
        : Boolean(existingAgreement?.crm_locked);

  const rowPayload = {
    client_id: clientId,
    client_name: clientName || tenantKeyInfo?.client_name || "",
    job_id: jobId,
    retainer_series_id: retainerSeriesId,
    tab_type: resolvedTabType,
    payee_type: payeeType,
    employee_id: employeeId,
    outgoing_item_id: outgoingItemId,
    payee_display_name: payeeDisplayName,
    calc_basis: calcBasis,
    rate_pct: ratePct,
    fixed_amount: fixedAmount,
    payment_trigger: paymentTrigger,
    spread_months: spreadMonths,
    spread_anchor: spreadAnchor,
    retainer_duration_mode: retainerDurationMode,
    retainer_duration_months: retainerDurationMonths,
    timing_override_mode: timingOverrideMode,
    timing_cutoff_day: timingCutoffDay,
    timing_lag_days: timingLagDays,
    custom_schedule: customSchedule,
    notes: sanitizeJsonStringField(payload.notes || "").slice(0, 500),
    crm_locked: resolvedCrmLocked,
    ...(commissionId ? {} : { source: "manual", created_by: String(userEmail || "").trim() }),
  };

  let savedId = commissionId;
  if (commissionId) {
    const { data: updated, error: updErr } = await supabase
      .from("pulse_job_commissions")
      .update(rowPayload)
      .eq("client_id", clientId)
      .eq("id", commissionId)
      .select("id")
      .maybeSingle();
    if (updErr) throw new Error(`Failed updating commission agreement: ${updErr.message}`);
    if (!updated) throw Object.assign(new Error("Commission agreement not found."), { statusCode: 404 });
  } else {
    const { data: inserted, error: insErr } = await supabase
      .from("pulse_job_commissions")
      .insert(rowPayload)
      .select("id")
      .single();
    if (insErr) throw new Error(`Failed creating commission agreement: ${insErr.message}`);
    savedId = inserted.id;
  }

  const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
  return {
    success: true,
    commissionId: savedId,
    syncRes,
  };
}

export async function deleteClientJobCommission({ clientId = undefined, clientName = "", commissionId = undefined, supabase: supabaseOverride = null } = {}) {
  if (!clientId || !UUID_RE.test(String(clientId)) || !commissionId || !UUID_RE.test(String(commissionId))) {
    throw Object.assign(new Error("Valid clientId and commissionId UUIDs are required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }

  const { data: existingInsts } = await fetchAllPagedRows(() =>
    supabase
      .from("pulse_job_commission_instalments")
      .select("id")
      .eq("client_id", clientId)
      .eq("commission_id", commissionId).order("id", { ascending: true })
  );
  const instIds = (existingInsts || []).map((i) => i.id).filter(Boolean);
  if (instIds.length > 0) {
    const { error: delEntErr } = await supabase
      .from("pulse_contractor_entries")
      .delete()
      .eq("client_id", clientId)
      .in("commission_instalment_id", instIds);
    if (delEntErr) throw new Error(`Failed deleting commission contractor entries: ${delEntErr.message}`);
  }

  const { error: delErr } = await supabase
    .from("pulse_job_commissions")
    .delete()
    .eq("client_id", clientId)
    .eq("id", commissionId);
  if (delErr) throw new Error(`Failed deleting commission agreement: ${delErr.message}`);

  const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
  return { success: true, deletedId: commissionId, syncRes };
}

async function applyPayrollImportCommissionSplitForMonth_({
  supabase,
  clientId,
  clientName = "",
  payrollSplitMonthYm = "",
  markedPaidIds = [],
}) {
  const ym = String(payrollSplitMonthYm || "").trim();
  if (!ISO_YM_RE.test(ym) || !Array.isArray(markedPaidIds) || markedPaidIds.length === 0) {
    return { splitCount: 0, splitEmployees: [] };
  }

  const [tenantKeyInfo, ymLookups, empRes, agrRes, instRes] = await Promise.all([
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
    loadClientYmLookups_({ clientId, clientName }, supabase).catch(() => null),
    supabase.from("pulse_employees").select("*").eq("client_id", clientId),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_commissions")
        .select("*")
        .eq("client_id", clientId)
        .eq("payee_type", "employee")
        .order("id", { ascending: true })
        .range(from, to)
    ),
    supabase
      .from("pulse_job_commission_instalments")
      .select("*")
      .eq("client_id", clientId)
      .in("id", markedPaidIds),
  ]);

  const employees = empRes.data || [];
  const agreementsById = new Map((agrRes.data || []).map((a) => [a.id, a]));
  const paidInsts = instRes.data || [];
  const empById = new Map(employees.filter((e) => !isSystemCommissionEmployeeRow(e)).map((e) => [e.id, e]));
  const fyCalendar = tenantKeyInfo?.fy_start_date
    ? computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount: Math.max(3, Number(tenantKeyInfo?.fy_count) || 3) })
    : null;
  const salLookup = ymLookups?.Salaries || { colToKey: new Map(), keyToCol: new Map(), baseYmToCol: new Map() };
  const startColIdx = salLookup?.baseYmToCol?.get(ym);
  const ukTaxYearCode = fyCalendar?.monthByYm?.get(ym)?.ukTaxYearCode || ukTaxYearCodeForYm(ym);

  const groupedByEmp = new Map();
  for (const inst of paidInsts) {
    if (!inst || inst.status !== "paid") continue;
    const agr = agreementsById.get(inst.commission_id);
    if (!agr || agr.payee_type !== "employee" || !agr.employee_id) continue;
    const targetPaidYm = ISO_YM_RE.test(String(inst.paid_month_ym || "").trim())
      ? String(inst.paid_month_ym).trim()
      : String(inst.scheduled_ym || "").trim();
    if (targetPaidYm !== ym) continue;
    if (!groupedByEmp.has(agr.employee_id)) groupedByEmp.set(agr.employee_id, []);
    groupedByEmp.get(agr.employee_id).push(inst);
  }

  if (groupedByEmp.size === 0) return { splitCount: 0, splitEmployees: [] };

  const bucketAdd7 = {
    delivery: [0, 0, 0, 0, 0, 0, 0],
    non_delivery: [0, 0, 0, 0, 0, 0, 0],
  };
  const bucketLines = { delivery: [], non_delivery: [] };
  const splitEmployees = [];
  let splitCount = 0;

  for (const [empId, instList] of groupedByEmp.entries()) {
    const emp = empById.get(empId);
    if (!emp) continue;
    const rawScalars = emp.raw_scalars && typeof emp.raw_scalars === "object" ? { ...emp.raw_scalars } : {};
    const forecastMap = isEmployeeForecastOverrideMap(rawScalars);
    if (forecastMap[ym]) continue;

    const splitMap = readPayrollSplitByYmMap(rawScalars);
    const prevSplit = splitMap[ym] || { instalmentIds: [], delta7: [0, 0, 0, 0, 0, 0, 0] };
    const alreadySplitSet = new Set(prevSplit.instalmentIds || []);
    const newInsts = instList.filter((i) => !alreadySplitSet.has(i.id));
    if (newInsts.length === 0) continue;

    const splitGrossAmt = round2(newInsts.reduce((s, i) => s + Math.max(0, toNum(i.effective_amount, 0)), 0));
    if (splitGrossAmt <= 0) continue;

    const monthlyYmOverrides =
      emp.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object" ? { ...emp.monthly_ym_overrides } : {};
    const colOverrides =
      emp.monthly_overrides && typeof emp.monthly_overrides === "object" ? { ...emp.monthly_overrides } : {};

    const curVals7 = SALARIES_SUBCOL_KEYS.map((sub, k) => {
      const ymV = monthlyYmOverrides[`${ym}:${sub}`];
      if (ymV !== undefined && ymV !== null && String(ymV).trim() !== "") return round2(toNum(ymV, 0));
      if (Number.isInteger(startColIdx)) return round2(toNum(colOverrides[String(startColIdx + k)], 0));
      return 0;
    });
    const actualSalary = curVals7[0];
    if (actualSalary < splitGrossAmt - 0.01) continue;

    const effSplitGross = round2(Math.min(actualSalary, splitGrossAmt));
    const baseSalaryAfterSplit = round2(Math.max(0, actualSalary - effSplitGross));
    const hasStudentLoan = String(emp.student_loan_plan ?? "").trim().toLowerCase() === "yes";
    const hasPension = String(emp.pension_pct ?? "").trim().toLowerCase() !== "no";

    const fullTax = computePayrollTaxesForMonthlySalary(
      actualSalary,
      { hasStudentLoan, hasPension },
      tenantKeyInfo?.payroll_tax_tables || {},
      ukTaxYearCode
    );
    const baseTax = computePayrollTaxesForMonthlySalary(
      baseSalaryAfterSplit,
      { hasStudentLoan, hasPension },
      tenantKeyInfo?.payroll_tax_tables || {},
      ukTaxYearCode
    );

    const delta7 = SALARIES_SUBCOL_KEYS.map((sub, k) => {
      if (k === 0) return effSplitGross;
      const marg = round2(Math.max(0, round2(fullTax[sub] || 0) - round2(baseTax[sub] || 0)));
      return round2(Math.min(curVals7[k], marg));
    });

    for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
      const nextV = round2(Math.max(0, curVals7[k] - delta7[k]));
      monthlyYmOverrides[`${ym}:${SALARIES_SUBCOL_KEYS[k]}`] = nextV;
      if (Number.isInteger(startColIdx) && startColIdx >= 11) {
        colOverrides[String(startColIdx + k)] = nextV;
      }
    }

    const mergedSplitIds = [...new Set([...(prevSplit.instalmentIds || []), ...newInsts.map((i) => i.id)])];
    const nextSplitDelta7 = delta7.map((d, idx) => round2((prevSplit.delta7?.[idx] || 0) + d));
    splitMap[ym] = {
      instalmentIds: mergedSplitIds,
      delta7: nextSplitDelta7,
      updatedAt: new Date().toISOString(),
    };
    rawScalars._payrollCommissionSplitByYm = splitMap;

    const mergedSemFromCols = convertSalariesColMapToSemanticMap(colOverrides, salLookup);
    const nextMonthlyYmOverrides = { ...mergedSemFromCols, ...monthlyYmOverrides };
    const nextMonthlyOverrides = {
      ...colOverrides,
      ...convertSalariesSemanticMapToColMap(nextMonthlyYmOverrides, salLookup),
    };

    const { error: empUpdErr } = await supabase
      .from("pulse_employees")
      .update({
        monthly_ym_overrides: nextMonthlyYmOverrides,
        monthly_overrides: nextMonthlyOverrides,
        raw_scalars: rawScalars,
      })
      .eq("client_id", clientId)
      .eq("id", emp.id);
    if (empUpdErr) throw new Error(`Failed splitting paid commission from ${emp.employee_name}: ${empUpdErr.message}`);

    const delFrac = Math.max(0, Math.min(1, toNum(emp.delivery_pct, 0)));
    if (delFrac >= 0.9999) {
      for (let i = 0; i < 7; i++) bucketAdd7.delivery[i] = round2(bucketAdd7.delivery[i] + delta7[i]);
      bucketLines.delivery.push(`  - ${emp.employee_name}: £${delta7[0].toFixed(2)} (split from payroll)`);
    } else if (delFrac <= 0.0001) {
      for (let i = 0; i < 7; i++) bucketAdd7.non_delivery[i] = round2(bucketAdd7.non_delivery[i] + delta7[i]);
      bucketLines.non_delivery.push(`  - ${emp.employee_name}: £${delta7[0].toFixed(2)} (split from payroll)`);
    } else {
      const del7 = delta7.map((v) => round2(v * delFrac));
      const nonDel7 = delta7.map((v, idx) => round2(v - del7[idx]));
      for (let i = 0; i < 7; i++) {
        bucketAdd7.delivery[i] = round2(bucketAdd7.delivery[i] + del7[i]);
        bucketAdd7.non_delivery[i] = round2(bucketAdd7.non_delivery[i] + nonDel7[i]);
      }
      bucketLines.delivery.push(`  - ${emp.employee_name} (${Math.round(delFrac * 100)}% delivery): £${del7[0].toFixed(2)}`);
      bucketLines.non_delivery.push(`  - ${emp.employee_name} (${Math.round((1 - delFrac) * 100)}% non-delivery): £${nonDel7[0].toFixed(2)}`);
    }

    splitCount += newInsts.length;
    splitEmployees.push({ employeeId: emp.id, employeeName: emp.employee_name, splitGross: effSplitGross });
  }

  if (splitCount === 0) return { splitCount: 0, splitEmployees: [] };

  const systemRows = employees.filter((e) => e?.id && isSystemCommissionEmployeeRow(e));
  for (const bucketKey of ["delivery", "non_delivery"]) {
    const addVec = bucketAdd7[bucketKey];
    if (addVec[0] <= 0) continue;

    let sysRow = systemRows.find((sr) => getSystemCommissionBucket(sr) === bucketKey) || null;
    if (!sysRow) {
      const sbCtx = { clientId, clientName };
      const allocatedRow = await allocateFreeRowNumForSupabase_({
        supabase,
        sbCtx,
        clientId,
        tabType: "salaries",
        tableName: "pulse_employees",
        minRow: 4,
        maxRow: 53,
        existingRows: employees,
      });
      const rowName = bucketKey === "delivery" ? SYSTEM_COMM_ROW_DELIVERY_NAME : SYSTEM_COMM_ROW_NONDELIVERY_NAME;
      const fyStart = tenantKeyInfo?.fy_start_date ? String(tenantKeyInfo.fy_start_date).trim() : "";
      const maxSort = employees.reduce((m, e) => Math.max(m, Number(e?.sort_order) || 0), 0);
      const { data: insertedSys, error: insSysErr } = await supabase
        .from("pulse_employees")
        .insert({
          client_id: clientId,
          client_name: clientName || tenantKeyInfo?.client_name || "",
          sort_order: allocatedRow !== null ? Math.max(0, allocatedRow - 4) : maxSort + 1,
          sheet_row_num: allocatedRow,
          employee_name: rowName,
          role_title: "Auto-calculated commissions",
          fte_salary: 0,
          fte: 0,
          start_date: fyStart,
          end_date: "",
          delivery_pct: bucketKey === "delivery" ? 1 : 0,
          student_loan_plan: "No",
          pension_pct: "No",
          monthly_overrides: {},
          monthly_forecasts: {},
          monthly_effective: {},
          monthly_ym_overrides: {},
          monthly_ym_forecasts: {},
          monthly_ym_effective: {},
          raw_scalars: {
            "0": rowName,
            "1": "Auto-calculated commissions",
            "2": 0,
            "3": 0,
            "4": fyStart,
            "6": bucketKey === "delivery" ? "100%" : "0%",
            "7": "No",
            "8": "No",
            _isSystemCommissionRow: true,
            _commissionDeliveryBucket: bucketKey,
          },
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        })
        .select("*")
        .single();
      if (insSysErr) throw new Error(`Failed creating commission row for payroll split: ${insSysErr.message}`);
      sysRow = insertedSys;
      employees.push(sysRow);
    }

    const sysRaw = sysRow.raw_scalars && typeof sysRow.raw_scalars === "object" ? { ...sysRow.raw_scalars } : {};
    const sysActualMap = readCommissionActualByYmMap(sysRaw);
    const sysForecastMap = isEmployeeForecastOverrideMap(sysRaw);
    const sysYmOverrides =
      sysRow.monthly_ym_overrides && typeof sysRow.monthly_ym_overrides === "object"
        ? { ...sysRow.monthly_ym_overrides }
        : {};
    const sysColOverrides =
      sysRow.monthly_overrides && typeof sysRow.monthly_overrides === "object" ? { ...sysRow.monthly_overrides } : {};
    const sysFieldNotes = sysRow.field_notes && typeof sysRow.field_notes === "object" ? { ...sysRow.field_notes } : {};
    const sysCellNotes = sysRow.cell_notes && typeof sysRow.cell_notes === "object" ? { ...sysRow.cell_notes } : {};

    const prevWasActual = Boolean(sysActualMap[ym]);
    for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
      const subKey = SALARIES_SUBCOL_KEYS[k];
      const existingActual = prevWasActual ? round2(toNum(sysYmOverrides[`${ym}:${subKey}`], 0)) : 0;
      const nextVal = round2(existingActual + addVec[k]);
      sysYmOverrides[`${ym}:${subKey}`] = nextVal;
      if (Number.isInteger(startColIdx) && startColIdx >= 11) {
        sysColOverrides[String(startColIdx + k)] = nextVal;
      }
    }

    delete sysForecastMap[ym];
    if (Object.keys(sysForecastMap).length > 0) sysRaw._forecastOverrideMonths = sysForecastMap;
    else delete sysRaw._forecastOverrideMonths;

    sysActualMap[ym] = { settledAt: new Date().toISOString(), amount: round2(sysYmOverrides[`${ym}:salary`]) };
    sysRaw._actualCommissionByYm = sysActualMap;

    const noteText = `${COMMISSION_NOTE_MARKER} Actual paid commissions (£${round2(sysYmOverrides[`${ym}:salary`]).toFixed(2)}):\n${bucketLines[bucketKey].join("\n")}`.slice(0, 3500);
    const nextNote = appendAutoCommissionSalaryNote(sysFieldNotes[`ym:${ym}:salary`], noteText);
    sysFieldNotes[`ym:${ym}:salary`] = nextNote;
    if (Number.isInteger(startColIdx) && startColIdx >= 11) {
      sysCellNotes[String(startColIdx)] = nextNote;
    }

    const mergedSemFromCols = convertSalariesColMapToSemanticMap(sysColOverrides, salLookup);
    const nextSysYmOverrides = { ...mergedSemFromCols, ...sysYmOverrides };
    const nextSysColOverrides = {
      ...sysColOverrides,
      ...convertSalariesSemanticMapToColMap(nextSysYmOverrides, salLookup),
    };

    const { error: sysUpdErr } = await supabase
      .from("pulse_employees")
      .update({
        monthly_ym_overrides: nextSysYmOverrides,
        monthly_overrides: nextSysColOverrides,
        raw_scalars: sysRaw,
        field_notes: sysFieldNotes,
        cell_notes: sysCellNotes,
      })
      .eq("client_id", clientId)
      .eq("id", sysRow.id);
    if (sysUpdErr) throw new Error(`Failed saving split commissions onto system row: ${sysUpdErr.message}`);
  }

  return { splitCount, splitEmployees };
}

export async function overrideClientCommissionInstalments({
  clientId = undefined,
  clientName = "",
  overrides = [],
  payrollSplitMonthYm = "",
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    throw Object.assign(new Error("Valid clientId UUID is required."), { statusCode: 400 });
  }
  if (!Array.isArray(overrides) || overrides.length === 0 || overrides.length > 100) {
    throw Object.assign(new Error("Between 1 and 100 instalment updates are required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }

  const VALID_STATUSES = new Set(["pipeline", "scheduled", "payable", "invoiced", "paid", "cancelled"]);
  const markedPaidIds = [];

  for (const ov of overrides) {
    const instId = ov?.id && UUID_RE.test(String(ov.id)) ? String(ov.id) : null;
    if (!instId) throw Object.assign(new Error("Valid instalment id UUID is required."), { statusCode: 400 });

    const patch = {};
    if (ov.resetOverride === true) {
      patch.is_manual_override = false;
      patch.override_ym = "";
      patch.override_payment_date = "";
      patch.override_amount = null;
    } else {
      if (ov.overrideYm !== undefined) {
        const cleanYm = String(ov.overrideYm || "").trim();
        if (cleanYm && !ISO_YM_RE.test(cleanYm)) {
          throw Object.assign(new Error("overrideYm must be YYYY-MM."), { statusCode: 400 });
        }
        patch.override_ym = cleanYm;
        if (cleanYm) {
          patch.scheduled_ym = cleanYm;
          patch.payment_date = getMonthEndYmd(cleanYm);
        }
        patch.is_manual_override = true;
      }
      if (ov.overridePaymentDate !== undefined) {
        const cleanDate = toIsoYmdFromAny(ov.overridePaymentDate, "");
        patch.override_payment_date = cleanDate;
        if (cleanDate) patch.payment_date = cleanDate;
        patch.is_manual_override = true;
      }
      if (ov.overrideAmount !== undefined) {
        patch.override_amount =
          ov.overrideAmount === null || ov.overrideAmount === ""
            ? null
            : round2(Math.max(0, toNum(ov.overrideAmount, 0)));
        patch.is_manual_override = true;
      }
      if (ov.status !== undefined) {
        const st = String(ov.status || "").trim().toLowerCase();
        if (!VALID_STATUSES.has(st)) {
          throw Object.assign(new Error(`Invalid instalment status: ${st}`), { statusCode: 400 });
        }
        patch.status = st;
        if (st === "paid") {
          patch.paid_date = toIsoYmdFromAny(ov.paidDate, getTodayLondonYmd());
          patch.paid_month_ym = ISO_YM_RE.test(String(ov.paidMonthYm || "")) ? ov.paidMonthYm : patch.paid_date.slice(0, 7);
          markedPaidIds.push(instId);
        }
      }
    }

    if (Object.keys(patch).length > 0) {
      const { error: updErr } = await supabase
        .from("pulse_job_commission_instalments")
        .update(patch)
        .eq("client_id", clientId)
        .eq("id", instId);
      if (updErr) throw new Error(`Failed updating commission instalment: ${updErr.message}`);
    }
  }

  let payrollSplit = null;
  if (ISO_YM_RE.test(String(payrollSplitMonthYm || "").trim()) && markedPaidIds.length > 0) {
    payrollSplit = await applyPayrollImportCommissionSplitForMonth_({
      supabase,
      clientId,
      clientName,
      payrollSplitMonthYm: String(payrollSplitMonthYm).trim(),
      markedPaidIds,
    });
  }

  const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
  return { success: true, updatedCount: overrides.length, payrollSplit, syncRes };
}

export async function saveClientCommissionsSettings({
  clientId = undefined,
  clientName = "",
  settings = {},
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    throw Object.assign(new Error("Valid clientId UUID is required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const existingTki = await loadTenantKeyInfo(clientId, { supabase });
  if (!existingTki) throw Object.assign(new Error("Tenant settings not found."), { statusCode: 404 });

  const existingCommSettings =
    existingTki.key_info_extra?.commissions && typeof existingTki.key_info_extra.commissions === "object"
      ? existingTki.key_info_extra.commissions
      : {};
  const normalized = normalizeClientCommissionsConfig({
    ...existingCommSettings,
    ...(settings && typeof settings === "object" ? settings : {}),
  });
  const nextExtra = {
    ...(existingTki.key_info_extra && typeof existingTki.key_info_extra === "object" ? existingTki.key_info_extra : {}),
    commissions: normalized,
  };
  const nextPortalFlags = {
    ...(existingTki.portal_feature_flags && typeof existingTki.portal_feature_flags === "object"
      ? existingTki.portal_feature_flags
      : {}),
    commissions:
      normalized.portalMenuVisible === "yes" || normalized.portalMenuVisible === "true"
        ? "Yes"
        : normalized.portalMenuVisible === "no" || normalized.portalMenuVisible === "false"
          ? "No"
          : "Auto",
  };

  await upsertTenantKeyInfo(
    {
      clientId,
      clientName: clientName || existingTki.client_name || "",
    },
    {
      key_info_extra: nextExtra,
      portal_feature_flags: nextPortalFlags,
    },
    { supabase }
  );

  const sbCtx = await resolveSupabaseSheetContext({ clientId, clientName }).catch(() => null);
  clearPortalFeatureFlagsMemoryCache(clientId);
  if (sbCtx?.clientSheetId) clearPortalFeatureFlagsMemoryCache(sbCtx.clientSheetId);

  const effClientName = clientName || existingTki.client_name || "";
  await reconcileClientCrmCommissions({
    clientId,
    clientName: effClientName,
    supabase,
  }).catch(() => null);
  const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName: effClientName });
  try {
    const { invalidatePmaClientCache } = await import("./cacheService.js");
    const { invalidateClientSettingsOnlyCache } = await import("./clientSettingsService.js");
    if (effClientName) {
      await invalidateClientSettingsOnlyCache(effClientName, { includeCrmPreview: true }).catch(() => {});
    }
    await invalidatePmaClientCache(
      sbCtx?.clientSheetId || clientId,
      sbCtx?.masterSheetId || null,
      ["commissions", "salaries", "outgoings", "cash", "views", "jobs", "retainers", "settings"]
    ).catch(() => {});
  } catch { }
  return { success: true, settings: normalized, syncRes };
}

export async function upsertClientCommissionPayeeAlias({
  clientId = undefined,
  clientName = "",
  aliasRaw = undefined,
  payeeType = undefined,
  employeeId = null,
  outgoingItemId = null,
  expenseItemId = null,
  externalPayeeName = "",
  costType = "",
  newContractorName = "",
  newContractorVat = "No",
  newContractorDeliveryPct = null,
  newContractorCategory = "",
  userEmail = "",
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    throw Object.assign(new Error("Valid clientId UUID is required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }

  const cleanRaw = sanitizeJsonStringField(aliasRaw || "").slice(0, 160);
  const aliasNorm = normalizePayeeAliasKey(cleanRaw);
  if (!aliasNorm) throw Object.assign(new Error("Alias name is required."), { statusCode: 400 });

  const cleanType = String(payeeType || "").trim().toLowerCase();
  if (cleanType !== "employee" && cleanType !== "contractor") {
    throw Object.assign(new Error("payeeType must be employee or contractor."), { statusCode: 400 });
  }
  const tenantKeyInfo = await loadTenantKeyInfo(clientId, { supabase }).catch(() => null);
  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);

  let empId = cleanType === "employee" && UUID_RE.test(String(employeeId || "")) ? String(employeeId) : null;
  let outId = cleanType === "contractor" && UUID_RE.test(String(outgoingItemId || "")) ? String(outgoingItemId) : null;
  const prefExpId = cleanType === "contractor" && UUID_RE.test(String(expenseItemId || "")) ? String(expenseItemId) : null;
  let resolvedDisplayName = sanitizeJsonStringField(externalPayeeName || newContractorName || cleanRaw).slice(0, 160);

  if (cleanType === "employee") {
    if (!empId) {
      throw Object.assign(new Error("Valid target employeeId is required."), { statusCode: 400 });
    }
    const { data: empRow, error: empErr } = await supabase
      .from("pulse_employees")
      .select("id, employee_name, raw_scalars")
      .eq("client_id", clientId)
      .eq("id", empId)
      .maybeSingle();
    if (empErr || !empRow || isSystemCommissionEmployeeRow(empRow)) {
      throw Object.assign(new Error("Selected employee was not found."), { statusCode: 404 });
    }
    resolvedDisplayName = String(empRow.employee_name || cleanRaw).trim();
  } else {
    const requestedDelFrac =
      newContractorDeliveryPct !== null && newContractorDeliveryPct !== undefined
        ? toNum(newContractorDeliveryPct, clientConfig.defaultPayeeDeliveryPct)
        : clientConfig.defaultPayeeDeliveryPct;
    const resolvedCostType =
      String(costType || "").trim().toLowerCase() === "non_delivery" || requestedDelFrac < 0.5
        ? "non_delivery"
        : "delivery";
    const resolvedVat = String(newContractorVat || "No").trim() || "No";

    if (outId) {
      const { data: outRow, error: outErr } = await supabase
        .from("pulse_outgoing_items")
        .select("id, name, section, vat_applicable, delivery_pct")
        .eq("client_id", clientId)
        .eq("id", outId)
        .maybeSingle();
      if (outErr || !outRow || (outRow.section !== "expense" && outRow.section !== "contractor")) {
        throw Object.assign(new Error("Selected cost category or payee was not found."), { statusCode: 404 });
      }
      if (outRow.section === "expense") {
        resolvedDisplayName = sanitizeJsonStringField(externalPayeeName || newContractorName || cleanRaw).slice(0, 160);
      } else {
        resolvedDisplayName = sanitizeJsonStringField(externalPayeeName || newContractorName || outRow.name || cleanRaw).slice(0, 160);
        const targetExp = await ensureCommissionExpenseRow_({
          supabase,
          clientId,
          clientName,
          costType: toNum(outRow.delivery_pct, 1) >= 0.5 ? "delivery" : "non_delivery",
          preferredItemId: prefExpId,
          clientConfig,
          vatFlag: outRow.vat_applicable || resolvedVat,
        });
        outId = targetExp.id;
      }
    } else if (resolvedDisplayName) {
      const targetExp = await ensureCommissionExpenseRow_({
        supabase,
        clientId,
        clientName,
        costType: resolvedCostType,
        preferredItemId: prefExpId,
        clientConfig: newContractorCategory ? { ...clientConfig, defaultExpenseCategory: newContractorCategory } : clientConfig,
        vatFlag: resolvedVat,
      });
      outId = targetExp.id;
    } else {
      throw Object.assign(new Error("Valid target external payee name or cost category is required."), { statusCode: 400 });
    }

    await registerExternalPayeeInConfig_({
      supabase,
      clientId,
      clientName,
      payeeName: resolvedDisplayName,
      vatFlag: resolvedVat,
      defaultCostType: resolvedCostType,
      aliasNorm,
      ...(resolvedCostType === "delivery"
        ? { deliveryExpenseItemId: outId }
        : { nonDeliveryExpenseItemId: outId }),
    }).catch(() => {});
  }

  const { data: saved, error: upErr } = await supabase
    .from("pulse_commission_payee_aliases")
    .upsert(
      {
        client_id: clientId,
        client_name: clientName || "",
        alias_normalized: aliasNorm,
        alias_raw: cleanRaw,
        payee_type: cleanType,
        employee_id: empId,
        outgoing_item_id: outId,
        created_by: String(userEmail || "").trim(),
      },
      { onConflict: "client_id,alias_normalized" }
    )
    .select("*")
    .single();
  if (upErr) throw new Error(`Failed saving payee alias: ${upErr.message}`);

  // Backfill any unlinked commission agreements matching this alias
  const { data: unlinkedRows } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_job_commissions")
      .select("id, payee_display_name, crm_raw_payee")
      .eq("client_id", clientId)
      .eq("payee_type", "unlinked")
      .order("id", { ascending: true })
      .range(from, to)
  );

  const matchedIds = (unlinkedRows || [])
    .filter((row) => {
      const cand1 = normalizePayeeAliasKey(row.crm_raw_payee || row.payee_display_name);
      const cand2 = normalizePayeeAliasKey(extractCrmCommissionPayeeName(row.crm_raw_payee || row.payee_display_name));
      return cand1 === aliasNorm || (cand2 && cand2 === aliasNorm);
    })
    .map((row) => row.id)
    .filter(Boolean);

  let syncRes = null;
  if (matchedIds.length > 0) {
    const { error: relinkErr } = await supabase
      .from("pulse_job_commissions")
      .update({
        payee_type: cleanType,
        employee_id: empId,
        outgoing_item_id: outId,
        payee_display_name: resolvedDisplayName,
      })
      .eq("client_id", clientId)
      .in("id", matchedIds);
    if (relinkErr) throw new Error(`Failed re-linking unlinked commission agreements: ${relinkErr.message}`);
    syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
  }
  if (
    clientConfig.enabled &&
    (clientConfig.crmFieldMappings?.commissionPayee || clientConfig.crmFieldMappings?.commissionRateOrAmount)
  ) {
    const recRes = await reconcileClientCrmCommissions({ clientId, clientName, supabase }).catch(() => null);
    if (!syncRes && recRes && (recRes.createdCount > 0 || recRes.updatedCount > 0 || recRes.linkedCount > 0)) {
      syncRes = recRes;
    }
  }

  return {
    success: true,
    alias: saved,
    aliasNormalized: aliasNorm,
    relinkedAgreementCount: matchedIds.length,
    resolvedPayeeName: resolvedDisplayName,
    outgoingItemId: outId,
    syncRes,
  };
}

export async function deleteClientCommissionPayeeAlias({ clientId = undefined, aliasId = undefined, supabase: supabaseOverride = null } = {}) {
  if (!clientId || !UUID_RE.test(String(clientId)) || !aliasId || !UUID_RE.test(String(aliasId))) {
    throw Object.assign(new Error("Valid clientId and aliasId UUIDs are required."), { statusCode: 400 });
  }
  const supabase = supabaseOverride || getSupabaseAdmin();
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    throw Object.assign(new Error("Commissions database migration (0050) has not been applied yet."), {
      statusCode: 503,
    });
  }
  const { error: delErr } = await supabase
    .from("pulse_commission_payee_aliases")
    .delete()
    .eq("client_id", clientId)
    .eq("id", aliasId);
  if (delErr) throw new Error(`Failed deleting payee alias: ${delErr.message}`);
  return { success: true, deletedId: aliasId };
}

// ============================================================================
// CACHE-SAFE REDACTION (RULE 13 & RULE 15)
// ============================================================================

/**
 * Clones `payload` before applying role-based redaction:
 *   - `Senior (Restricted)`: strips all agreements, instalments, payees, rates,
 *     and aliases; preserves ONLY aggregate `jobTotalsByJobId` (`totalUnweightedCommission`,
 *     `totalEffectiveCommission`).
 *   - Non-admin users: passes text fields through `sanitizeSpreadsheetTerms()`.
 */
export function redactCommissionsPayloadForUser(payload, sessionUser) {
  if (!payload || typeof payload !== "object") return payload;
  const cloned = structuredClone(payload);
  const isAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const canViewDetails = canViewSalariesAndDividends(sessionUser);

  if (!canViewDetails) {
    const pickTotals = (mapObj) => {
      const clean = {};
      for (const [k, tot] of Object.entries(mapObj || {})) {
        if (!isPrototypeSafeKey(k) || !tot) continue;
        clean[k] = {
          totalUnweightedCommission: round2(toNum(tot.totalUnweightedCommission, 0)),
          totalEffectiveCommission: round2(toNum(tot.totalEffectiveCommission, 0)),
        };
      }
      return clean;
    };
    return {
      schemaReady: Boolean(cloned.schemaReady),
      restricted: true,
      jobTotalsByJobId: pickTotals(cloned.jobTotalsByJobId),
      seriesTotalsBySeriesId: pickTotals(cloned.seriesTotalsBySeriesId),
    };
  }

  if (isAdmin) return cloned;

  if (cloned.settings && typeof cloned.settings === "object") {
    if (cloned.settings.defaultContractorCategory) {
      cloned.settings.defaultContractorCategory = sanitizeSpreadsheetTerms(cloned.settings.defaultContractorCategory);
    }
    if (cloned.settings.defaultExpenseCategory) {
      cloned.settings.defaultExpenseCategory = sanitizeSpreadsheetTerms(cloned.settings.defaultExpenseCategory);
    }
    if (Array.isArray(cloned.settings.externalPayees)) {
      cloned.settings.externalPayees = cloned.settings.externalPayees.map((ep) => ({
        ...ep,
        name: sanitizeSpreadsheetTerms(ep.name || ""),
      }));
    }
    if (Array.isArray(cloned.settings.leadSourceRules)) {
      cloned.settings.leadSourceRules = cloned.settings.leadSourceRules.map((r) => ({
        ...r,
        leadSource: sanitizeSpreadsheetTerms(r.leadSource || ""),
        payeeDisplayName: sanitizeSpreadsheetTerms(r.payeeDisplayName || ""),
      }));
    }
  }
  if (Array.isArray(cloned.expenseCategories)) {
    cloned.expenseCategories = cloned.expenseCategories.map((c) => ({
      ...c,
      name: sanitizeSpreadsheetTerms(c.name || ""),
    }));
  }
  if (Array.isArray(cloned.externalPayees)) {
    cloned.externalPayees = cloned.externalPayees.map((ep) => ({
      ...ep,
      name: sanitizeSpreadsheetTerms(ep.name || ""),
    }));
  }
  if (Array.isArray(cloned.discoveredCrmPayees)) {
    cloned.discoveredCrmPayees = cloned.discoveredCrmPayees.map((p) => ({
      ...p,
      name: sanitizeSpreadsheetTerms(p.name || ""),
      resolvedPayeeName: sanitizeSpreadsheetTerms(p.resolvedPayeeName || ""),
    }));
  }
  if (Array.isArray(cloned.availableLeadSources)) {
    cloned.availableLeadSources = cloned.availableLeadSources.map((s) => sanitizeSpreadsheetTerms(s || ""));
  }
  if (Array.isArray(cloned.deals)) {
    cloned.deals = cloned.deals.map((d) => ({
      ...d,
      customerName: sanitizeSpreadsheetTerms(d.customerName || ""),
      jobName: sanitizeSpreadsheetTerms(d.jobName || ""),
    }));
  }
  if (Array.isArray(cloned.agreements)) {
    cloned.agreements = cloned.agreements.map((a) => ({
      ...a,
      payeeDisplayName: sanitizeSpreadsheetTerms(a.payeeDisplayName || ""),
      expenseCategoryName: sanitizeSpreadsheetTerms(a.expenseCategoryName || ""),
      crmRawPayee: sanitizeSpreadsheetTerms(a.crmRawPayee || ""),
      crmRawTerms: sanitizeSpreadsheetTerms(a.crmRawTerms || ""),
      notes: sanitizeSpreadsheetTerms(a.notes || ""),
    }));
  }
  if (Array.isArray(cloned.instalments)) {
    cloned.instalments = cloned.instalments.map((inst) => ({
      ...inst,
      payeeDisplayName: sanitizeSpreadsheetTerms(inst.payeeDisplayName || ""),
      expenseCategoryName: sanitizeSpreadsheetTerms(inst.expenseCategoryName || ""),
      description: sanitizeSpreadsheetTerms(inst.description || ""),
    }));
  }
  if (Array.isArray(cloned.contractors)) {
    cloned.contractors = cloned.contractors.map((c) => ({
      ...c,
      name: sanitizeSpreadsheetTerms(c.name || ""),
      categoryName: sanitizeSpreadsheetTerms(c.categoryName || ""),
    }));
  }
  if (Array.isArray(cloned.aliases)) {
    cloned.aliases = cloned.aliases.map((al) => ({
      ...al,
      aliasRaw: sanitizeSpreadsheetTerms(al.aliasRaw || ""),
      resolvedPayeeName: sanitizeSpreadsheetTerms(al.resolvedPayeeName || ""),
    }));
  }
  if (Array.isArray(cloned.employees)) {
    cloned.employees = cloned.employees.map((e) => ({
      ...e,
      name: sanitizeSpreadsheetTerms(e.name || ""),
      roleTitle: sanitizeSpreadsheetTerms(e.roleTitle || ""),
    }));
  }
  if (Array.isArray(cloned.availableCrmHeaders)) {
    cloned.availableCrmHeaders = cloned.availableCrmHeaders.map((h) => sanitizeSpreadsheetTerms(h || ""));
  }
  return cloned;
}


// ============================================================================
// STAGE 3 AUTOMATOR & EOM RECONCILIATION ENTRYPOINTS
// ============================================================================

const STAGE3_MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatYmShortLabel(ym) {
  if (!ISO_YM_RE.test(String(ym || "").trim())) return String(ym || "");
  const [y, m] = String(ym).trim().split("-").map(Number);
  return `${STAGE3_MONTH_SHORT[(m - 1) % 12] || m} ${y}`;
}

function formatGbpSimple(amount) {
  const n = round2(toNum(amount, 0));
  return `£${n.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Reconciles invoice payment / issuance triggers across all commissions for a client.
 * Called automatically at the end of `pureInvoiceAutomatorService` runs (`dryRun` safe).
 * Detects `scheduled`/`pipeline` -> `payable` transitions (and payout month shifts due to
 * updated invoice / payment dates + cutoff/lag rules) and persists updated instalments &
 * downstream Salaries / Outgoings projections when `!dryRun`.
 */
export async function reconcileClientInvoiceCommissionTriggers({
  clientId = undefined,
  clientName = "",
  dryRun = false,
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    return { ok: true, skipped: true, reason: "invalid_client", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
  }
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) {
    return { ok: true, skipped: true, reason: "supabase_unavailable", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
  }

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    return { ok: true, skipped: true, reason: "schema_not_ready", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
  }

  const { data: agrRows, error: agrErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_job_commissions")
      .select("*")
      .eq("client_id", clientId)
      .order("sort_order", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (agrErr) {
    if (isMissingCommissionsSchemaError(agrErr)) {
      return { ok: true, skipped: true, reason: "schema_not_ready", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
    }
    throw new Error(`Failed loading commission agreements for invoice trigger check: ${agrErr.message}`);
  }
  const agreements = agrRows || [];
  if (agreements.length === 0) {
    return { ok: true, skipped: true, reason: "no_commissions", transitionedCount: 0, transitions: [], logs: [], dirtyDomains: [] };
  }

  const [
    tenantKeyInfo,
    jobsRes,
    invoicesRes,
    seriesRes,
    periodsRes,
    accInvRes,
    instRes,
    empRes,
    outgRes,
  ] = await Promise.all([
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
    fetchAllPagedRows((from, to) => supabase.from("pulse_jobs").select("*").eq("client_id", clientId).order("id", { ascending: true }).range(from, to)),
    fetchAllPagedRows((from, to) => supabase.from("pulse_job_invoices").select("*").eq("client_id", clientId).order("id", { ascending: true }).range(from, to)),
    supabase.from("pulse_retainer_series").select("*").eq("client_id", clientId),
    fetchAllPagedRows((from, to) => supabase.from("pulse_retainer_periods").select("*").eq("client_id", clientId).order("id", { ascending: true }).range(from, to)),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("accounting_invoices")
        // fx-columns-not-needed: only status/dates/paid-balance used for commission trigger gating
        .select("id, status, total, amount_due, amount_paid, issue_date, due_date, fully_paid_date")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("instalment_index", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    supabase.from("pulse_employees").select("id, employee_name").eq("client_id", clientId),
    fetchAllPagedRows((from, to) =>
      supabase.from("pulse_outgoing_items").select("*").eq("client_id", clientId).order("id", { ascending: true }).range(from, to)
    ),
  ]);

  if (jobsRes.error) throw new Error(`Failed loading jobs for invoice commission triggers: ${jobsRes.error.message}`);
  if (invoicesRes.error) throw new Error(`Failed loading invoices for commission triggers: ${invoicesRes.error.message}`);
  if (periodsRes.error) throw new Error(`Failed loading retainer periods for commission triggers: ${periodsRes.error.message}`);
  if (accInvRes.error) throw new Error(`Failed loading accounting invoices for commission triggers: ${accInvRes.error.message}`);
  if (instRes.error) throw new Error(`Failed loading commission instalments for invoice triggers: ${instRes.error.message}`);
  if (outgRes.error) throw new Error(`Failed loading outgoings for commission triggers: ${outgRes.error.message}`);

  const jobs = jobsRes.data || [];
  const invoices = invoicesRes.data || [];
  const retainerSeries = seriesRes.data || [];
  const retainerPeriods = periodsRes.data || [];
  const accountingInvoices = accInvRes.data || [];
  const existingInstalments = instRes.data || [];
  const employees = empRes.data || [];
  const outgoingItems = outgRes.data || [];

  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  const jobsById = new Map(jobs.map((j) => [j.id, j]));
  const seriesById = new Map(retainerSeries.map((s) => [s.id, s]));
  const empById = new Map(employees.map((e) => [e.id, e]));
  const outgoingById = new Map(outgoingItems.map((o) => [o.id, o]));
  const accInvById = new Map(accountingInvoices.map((ai) => [ai.id, ai]));

  const invoicesByJobId = new Map();
  for (const inv of invoices) {
    if (!inv?.job_id) continue;
    if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
    invoicesByJobId.get(inv.job_id).push(inv);
  }
  const periodsBySeriesId = new Map();
  for (const p of retainerPeriods) {
    if (!p?.retainer_series_id) continue;
    if (!periodsBySeriesId.has(p.retainer_series_id)) periodsBySeriesId.set(p.retainer_series_id, []);
    periodsBySeriesId.get(p.retainer_series_id).push(p);
  }
  const jobsBySeriesId = new Map();
  for (const j of jobs) {
    if (!j?.retainer_series_id) continue;
    if (!jobsBySeriesId.has(j.retainer_series_id)) jobsBySeriesId.set(j.retainer_series_id, []);
    jobsBySeriesId.get(j.retainer_series_id).push(j);
  }
  const existingInstByCommId = new Map();
  for (const inst of existingInstalments) {
    if (!existingInstByCommId.has(inst.commission_id)) existingInstByCommId.set(inst.commission_id, []);
    existingInstByCommId.get(inst.commission_id).push(inst);
  }

  const todayYmd = getTodayLondonYmd();
  const transitions = [];
  const logs = [];

  for (const agr of agreements) {
    const job = agr.job_id ? jobsById.get(agr.job_id) || null : null;
    const series = agr.retainer_series_id
      ? seriesById.get(agr.retainer_series_id) || null
      : job?.retainer_series_id
        ? seriesById.get(job.retainer_series_id) || null
        : null;
    const prevInsts = existingInstByCommId.get(agr.id) || [];
    const prevById = new Map(prevInsts.filter((p) => p?.id).map((p) => [p.id, p]));
    const prevByIdx = new Map(prevInsts.map((p) => [Number(p?.instalment_index) || 0, p]));

    const computed = generateCommissionInstalments({
      agreement: agr,
      job,
      retainerSeries: series,
      retainerPeriods: series ? periodsBySeriesId.get(series.id) || [] : [],
      seriesJobs: series ? jobsBySeriesId.get(series.id) || [] : [],
      invoices: job ? invoicesByJobId.get(job.id) || [] : [],
      invoicesByJobId,
      accountingInvoicesById: accInvById,
      existingInstalments: prevInsts,
      clientConfig,
      contractorItem: agr.outgoing_item_id ? outgoingById.get(agr.outgoing_item_id) || null : null,
      tenantKeyInfo: tenantKeyInfo || {},
      todayYmd,
    });

    const outRow = agr.outgoing_item_id ? outgoingById.get(agr.outgoing_item_id) || null : null;
    const payeeName =
      (agr.employee_id ? empById.get(agr.employee_id)?.employee_name : "") ||
      (outRow && outRow.section !== "expense" ? outRow.name : "") ||
      agr.payee_display_name ||
      outRow?.name ||
      "Payee";
    const customerName = job?.customer_name || series?.customer_name || "";
    const jobName = job?.job_name || series?.series_name || "Job";
    const dealLabel = [customerName, jobName].filter(Boolean).join(" | ");

    for (const c of computed) {
      if (c.is_locked) continue;
      const old =
        (c.id && prevById.get(c.id)) ||
        (c.job_invoice_id
          ? prevInsts.find((p) => p.job_invoice_id === c.job_invoice_id && (p.status === "scheduled" || p.status === "pipeline"))
          : null) ||
        prevByIdx.get(Number(c.instalment_index) || 0) ||
        null;

      const prevStatus = old ? String(old.status || "").toLowerCase() : "";
      const nextStatus = String(c.status || "").toLowerCase();
      const prevYm = old ? String(old.scheduled_ym || "").trim() : "";
      const nextYm = String(c.scheduled_ym || "").trim();

      const becamePayable =
        nextStatus === "payable" &&
        (prevStatus === "scheduled" || prevStatus === "pipeline" || !old);
      const payoutMonthShifted =
        Boolean(old) &&
        prevYm !== "" &&
        nextYm !== "" &&
        prevYm !== nextYm &&
        (nextStatus === "payable" || nextStatus === "scheduled");

      if (becamePayable) {
        const entry = {
          commissionId: agr.id,
          payeeDisplayName: payeeName,
          payeeType: agr.payee_type,
          customerName,
          jobName,
          prevStatus: prevStatus || "new",
          nextStatus,
          prevYm,
          nextYm,
          amount: round2(c.effective_amount),
          description: c.description || "",
        };
        transitions.push(entry);
        const fromLabel = prevStatus === "pipeline" ? "Pipeline" : prevStatus === "scheduled" ? "Scheduled" : "New";
        logs.push(
          `[Commissions] Payable triggered: ${payeeName} — ${formatGbpSimple(entry.amount)} for ${dealLabel} (${fromLabel} -> Payable, payout ${formatYmShortLabel(nextYm)})`
        );
      } else if (payoutMonthShifted) {
        const entry = {
          commissionId: agr.id,
          payeeDisplayName: payeeName,
          payeeType: agr.payee_type,
          customerName,
          jobName,
          prevStatus,
          nextStatus,
          prevYm,
          nextYm,
          amount: round2(c.effective_amount),
          description: c.description || "",
        };
        transitions.push(entry);
        logs.push(
          `[Commissions] Payout month updated: ${payeeName} — ${formatGbpSimple(entry.amount)} for ${dealLabel} (${formatYmShortLabel(prevYm)} -> ${formatYmShortLabel(nextYm)})`
        );
      }
    }
  }

  let dirtyDomains = [];
  if (!dryRun) {
    const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
    dirtyDomains = syncRes?.dirtyDomains || [];
  }

  return {
    ok: true,
    skipped: false,
    transitionedCount: transitions.length,
    transitions,
    logs,
    dirtyDomains,
  };
}

function stripAccountCodePrefix_(raw) {
  return String(raw || "")
    .replace(/^\d+\s*[-–—]\s*/, "")
    .trim()
    .toLowerCase();
}

function normalizeBillMatchText_(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/&/g, " and ")
    .replace(/\b(?:limited|ltd|llp|plc|inc)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function payeeMatchesBillText_(payeeTokens, billTextNorm) {
  if (!billTextNorm) return false;
  for (const tok of payeeTokens || []) {
    if (!tok) continue;
    if (tok.length <= 3) {
      const words = billTextNorm.split(/\s+/);
      if (words.includes(tok)) return true;
      continue;
    }
    if (billTextNorm.includes(tok)) return true;
    const compactBill = billTextNorm.replace(/\s+/g, "");
    const compactTok = tok.replace(/\s+/g, "");
    if (compactTok.length >= 4 && compactBill.includes(compactTok)) return true;
  }
  return false;
}

function findMultiDealSubsetMatch_(candidates, targetAmount) {
  const maxN = Math.min(candidates.length, 8);
  const items = candidates.slice(0, maxN);
  if (items.length < 2) return null;
  let best = null;
  const totalMasks = 1 << items.length;
  for (let mask = 3; mask < totalMasks; mask++) {
    let count = 0;
    let sum = 0;
    for (let i = 0; i < items.length; i++) {
      if (mask & (1 << i)) {
        count++;
        sum += items[i].amt;
      }
    }
    if (count < 2) continue;
    const diff = Math.abs(round2(sum) - round2(targetAmount));
    if (diff <= 2.0) {
      if (!best || diff < best.diff || (diff === best.diff && count > best.count)) {
        const chosen = [];
        for (let i = 0; i < items.length; i++) {
          if (mask & (1 << i)) chosen.push(items[i].inst);
        }
        best = { diff, count, chosen };
      }
    }
  }
  return best;
}

/**
 * Reconciles external payee commission instalments against matched/imported Xero or QuickBooks bills:
 *   - Links absorbed `PLACE-COMM-*` blocks (from `pureExpenseAutomatorService`) and matching
 *     unlinked real contractor bills on the same payee row within +-1 month (+-5.00 GBP tolerance)
 *     OR matching Xero/QB expense category bills (including multi-deal combined bills on `INV-...`)
 *     on `section = 'expense'` categories (`Other costs - delivery` / `Other costs - non-delivery`).
 *   - Upgrades existing `status = 'invoiced'` instalments to `status = 'paid'` once the linked
 *     bill becomes `PAID` in `accounting_direct_costs`, `pulse_contractor_entries`,
 *     `pulse_outgoing_period_transactions`, or `liveExpenseTransactions`.
 */
export async function reconcileClientContractorCommissionBills({
  clientId = undefined,
  clientName = "",
  absorbedMatches = [],
  liveExpenseTransactions = null,
  dryRun = false,
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
  }
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) {
    return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
  }

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
  }

  const { data: agrRows, error: agrErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_job_commissions")
      .select("id, client_id, payee_type, outgoing_item_id, payee_display_name, crm_raw_payee, job_id, retainer_series_id")
      .eq("client_id", clientId)
      .eq("payee_type", "contractor")
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (agrErr) {
    if (isMissingCommissionsSchemaError(agrErr)) {
      return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
    }
    throw new Error(`Failed loading contractor commissions: ${agrErr.message}`);
  }
  const agreements = agrRows || [];
  if (agreements.length === 0) {
    return { ok: true, skipped: true, matchedCount: 0, paidUpgradeCount: 0, logs: [], dirtyDomains: [] };
  }

  const [instRes, outgRes, entriesRes, accCostRes, periodTxnRes, aliasRes, tenantKeyInfo] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("instalment_index", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_items")
        .select("id, name, section, sheet_row_num")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_contractor_entries")
        .select("id, outgoing_item_id, period_ym, external_app_id, amount, status, received_date, payment_date, managed_by_commissions, commission_instalment_id")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("accounting_direct_costs")
        // fx-columns-not-needed: only bill identity/date/status matching for commission reconciliation
        .select("id, external_id, status, net_amount, txn_date, paid_date, supplier_name, description")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_period_transactions")
        .select("id, period_ym, txn_date, category, supplier_desc, reference, net_amount, paid_date")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    supabase
      .from("pulse_commission_payee_aliases")
      .select("alias_normalized, alias_raw, payee_type, outgoing_item_id")
      .eq("client_id", clientId),
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
  ]);

  if (instRes.error) throw new Error(`Failed loading contractor commission instalments: ${instRes.error.message}`);

  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  const agrById = new Map(agreements.map((a) => [a.id, a]));
  const outById = new Map((outgRes.data || []).map((o) => [o.id, o]));
  const instalments = (instRes.data || []).filter((i) => agrById.has(i.commission_id));
  const contractorEntries = entriesRes.data || [];
  const accCosts = accCostRes.data || [];
  const periodTxns = periodTxnRes.data || [];
  const payeeAliases = aliasRes.data || [];

  const getAgrDisplayName = (agr) => {
    const outRow = agr?.outgoing_item_id ? outById.get(agr.outgoing_item_id) || null : null;
    if (outRow && outRow.section !== "expense") {
      return outRow.name || agr?.payee_display_name || "External payee";
    }
    return agr?.payee_display_name || outRow?.name || "External payee";
  };

  // Collect fuzzy search tokens per external payee display name (canonical + aliases + Xero/CRM variants)
  const payeeTokensByNorm = new Map();
  const addTokenForDisplay = (displayName, tokenRaw) => {
    const dispKey = normalizePayeeAliasKey(displayName);
    const tok = normalizeBillMatchText_(tokenRaw);
    if (!dispKey || !tok) return;
    if (!payeeTokensByNorm.has(dispKey)) payeeTokensByNorm.set(dispKey, new Set());
    payeeTokensByNorm.get(dispKey).add(tok);
    const compact = tok.replace(/\s+/g, "");
    if (compact.length >= 4) payeeTokensByNorm.get(dispKey).add(compact);
  };
  for (const agr of agreements) {
    const disp = getAgrDisplayName(agr);
    addTokenForDisplay(disp, disp);
    if (agr.payee_display_name) addTokenForDisplay(disp, agr.payee_display_name);
    if (agr.crm_raw_payee) addTokenForDisplay(disp, agr.crm_raw_payee);
  }
  for (const al of payeeAliases) {
    if (al?.payee_type !== "contractor") continue;
    const targetName =
      (al.alias_normalized && clientConfig.aliasTargetNames?.[al.alias_normalized]) || "";
    if (targetName) {
      if (al.alias_raw) addTokenForDisplay(targetName, al.alias_raw);
      if (al.alias_normalized) addTokenForDisplay(targetName, al.alias_normalized);
    }
  }

  const accById = new Map(accCosts.map((c) => [c.id, c]));
  const accByExtId = new Map();
  for (const c of accCosts) {
    const ext = String(c?.external_id || "").trim();
    if (ext && !accByExtId.has(ext)) accByExtId.set(ext, c);
  }

  const entriesByItemId = new Map();
  const entryByExtId = new Map();
  for (const e of contractorEntries) {
    if (e?.outgoing_item_id) {
      if (!entriesByItemId.has(e.outgoing_item_id)) entriesByItemId.set(e.outgoing_item_id, []);
      entriesByItemId.get(e.outgoing_item_id).push(e);
    }
    const ext = String(e?.external_app_id || "").trim();
    if (ext && !isPlaceholderExpense(ext) && !entryByExtId.has(ext)) {
      entryByExtId.set(ext, e);
    }
  }

  const instByPlaceCommId = new Map();
  const alreadyLinkedBillIds = new Set();
  for (const inst of instalments) {
    instByPlaceCommId.set(buildPlaceCommAppId(inst.id), inst);
    if (inst.external_bill_id) alreadyLinkedBillIds.add(String(inst.external_bill_id).trim());
    if (inst.accounting_direct_cost_id) {
      const ac = accById.get(inst.accounting_direct_cost_id);
      if (ac?.external_id) alreadyLinkedBillIds.add(String(ac.external_id).trim());
    }
  }

  const isPaidBillStatus = (rawSt) => {
    const s = String(rawSt || "").trim().toLowerCase();
    return s === "paid" || s === "complete" || s.includes("part-paid (paid)");
  };

  // Build normalized expense bill candidates from liveExpenseTransactions + pulse_outgoing_period_transactions
  const rawExpenseLines = /** @type {Record<string, any>[]} */ ([]);
  const seenExpenseLineKeys = new Set();
  if (Array.isArray(liveExpenseTransactions)) {
    for (const row of liveExpenseTransactions) {
      if (!Array.isArray(row)) continue;
      const txnDate = toIsoYmdFromAny(row[0]) || "";
      const ym = txnDate ? txnDate.slice(0, 7) : "";
      const desc = String(row[1] || "").trim();
      const netAmt = round2(toNum(row[2], 0));
      const invRef = String(row[5] || "").trim();
      const category = stripAccountCodePrefix_(row[6] || "");
      const status = String(row[7] || "").trim();
      const lineId = String(row[8] || "").trim();
      const paidDate = toIsoYmdFromAny(row[9]) || "";
      if (!category || netAmt <= 0) continue;
      const dedupeKey = `${invRef || lineId}\0${ym}\0${category}\0${netAmt.toFixed(2)}\0${desc}`;
      if (seenExpenseLineKeys.has(dedupeKey)) continue;
      seenExpenseLineKeys.add(dedupeKey);
      rawExpenseLines.push({
        externalBillId: invRef || lineId,
        invRef,
        lineId,
        ym,
        txnDate,
        paidDate,
        category,
        supplierDesc: desc,
        supplierDescNorm: normalizeBillMatchText_(desc),
        netAmount: netAmt,
        status: status || (paidDate ? "Paid" : "Authorised"),
      });
    }
  }
  for (const pt of periodTxns) {
    const txnDate = toIsoYmdFromAny(pt?.txn_date) || (ISO_YM_RE.test(String(pt?.period_ym || "")) ? `${pt.period_ym}-15` : "");
    const ym = ISO_YM_RE.test(String(pt?.period_ym || "").trim())
      ? String(pt.period_ym).trim()
      : txnDate
        ? txnDate.slice(0, 7)
        : "";
    const desc = String(pt?.supplier_desc || "").trim();
    const netAmt = round2(toNum(pt?.net_amount, 0));
    const invRef = String(pt?.reference || "").trim();
    const category = stripAccountCodePrefix_(pt?.category || "");
    const paidDate = toIsoYmdFromAny(pt?.paid_date) || "";
    if (!category || netAmt <= 0) continue;
    const dedupeKey = `${invRef || pt.id}\0${ym}\0${category}\0${netAmt.toFixed(2)}\0${desc}`;
    if (seenExpenseLineKeys.has(dedupeKey)) continue;
    seenExpenseLineKeys.add(dedupeKey);
    rawExpenseLines.push({
      externalBillId: invRef || String(pt.id || ""),
      invRef,
      ym,
      txnDate,
      paidDate,
      category,
      supplierDesc: desc,
      supplierDescNorm: normalizeBillMatchText_(desc),
      netAmount: netAmt,
      status: paidDate ? "Paid" : "Authorised",
    });
  }

  // Group multi-line bills sharing invRef + ym + category so combined bills (e.g. INV-2201) match cleanly
  const singleExpenseCandidates = [];
  const multiDealCandidates = [];
  const billTotalByExtId = new Map();
  const billGroups = new Map();
  let expCandSeq = 0;

  for (const ln of rawExpenseLines) {
    ln.candKey = `line:${expCandSeq++}`;
    const ext = String(ln.externalBillId || "").trim();
    if (ext) {
      billTotalByExtId.set(ext, round2((billTotalByExtId.get(ext) || 0) + ln.netAmount));
    }
    if (!ln.invRef) {
      singleExpenseCandidates.push(ln);
      multiDealCandidates.push(ln);
      continue;
    }
    const gk = `${ln.invRef}\0${ln.ym}\0${ln.category}`;
    if (!billGroups.has(gk)) billGroups.set(gk, []);
    billGroups.get(gk).push(ln);
  }
  for (const lines of billGroups.values()) {
    if (lines.length === 1) {
      singleExpenseCandidates.push(lines[0]);
      multiDealCandidates.push(lines[0]);
      continue;
    }
    const combinedAmt = round2(lines.reduce((s, l) => s + l.netAmount, 0));
    const combinedDesc = lines.map((l) => l.supplierDesc).filter(Boolean).join(" | ");
    const paidLine = lines.find((l) => l.paidDate || isPaidBillStatus(l.status));
    const groupCand = {
      candKey: `group:${expCandSeq++}`,
      childCandKeys: lines.map((l) => l.candKey),
      childLineIds: lines.map((l) => l.lineId).filter(Boolean),
      externalBillId: lines[0].invRef,
      invRef: lines[0].invRef,
      ym: lines[0].ym,
      txnDate: lines[0].txnDate,
      paidDate: paidLine?.paidDate || "",
      category: lines[0].category,
      supplierDesc: combinedDesc,
      supplierDescNorm: normalizeBillMatchText_(combinedDesc),
      netAmount: combinedAmt,
      status: paidLine ? (paidLine.status || "Paid") : lines[0].status,
      isCombinedGroup: true,
    };
    multiDealCandidates.push(groupCand);
    for (const ln of lines) {
      ln.parentGroupKey = groupCand.candKey;
      singleExpenseCandidates.push(ln);
    }
  }

  const allExpenseCandidates = [...singleExpenseCandidates, ...multiDealCandidates];
  const expenseBillByExtId = new Map();
  for (const cand of allExpenseCandidates) {
    const ext = String(cand.externalBillId || "").trim();
    if (!ext) continue;
    const prev = expenseBillByExtId.get(ext);
    if (!prev || (!isPaidBillStatus(prev.status) && (isPaidBillStatus(cand.status) || cand.paidDate))) {
      expenseBillByExtId.set(ext, cand);
    }
  }

  const linkedAmtByExtId = new Map();
  for (const inst of instalments) {
    const ext = String(inst?.external_bill_id || "").trim();
    if (ext) {
      linkedAmtByExtId.set(ext, round2((linkedAmtByExtId.get(ext) || 0) + toNum(inst.effective_amount, 0)));
    }
  }
  const consumedExpCandKeys = new Set();
  const canUseExpenseCand = (cand) => {
    if (!cand?.externalBillId || consumedExpCandKeys.has(cand.candKey)) return false;
    if (cand.lineId && alreadyLinkedBillIds.has(cand.lineId)) return false;
    if (Array.isArray(cand.childLineIds) && cand.childLineIds.some((id) => alreadyLinkedBillIds.has(id))) {
      return false;
    }
    const ext = String(cand.externalBillId).trim();
    const alreadyLinkedAmt = linkedAmtByExtId.get(ext) || 0;
    const totalBillAmt = billTotalByExtId.get(ext) ?? cand.netAmount;
    if (cand.isCombinedGroup) {
      return alreadyLinkedAmt < 0.01 && !(cand.childCandKeys || []).some((k) => consumedExpCandKeys.has(k));
    }
    if (!alreadyLinkedBillIds.has(ext)) return true;
    return alreadyLinkedAmt + cand.netAmount <= totalBillAmt + 2.0;
  };

  const todayYmd = getTodayLondonYmd();
  const matchedInstIds = new Set();
  const logs = [];
  let matchedCount = 0;
  let paidUpgradeCount = 0;

  const linkInstalmentToBill = async (inst, { externalBillId, accCost = null, billStatus = "", billPaidDate = "", billDate = "" }) => {
    const agr = agrById.get(inst.commission_id);
    const outRow = agr?.outgoing_item_id ? outById.get(agr.outgoing_item_id) || null : null;
    const isExpRow =
      outRow &&
      (outRow.section === "expense" || (Number(outRow.sheet_row_num) >= 126 && Number(outRow.sheet_row_num) <= 223));
    const payeeName = getAgrDisplayName(agr);
    const resolvedStatusStr = billStatus || accCost?.status || (billPaidDate ? "Paid" : "");
    const isPaid = isPaidBillStatus(resolvedStatusStr) || Boolean(billPaidDate);
    const nextStatus = isPaid ? "paid" : "invoiced";
    const paidYmd = isPaid
      ? toIsoYmdFromAny(billPaidDate || accCost?.paid_date || billDate || accCost?.txn_date) || todayYmd
      : "";
    const paidYm = paidYmd ? paidYmd.slice(0, 7) : "";
    const billYmd = toIsoYmdFromAny(billDate || accCost?.txn_date) || "";
    const billYm = billYmd ? billYmd.slice(0, 7) : "";
    const shouldAlignToBillMonth =
      Boolean(isExpRow) &&
      ISO_YM_RE.test(billYm) &&
      billYm !== String(inst.scheduled_ym || "");

    if (!dryRun) {
      const patch = {
        status: nextStatus,
        external_bill_id: String(externalBillId || "").trim().slice(0, 120),
        accounting_direct_cost_id: accCost?.id || null,
        ...(isPaid ? { paid_date: paidYmd, paid_month_ym: paidYm } : {}),
        ...(shouldAlignToBillMonth ? { scheduled_ym: billYm, override_ym: billYm, is_manual_override: true } : {}),
      };
      const { error: updErr } = await supabase
        .from("pulse_job_commission_instalments")
        .update(patch)
        .eq("client_id", clientId)
        .eq("id", inst.id);
      if (updErr) throw new Error(`Failed linking external commission bill: ${updErr.message}`);

      const { error: delEntErr } = await supabase
        .from("pulse_contractor_entries")
        .delete()
        .eq("client_id", clientId)
        .eq("commission_instalment_id", inst.id);
      if (delEntErr) throw new Error(`Failed deleting linked commission contractor entry: ${delEntErr.message}`);
    }

    inst.status = nextStatus;
    inst.external_bill_id = String(externalBillId || "").trim().slice(0, 120);
    if (shouldAlignToBillMonth) {
      inst.scheduled_ym = billYm;
      inst.override_ym = billYm;
      inst.is_manual_override = true;
    }
    if (isPaid) {
      inst.paid_date = paidYmd;
      inst.paid_month_ym = paidYm;
    }
    matchedInstIds.add(inst.id);
    if (externalBillId) {
      const extKey = String(externalBillId).trim();
      alreadyLinkedBillIds.add(extKey);
      linkedAmtByExtId.set(extKey, round2((linkedAmtByExtId.get(extKey) || 0) + toNum(inst.effective_amount, 0)));
    }
    matchedCount++;
    logs.push(
      `[Commissions] Matched bill ${externalBillId || accCost?.id || ""} to ${payeeName} — ${formatGbpSimple(inst.effective_amount)} (${nextStatus === "paid" ? "Paid" : "Bill received"})`
    );
  };

  // Pass A1: Explicit PLACE-COMM-* absorptions reported by pureExpenseAutomatorService
  for (const m of absorbedMatches || []) {
    const placeId = String(m?.placeCommAppId || "").trim().toUpperCase();
    const extId = String(m?.externalBillId || "").trim();
    if (!placeId || !extId) continue;
    const inst = instByPlaceCommId.get(placeId);
    if (!inst || matchedInstIds.has(inst.id)) continue;
    if (inst.accounting_direct_cost_id || inst.external_bill_id) continue;
    const accCost = accByExtId.get(extId) || null;
    await linkInstalmentToBill(inst, {
      externalBillId: extId,
      accCost,
      billStatus: m.billStatus || accCost?.status || "",
      billPaidDate: m.billPaidDate || accCost?.paid_date || "",
      billDate: m.billDate || accCost?.txn_date || "",
    });
  }

  // Pass A2: Auto-match remaining unlinked open contractor instalments against unlinked real bills on legacy contractor row
  for (const inst of instalments) {
    if (matchedInstIds.has(inst.id)) continue;
    if (inst.accounting_direct_cost_id || inst.external_bill_id) continue;
    if (inst.status !== "payable" && inst.status !== "scheduled") continue;
    const agr = agrById.get(inst.commission_id);
    if (!agr?.outgoing_item_id) continue;
    const outRow = outById.get(agr.outgoing_item_id) || null;
    if (outRow && (outRow.section === "expense" || (Number(outRow.sheet_row_num) >= 126 && Number(outRow.sheet_row_num) <= 223))) {
      continue;
    }

    const instAmt = round2(toNum(inst.effective_amount, 0));
    if (instAmt <= 0) continue;

    const validYms = new Set(
      [addMonthsToYm(inst.scheduled_ym, -1), inst.scheduled_ym, addMonthsToYm(inst.scheduled_ym, 1)].filter(Boolean)
    );
    const rowEntries = entriesByItemId.get(agr.outgoing_item_id) || [];
    let bestCand = null;
    let bestScore = Infinity;

    for (const ent of rowEntries) {
      const extId = String(ent?.external_app_id || "").trim();
      if (!extId || isPlaceholderExpense(extId) || alreadyLinkedBillIds.has(extId)) continue;
      const entYm = String(ent?.period_ym || "").trim();
      if (inst.scheduled_ym && entYm && !validYms.has(entYm)) continue;
      const diff = Math.abs(toNum(ent.amount, 0) - instAmt);
      if (diff > 5.0) continue;
      const monthDist = entYm === inst.scheduled_ym ? 0 : 10;
      const score = monthDist + diff;
      if (score < bestScore) {
        bestScore = score;
        bestCand = { ent, extId };
      }
    }

    if (bestCand) {
      const accCost = accByExtId.get(bestCand.extId) || null;
      await linkInstalmentToBill(inst, {
        externalBillId: bestCand.extId,
        accCost,
        billStatus: bestCand.ent.status || accCost?.status || "",
        billPaidDate: bestCand.ent.payment_date || accCost?.paid_date || "",
        billDate: bestCand.ent.received_date || accCost?.txn_date || "",
      });
    }
  }

  // Pass A3: Match open external-payee instalments pointing to `section = 'expense'` categories
  // against `liveExpenseTransactions` & `pulse_outgoing_period_transactions` (single + multi-deal combined bills)
  if (allExpenseCandidates.length > 0) {
    const expenseOpenByGroup = new Map();
    // Prioritize `payable` instalments (earlier `scheduled_ym` first) ahead of future `scheduled` instalments
    // so open-month bills covering prior-month triggers (e.g. a Dec bill for a Nov trigger) never attach to Jan.
    const sortedForExpensePass = [...instalments].sort((a, b) => {
      const pa = a.status === "payable" ? 0 : 1;
      const pb = b.status === "payable" ? 0 : 1;
      if (pa !== pb) return pa - pb;
      const ya = String(a.scheduled_ym || "");
      const yb = String(b.scheduled_ym || "");
      if (ya !== yb) return ya.localeCompare(yb);
      return (Number(a.instalment_index) || 0) - (Number(b.instalment_index) || 0);
    });
    for (const inst of sortedForExpensePass) {
      if (matchedInstIds.has(inst.id)) continue;
      if (inst.accounting_direct_cost_id || inst.external_bill_id) continue;
      if (inst.status !== "payable" && inst.status !== "scheduled") continue;
      const agr = agrById.get(inst.commission_id);
      if (!agr?.outgoing_item_id) continue;
      const outRow = outById.get(agr.outgoing_item_id) || null;
      const isExpRow =
        outRow &&
        (outRow.section === "expense" || (Number(outRow.sheet_row_num) >= 126 && Number(outRow.sheet_row_num) <= 223));
      if (!isExpRow) continue;

      const instAmt = round2(toNum(inst.effective_amount, 0));
      if (instAmt <= 0) continue;

      const dispName = getAgrDisplayName(agr);
      const dispNorm = normalizePayeeAliasKey(dispName);
      const tokens = payeeTokensByNorm.get(dispNorm) || new Set([normalizeBillMatchText_(dispName)].filter(Boolean));
      const catNorm = stripAccountCodePrefix_(outRow.name);
      const validYms = new Set(
        [addMonthsToYm(inst.scheduled_ym, -1), inst.scheduled_ym, addMonthsToYm(inst.scheduled_ym, 1)].filter(Boolean)
      );

      let bestSingle = null;
      let bestScore = Infinity;
      for (const cand of singleExpenseCandidates) {
        if (!canUseExpenseCand(cand)) continue;
        if (cand.category !== catNorm) continue;
        if (inst.scheduled_ym && cand.ym && !validYms.has(cand.ym)) continue;
        if (!payeeMatchesBillText_(tokens, cand.supplierDescNorm)) continue;
        const diff = Math.abs(cand.netAmount - instAmt);
        if (diff > 5.0) continue;
        const monthDist = cand.ym === inst.scheduled_ym ? 0 : cand.ym > inst.scheduled_ym ? 8 : 12;
        const score = monthDist + diff;
        if (score < bestScore) {
          bestScore = score;
          bestSingle = cand;
        }
      }

      if (bestSingle) {
        consumedExpCandKeys.add(bestSingle.candKey);
        if (bestSingle.parentGroupKey) consumedExpCandKeys.add(bestSingle.parentGroupKey);
        await linkInstalmentToBill(inst, {
          externalBillId: bestSingle.externalBillId,
          accCost: accByExtId.get(bestSingle.externalBillId) || null,
          billStatus: bestSingle.status,
          billPaidDate: bestSingle.paidDate,
          billDate: bestSingle.txnDate,
        });
        continue;
      }

      const gk = `${agr.outgoing_item_id}\0${dispNorm}`;
      if (!expenseOpenByGroup.has(gk)) {
        expenseOpenByGroup.set(gk, { catNorm, tokens, items: [] });
      }
      expenseOpenByGroup.get(gk).items.push({ inst, amt: instAmt });
    }

    // Multi-deal combined bill pass (e.g. a single Xero bill covering multiple retainers in the same month)
    for (const grp of expenseOpenByGroup.values()) {
      const remaining = grp.items.filter((it) => !matchedInstIds.has(it.inst.id));
      if (remaining.length < 2) continue;

      const matchedGroupBills = multiDealCandidates.filter(
        (cand) =>
          canUseExpenseCand(cand) &&
          cand.category === grp.catNorm &&
          payeeMatchesBillText_(grp.tokens, cand.supplierDescNorm)
      );

      for (const cand of matchedGroupBills) {
        if (!canUseExpenseCand(cand)) continue;
        const validYms = cand.ym
          ? new Set([addMonthsToYm(cand.ym, -1), cand.ym, addMonthsToYm(cand.ym, 1)].filter(Boolean))
          : null;
        const elig = remaining
          .filter((it) => !matchedInstIds.has(it.inst.id) && (!validYms || !it.inst.scheduled_ym || validYms.has(it.inst.scheduled_ym)))
          .sort((a, b) => {
            const aExact = a.inst.scheduled_ym === cand.ym ? 0 : 1;
            const bExact = b.inst.scheduled_ym === cand.ym ? 0 : 1;
            return aExact - bExact;
          });
        if (elig.length < 2) continue;

        const match = findMultiDealSubsetMatch_(elig, cand.netAmount);
        if (!match) continue;

        consumedExpCandKeys.add(cand.candKey);
        for (const ck of cand.childCandKeys || []) consumedExpCandKeys.add(ck);
        const accCost = accByExtId.get(cand.externalBillId) || null;
        for (const chosenInst of match.chosen) {
          await linkInstalmentToBill(chosenInst, {
            externalBillId: cand.externalBillId,
            accCost,
            billStatus: cand.status,
            billPaidDate: cand.paidDate,
            billDate: cand.txnDate,
          });
        }
      }
    }
  }

  // Pass B: Upgrade existing `invoiced` instalments -> `paid` once the accounting bill is settled
  const paidUpgradeQueue = [];
  for (const inst of instalments) {
    if (inst.status !== "invoiced") continue;
    const extId = String(inst.external_bill_id || "").trim();
    const accCost =
      (inst.accounting_direct_cost_id ? accById.get(inst.accounting_direct_cost_id) : null) ||
      (extId ? accByExtId.get(extId) : null) ||
      null;
    const matchedEntry = extId ? entryByExtId.get(extId) || null : null;
    const matchedExpBill = extId ? expenseBillByExtId.get(extId) || null : null;
    const currentStatus =
      accCost?.status || matchedEntry?.status || matchedExpBill?.status || (matchedExpBill?.paidDate ? "Paid" : "");
    if (!isPaidBillStatus(currentStatus) && !matchedExpBill?.paidDate) continue;

    const paidYmd =
      toIsoYmdFromAny(
        accCost?.paid_date || matchedEntry?.payment_date || matchedExpBill?.paidDate || accCost?.txn_date || matchedExpBill?.txnDate
      ) || todayYmd;
    const paidYm = paidYmd ? paidYmd.slice(0, 7) : "";

    paidUpgradeQueue.push({
      id: inst.id,
      patch: {
        status: "paid",
        paid_date: paidYmd,
        paid_month_ym: paidYm,
        ...(accCost?.id && !inst.accounting_direct_cost_id ? { accounting_direct_cost_id: accCost.id } : {}),
      },
    });

    const agr = agrById.get(inst.commission_id);
    const payeeName = getAgrDisplayName(agr);
    paidUpgradeCount++;
    logs.push(
      `[Commissions] Commission bill paid: ${payeeName} — ${formatGbpSimple(inst.effective_amount)} (${extId || accCost?.id || ""})`
    );
  }
  if (!dryRun && paidUpgradeQueue.length > 0) {
    await runChunkedParallel_(paidUpgradeQueue, 10, async (item) => {
      const { error: updErr } = await supabase
        .from("pulse_job_commission_instalments")
        .update(item.patch)
        .eq("client_id", clientId)
        .eq("id", item.id);
      if (updErr) throw new Error(`Failed upgrading external commission status to paid: ${updErr.message}`);
    });
  }

  let dirtyDomains = [];
  if (!dryRun && (matchedCount > 0 || paidUpgradeCount > 0)) {
    const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
    dirtyDomains = syncRes?.dirtyDomains || [];
  }

  return {
    ok: true,
    skipped: false,
    matchedCount,
    paidUpgradeCount,
    logs,
    dirtyDomains,
  };
}

/**
 * Loads employee commissions due / paid in a payroll import target month (plus prior-month
 * carry-forward `payable` instalments) so Payroll Import can prompt the user to mark them
 * paid or defer them before double-counting or missing payouts.
 * Returns `null` when schema `0050` is unavailable or no employee commissions match.
 */
export async function loadClientPayrollCommissionsPromptForMonth({
  clientId = undefined,
  clientName = "",
  monthKey = undefined,
  monthLabel = "",
  importedEmployees = [],
  supabase: supabaseOverride = null,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId)) || !ISO_YM_RE.test(String(monthKey || "").trim())) {
    return null;
  }
  const cleanYm = String(monthKey).trim();
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) return null;

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) return null;

  const { data: agrRows, error: agrErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_job_commissions")
      .select("*")
      .eq("client_id", clientId)
      .eq("payee_type", "employee")
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (agrErr || !agrRows || agrRows.length === 0) return null;

  const [instRes, empRes, jobsRes, seriesRes, tenantKeyInfo] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("scheduled_ym", { ascending: true })
        .order("id", { ascending: true })
    ),
    supabase.from("pulse_employees").select("*").eq("client_id", clientId),
    fetchAllPagedRows(() =>
      supabase.from("pulse_jobs").select("id, customer_name, job_name, retainer_series_id").eq("client_id", clientId).order("id", { ascending: true })
    ),
    supabase.from("pulse_retainer_series").select("id, customer_name, series_name").eq("client_id", clientId),
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
  ]);
  if (instRes.error) return null;

  const agrById = new Map(agrRows.map((a) => [a.id, a]));
  const empById = new Map((empRes.data || []).map((e) => [e.id, e]));
  const jobsById = new Map((jobsRes.data || []).map((j) => [j.id, j]));
  const seriesById = new Map((seriesRes.data || []).map((s) => [s.id, s]));

  const relevantInsts = (instRes.data || []).filter((inst) => {
    if (!inst || !agrById.has(inst.commission_id)) return false;
    const st = String(inst.status || "").toLowerCase();
    if (st === "cancelled" || st === "pipeline") return false;
    const schYm = String(inst.scheduled_ym || "").trim();
    const paidYm = String(inst.paid_month_ym || "").trim();
    if (st === "paid") {
      return paidYm ? paidYm === cleanYm : schYm === cleanYm;
    }
    if (schYm === cleanYm && (st === "payable" || st === "scheduled")) return true;
    if (st === "payable" && schYm !== "" && schYm < cleanYm) return true;
    return false;
  });

  if (relevantInsts.length === 0) return null;

  const importedByNormName = new Map();
  for (const imp of importedEmployees || []) {
    const nm = normText(imp?.name || imp?.mappedName);
    if (nm && !importedByNormName.has(nm)) importedByNormName.set(nm, imp);
  }

  const fyCal = tenantKeyInfo?.fy_start_date
    ? computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount: Math.max(3, Number(tenantKeyInfo?.fy_count) || 3) })
    : null;
  const mInfo = fyCal?.monthByYm?.get(cleanYm) || null;

  const groupedByEmp = new Map();
  for (const inst of relevantInsts) {
    const agr = agrById.get(inst.commission_id);
    if (!agr?.employee_id) continue;
    const empId = String(agr.employee_id);
    const empRow = empById.get(empId) || null;
    const empName = String(empRow?.employee_name || agr.payee_display_name || "Employee").trim();
    if (!groupedByEmp.has(empId)) {
      const imp = importedByNormName.get(normText(empName)) || null;
      const baseForecast = empRow && mInfo ? resolveEmployeeMonthlyBaseSalaryForecast(empRow, mInfo) : 0;
      groupedByEmp.set(empId, {
        employeeId: empId,
        employeeName: empName,
        baseSalaryForecast: round2(baseForecast),
        importedGrossPay: imp ? round2(toNum(imp.salary ?? imp.grossPay, 0)) : null,
        unsettledTotal: 0,
        paidTotal: 0,
        expectedCombinedGross: round2(baseForecast),
        instalments: [],
      });
    }

    const bucket = groupedByEmp.get(empId);
    const amt = round2(toNum(inst.effective_amount, 0));
    const st = String(inst.status || "").toLowerCase();
    const job = inst.job_id ? jobsById.get(inst.job_id) || null : null;
    const ser = agr.retainer_series_id ? seriesById.get(agr.retainer_series_id) || null : null;

    if (st === "paid") bucket.paidTotal = round2(bucket.paidTotal + amt);
    else bucket.unsettledTotal = round2(bucket.unsettledTotal + amt);

    bucket.expectedCombinedGross = round2(bucket.baseSalaryForecast + bucket.unsettledTotal + bucket.paidTotal);
    bucket.instalments.push({
      id: inst.id,
      commissionId: inst.commission_id,
      customerName: job?.customer_name || ser?.customer_name || "",
      jobName: job?.job_name || ser?.series_name || "",
      description: inst.description || "",
      scheduledYm: inst.scheduled_ym || "",
      scheduledLabel: formatYmShortLabel(inst.scheduled_ym || ""),
      amount: amt,
      status: st,
      isCarryForward: Boolean(st !== "paid" && inst.scheduled_ym && inst.scheduled_ym < cleanYm),
    });
  }

  const employeesList = [...groupedByEmp.values()].filter((e) => e.instalments.length > 0);
  if (employeesList.length === 0) return null;

  let totalPayableAmount = 0;
  let totalPaidAmount = 0;
  let unsettledCount = 0;
  for (const e of employeesList) {
    totalPayableAmount = round2(totalPayableAmount + e.unsettledTotal);
    totalPaidAmount = round2(totalPaidAmount + e.paidTotal);
    unsettledCount += e.instalments.filter((i) => i.status !== "paid").length;
  }

  const nextMonthYm = addMonthsToYm(cleanYm, 1);
  return {
    clientId,
    clientName: clientName || "",
    monthKey: cleanYm,
    monthLabel: monthLabel || formatYmShortLabel(cleanYm),
    nextMonthYm,
    nextMonthLabel: formatYmShortLabel(nextMonthYm),
    totalPayableAmount,
    totalPaidAmount,
    unsettledCount,
    allSettled: unsettledCount === 0,
    employees: employeesList,
  };
}

/**
 * Loads summary counts/totals of unsettled employee commissions up to `monthKey`
 * grouped by `client_name`, for EoM Overview task pills.
 */
export async function loadEomPayableCommissionsSummaryByClient({
  monthKey = undefined,
  supabase: supabaseOverride = null,
} = {}) {
  if (!ISO_YM_RE.test(String(monthKey || "").trim())) return {};
  const cleanYm = String(monthKey).trim();
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) return {};

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) return {};

  const { data: agrRows, error: agrErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_job_commissions")
      .select("id, client_id, client_name")
      .eq("payee_type", "employee")
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (agrErr || !agrRows || agrRows.length === 0) return {};

  const instRes = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_job_commission_instalments")
      .select("id, commission_id, status, scheduled_ym, effective_amount")
      .in("status", ["payable", "scheduled"])
      .lte("scheduled_ym", cleanYm)
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (instRes.error || !instRes.data) return {};

  const agrById = new Map(agrRows.map((a) => [a.id, a]));
  const out = {};

  for (const inst of instRes.data) {
    const agr = agrById.get(inst?.commission_id);
    if (!agr?.client_name) continue;
    const cName = String(agr.client_name).trim();
    if (!cName || !isPrototypeSafeKey(cName)) continue;
    const schYm = String(inst.scheduled_ym || "").trim();
    const st = String(inst.status || "").toLowerCase();
    // Scheduled (not yet payable) is only included for the current target month; prior-month only if `payable`
    if (st === "scheduled" && schYm < cleanYm) continue;
    const amt = round2(toNum(inst.effective_amount, 0));
    if (amt <= 0) continue;

    if (!out[cName]) {
      out[cName] = {
        count: 0,
        payableCount: 0,
        totalAmount: 0,
        targetMonthKey: cleanYm,
      };
    }
    out[cName].count += 1;
    if (st === "payable") out[cName].payableCount += 1;
    out[cName].totalAmount = round2(out[cName].totalAmount + amt);
  }

  return out;
}

// ============================================================================
// STAGE 4 AUTOMATED CRM COMMISSION & LEAD-SOURCE RULE RECONCILER
// ============================================================================

function normalizeCrmDealMatchKey_(customerName, jobName) {
  const c = String(customerName || "").trim().toLowerCase().replace(/\s+/g, " ");
  const j = String(jobName || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!c && !j) return "";
  return `${c}:::${j}`;
}

function readCrmDealPayloadField_(crmDeal, columnName, headerIndexMap = null) {
  const col = String(columnName || "").trim();
  if (!col || !crmDeal) return "";
  const payload = crmDeal.raw_payload && typeof crmDeal.raw_payload === "object" ? crmDeal.raw_payload : null;
  if (payload && isPrototypeSafeKey(col)) {
    if (Object.hasOwn(payload, col) && payload[col] !== undefined && payload[col] !== null) {
      return String(payload[col]).trim();
    }
    const lowerTarget = col.toLowerCase();
    for (const [k, v] of Object.entries(payload)) {
      if (!isPrototypeSafeKey(k)) continue;
      if (String(k).trim().toLowerCase() === lowerTarget && v !== undefined && v !== null) {
        return String(v).trim();
      }
    }
    if (headerIndexMap instanceof Map && headerIndexMap.has(lowerTarget)) {
      const idx = headerIndexMap.get(lowerTarget);
      const colKey = `Col_${idx + 1}`;
      if (Object.hasOwn(payload, colKey) && payload[colKey] !== undefined && payload[colKey] !== null) {
        return String(payload[colKey]).trim();
      }
    }
  }
  return "";
}

function crmAgreementFieldsDiffer_(existing, desired) {
  if (!existing) return true;
  if (String(existing.source || "manual") !== String(desired.source)) return true;
  if (String(existing.tab_type || "confirmed") !== String(desired.tab_type)) return true;
  if (String(existing.payee_type || "") !== String(desired.payee_type)) return true;
  if ((existing.employee_id || null) !== (desired.employee_id || null)) return true;
  if ((existing.outgoing_item_id || null) !== (desired.outgoing_item_id || null)) return true;
  if (String(existing.payee_display_name || "") !== String(desired.payee_display_name || "")) return true;
  if (String(existing.calc_basis || "") !== String(desired.calc_basis)) return true;
  if (Math.abs(toNum(existing.rate_pct, 0) - toNum(desired.rate_pct, 0)) > 0.000001) return true;
  if (Math.abs(round2(toNum(existing.fixed_amount, 0)) - round2(toNum(desired.fixed_amount, 0))) > 0.005) return true;
  if (String(existing.payment_trigger || "") !== String(desired.payment_trigger)) return true;
  if (Number(existing.spread_months || 1) !== Number(desired.spread_months || 1)) return true;
  if (String(existing.spread_anchor || "confirmation") !== String(desired.spread_anchor || "confirmation")) return true;
  if (String(existing.retainer_duration_mode || "ongoing") !== String(desired.retainer_duration_mode || "ongoing")) return true;
  if ((existing.retainer_duration_months ?? null) !== (desired.retainer_duration_months ?? null)) return true;
  if (String(existing.crm_raw_payee || "") !== String(desired.crm_raw_payee || "")) return true;
  if (String(existing.crm_raw_rate || "") !== String(desired.crm_raw_rate || "")) return true;
  if (String(existing.crm_raw_terms || "") !== String(desired.crm_raw_terms || "")) return true;
  return false;
}

/**
 * Reconciles explicit CRM commission columns (`crm_deals_raw.raw_payload`) and
 * client `leadSourceRules` into `pulse_job_commissions`, resolving payees via
 * `pulse_commission_payee_aliases` / employee / contractor names (or `'unlinked'`),
 * while preserving all `source = 'manual'` and `crm_locked = true` agreements.
 */
export async function reconcileClientCrmCommissions({
  clientId = undefined,
  clientName = "",
  dryRun = false,
  supabase: supabaseOverride = null,
} = {}) {
  const empty = {
    createdCount: 0,
    updatedCount: 0,
    linkedCount: 0,
    unlinkedCount: 0,
    logs: [],
    dirtyDomains: [],
  };
  if (!clientId || !UUID_RE.test(String(clientId))) return empty;
  const supabase = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!supabase) return empty;

  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) return empty;

  const tenantKeyInfo = await loadTenantKeyInfo(clientId, { supabase }).catch(() => null);
  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  if (!clientConfig.enabled) return empty;

  const cfm = /** @type {Record<string, any>} */ (clientConfig.crmFieldMappings || {});
  const hasCrmMappings = Boolean(cfm.commissionPayee || cfm.commissionRateOrAmount);
  const activeLeadRules = (clientConfig.leadSourceRules || []).filter((r) => r.enabled && r.leadSource);

  const { data: existingCommData, error: existingErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_job_commissions")
      .select(
        "id, client_id, client_name, job_id, retainer_series_id, tab_type, payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, rate_pct, fixed_amount, payment_trigger, spread_months, spread_anchor, retainer_duration_mode, retainer_duration_months, source, crm_locked, crm_raw_payee, crm_raw_rate, crm_raw_terms"
      )
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (existingErr) throw new Error(`Failed loading commissions for CRM reconcile: ${existingErr.message}`);
  const existingAgreements = existingCommData || [];

  const hasUnlinkedExisting = existingAgreements.some((a) => a.payee_type === "unlinked");
  if (!hasCrmMappings && activeLeadRules.length === 0 && !hasUnlinkedExisting) {
    return empty;
  }

  let syncCfg = null;
  if (hasCrmMappings) {
    try {
      syncCfg = await loadTenantConnectorConfig({ clientId, clientName }, { supabase });
    } catch {
      syncCfg = null;
    }
  }

  const [jobsRes, seriesRes, aliasRes, empRes, outgRes, crmDealsRes, lockedInstRes] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_jobs")
        .select(
          "id, tab_type, customer_name, job_name, project_code, lead_source, job_type, uneven_split, retainer_series_id, copied_to_confirmed, likelihood_pct, is_job_costing, jc_prop_succ_fee_pct, extra_fields"
        )
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    supabase
      .from("pulse_retainer_series")
      .select("id, tab_type, customer_name, series_name, project_code")
      .eq("client_id", clientId),
    supabase
      .from("pulse_commission_payee_aliases")
      .select("id, alias_normalized, alias_raw, payee_type, employee_id, outgoing_item_id")
      .eq("client_id", clientId),
    supabase.from("pulse_employees").select("id, employee_name, end_date, raw_scalars").eq("client_id", clientId),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_items")
        .select("id, name, section, row_type, sheet_row_num, vat_applicable, delivery_pct")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    hasCrmMappings
      ? fetchAllPagedRows((from, to) =>
          supabase
            .from("crm_deals_raw")
            .select("id, external_id, deal_name, company_name, project_code, lead_source, matched_job_id, raw_payload")
            .eq("client_id", clientId)
            .order("id", { ascending: true })
            .range(from, to)
        )
      : Promise.resolve({ data: [] }),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("commission_id, status")
        .eq("client_id", clientId)
        .in("status", ["paid", "invoiced"])
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);

  const jobs = jobsRes.data || [];
  const seriesList = seriesRes.data || [];
  const aliases = aliasRes.data || [];
  const empRows = (empRes.data || []).filter((e) => !isSystemCommissionEmployeeRow(e));
  const allOutItems = (outgRes.data || []).filter(
    (c) => c?.row_type !== "header" && !isAnySystemCommissionExpenseRow_(c) && String(c?.name || "").trim()
  );
  const crmDeals = crmDealsRes.data || [];
  const lockedCommissionIds = new Set(
    (lockedInstRes?.data || []).map((inst) => inst?.commission_id).filter(Boolean)
  );

  const empById = new Map();
  const employeesByNorm = new Map();
  for (const e of empRows) {
    if (!e?.id) continue;
    empById.set(e.id, e);
    const k = normalizePayeeAliasKey(e.employee_name);
    if (!k) continue;
    const prev = employeesByNorm.get(k);
    if (!prev || (!e.end_date && prev.end_date)) {
      employeesByNorm.set(k, e);
    }
  }

  const expById = new Map();
  const contrById = new Map();
  const contractorsByNorm = new Map();
  for (const c of allOutItems) {
    if (!c?.id) continue;
    const isExp =
      c.section === "expense" || (Number(c.sheet_row_num) >= 126 && Number(c.sheet_row_num) <= 223);
    if (isExp) {
      expById.set(c.id, c);
    } else if (c.section === "contractor") {
      contrById.set(c.id, c);
      const k = normalizePayeeAliasKey(c.name);
      if (k && !contractorsByNorm.has(k)) contractorsByNorm.set(k, c);
    }
  }

  const externalPayeesByNorm = new Map();
  for (const ep of clientConfig.externalPayees || []) {
    const k = normalizePayeeAliasKey(ep?.name);
    if (k && !externalPayeesByNorm.has(k)) externalPayeesByNorm.set(k, ep);
  }

  const aliasesByNorm = new Map();
  for (const al of aliases) {
    if (al?.alias_normalized) aliasesByNorm.set(al.alias_normalized, al);
  }
  const knownSingleKeys = new Set([
    ...aliasesByNorm.keys(),
    ...employeesByNorm.keys(),
    ...externalPayeesByNorm.keys(),
    ...contractorsByNorm.keys(),
  ]);

  const resolveExpenseRowForPayee = async ({
    preferredItemId = null,
    costType = "delivery",
    vatFlag = "No",
  } = {}) => {
    if (preferredItemId && expById.has(preferredItemId)) {
      return expById.get(preferredItemId);
    }
    return ensureCommissionExpenseRow_({
      supabase,
      clientId,
      clientName: clientName || tenantKeyInfo?.client_name || "",
      costType,
      preferredItemId,
      clientConfig,
      vatFlag,
      existingItems: allOutItems,
      dryRun,
    });
  };

  const resolvePayee = async (rawName) => {
    const extracted = extractCrmCommissionPayeeName(rawName);
    const clean = sanitizeJsonStringField(extracted || rawName || "").slice(0, 160);
    const norm = normalizePayeeAliasKey(clean);
    if (!norm) {
      return {
        payeeType: "unlinked",
        employeeId: null,
        outgoingItemId: null,
        payeeDisplayName: "Unassigned CRM payee",
      };
    }
    const alias = aliasesByNorm.get(norm);
    if (alias) {
      if (alias.payee_type === "employee" && alias.employee_id && empById.has(alias.employee_id)) {
        const emp = empById.get(alias.employee_id);
        return {
          payeeType: "employee",
          employeeId: emp.id,
          outgoingItemId: null,
          payeeDisplayName: String(emp.employee_name || clean).trim(),
        };
      }
      if (alias.payee_type === "contractor") {
        const aliasTargetName =
          (isPrototypeSafeKey(norm) && clientConfig.aliasTargetNames?.[norm]) || "";
        const contr = alias.outgoing_item_id ? contrById.get(alias.outgoing_item_id) || null : null;
        const expRow = await resolveExpenseRowForPayee({
          preferredItemId: alias.outgoing_item_id && expById.has(alias.outgoing_item_id) ? alias.outgoing_item_id : null,
          costType: "delivery",
        });
        const displayName = String(
          aliasTargetName ||
            externalPayeesByNorm.get(norm)?.name ||
            contr?.name ||
            clean
        ).trim();
        return {
          payeeType: "contractor",
          employeeId: null,
          outgoingItemId: expRow?.id || alias.outgoing_item_id || null,
          payeeDisplayName: displayName,
        };
      }
    }
    if (employeesByNorm.has(norm)) {
      const emp = employeesByNorm.get(norm);
      return {
        payeeType: "employee",
        employeeId: emp.id,
        outgoingItemId: null,
        payeeDisplayName: String(emp.employee_name || clean).trim(),
      };
    }
    if (externalPayeesByNorm.has(norm)) {
      const ep = externalPayeesByNorm.get(norm);
      const expRow = await resolveExpenseRowForPayee({
        costType: ep.defaultCostType || "delivery",
        vatFlag: ep.vatApplicable || "No",
      });
      return {
        payeeType: "contractor",
        employeeId: null,
        outgoingItemId: expRow?.id || null,
        payeeDisplayName: String(ep.name || clean).trim(),
      };
    }
    if (contractorsByNorm.has(norm)) {
      const contr = contractorsByNorm.get(norm);
      const expRow = await resolveExpenseRowForPayee({ costType: "delivery" });
      return {
        payeeType: "contractor",
        employeeId: null,
        outgoingItemId: expRow?.id || contr.id,
        payeeDisplayName: String(contr.name || clean).trim(),
      };
    }
    return {
      payeeType: "unlinked",
      employeeId: null,
      outgoingItemId: null,
      payeeDisplayName: clean,
    };
  };

  let createdCount = 0;
  let updatedCount = 0;
  let linkedCount = 0;
  const logs = [];

  // Pass 1: Self-heal any previously unlinked agreements if a matching employee/external payee/alias now exists
  const unlinkedUpdQueue = [];
  for (const agr of existingAgreements) {
    if (agr.payee_type !== "unlinked") continue;
    const rawCandidate = agr.crm_raw_payee || agr.payee_display_name || "";
    const resolved = await resolvePayee(rawCandidate);
    if (resolved.payeeType === "employee" || resolved.payeeType === "contractor") {
      unlinkedUpdQueue.push({
        id: agr.id,
        patch: {
          payee_type: resolved.payeeType,
          employee_id: resolved.employeeId,
          outgoing_item_id: resolved.outgoingItemId,
          payee_display_name: resolved.payeeDisplayName,
        },
      });
      agr.payee_type = resolved.payeeType;
      agr.employee_id = resolved.employeeId;
      agr.outgoing_item_id = resolved.outgoingItemId;
      agr.payee_display_name = resolved.payeeDisplayName;
      linkedCount++;
      logs.push(`[Commissions] Linked payee '${rawCandidate}' -> ${resolved.payeeDisplayName} (${resolved.payeeType}).`);
    }
  }
  if (!dryRun && unlinkedUpdQueue.length > 0) {
    await runChunkedParallel_(unlinkedUpdQueue, 10, async (item) => {
      const { error: updErr } = await supabase
        .from("pulse_job_commissions")
        .update(item.patch)
        .eq("client_id", clientId)
        .eq("id", item.id);
      if (updErr) throw new Error(`Failed self-healing unlinked commission payee: ${updErr.message}`);
    });
  }

  if (!hasCrmMappings && activeLeadRules.length === 0) {
    if (linkedCount > 0 && !dryRun) {
      const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
      return {
        createdCount: 0,
        updatedCount: 0,
        linkedCount,
        unlinkedCount: existingAgreements.filter((a) => a.payee_type === "unlinked").length,
        logs,
        dirtyDomains: syncRes.dirtyDomains || ["salaries", "outgoings"],
      };
    }
    return {
      ...empty,
      linkedCount,
      unlinkedCount: existingAgreements.filter((a) => a.payee_type === "unlinked").length,
      logs,
    };
  }

  // Index CRM deals
  const headerIndexMap = new Map();
  if (Array.isArray(syncCfg?.crm_raw_headers)) {
    syncCfg.crm_raw_headers.forEach((h, idx) => {
      const cleanH = String(h ?? "").trim().toLowerCase();
      if (cleanH && !headerIndexMap.has(cleanH)) headerIndexMap.set(cleanH, idx);
    });
  }

  const crmByMatchedJobId = new Map();
  const crmByProjectCode = new Map();
  const crmByNamePair = new Map();
  for (const cd of crmDeals) {
    if (cd?.matched_job_id) crmByMatchedJobId.set(cd.matched_job_id, cd);
    const codeKey = normText(cd?.project_code);
    if (codeKey && !crmByProjectCode.has(codeKey)) crmByProjectCode.set(codeKey, cd);
    const pairKey = normalizeCrmDealMatchKey_(cd?.company_name, cd?.deal_name);
    if (pairKey && !crmByNamePair.has(pairKey)) crmByNamePair.set(pairKey, cd);
  }

  // Group jobs by retainer series and index Confirmed project codes to skip archived/superseded Pipeline rows
  const jobsBySeriesId = new Map();
  const confirmedProjectCodes = new Set();
  for (const s of seriesList) {
    if (normText(s?.tab_type) !== "pipeline" && normText(s?.project_code)) {
      confirmedProjectCodes.add(normText(s.project_code));
    }
  }
  for (const j of jobs) {
    if (normText(j?.tab_type) !== "pipeline" && normText(j?.project_code)) {
      confirmedProjectCodes.add(normText(j.project_code));
    }
    if (j?.retainer_series_id) {
      if (!jobsBySeriesId.has(j.retainer_series_id)) jobsBySeriesId.set(j.retainer_series_id, []);
      jobsBySeriesId.get(j.retainer_series_id).push(j);
    }
  }

  // Canonical deal targets (excluding lost 0% or copied-to-Confirmed pipeline deals)
  const dealTargets = [];
  const handledSeriesIds = new Set();
  for (const s of seriesList) {
    if (!s?.id) continue;
    handledSeriesIds.add(s.id);
    const sTab = normText(s.tab_type) === "pipeline" ? "pipeline" : "confirmed";
    const serJobs = jobsBySeriesId.get(s.id) || [];
    if (sTab === "pipeline") {
      if (normText(s.project_code) && confirmedProjectCodes.has(normText(s.project_code))) continue;
      if (
        serJobs.length > 0 &&
        serJobs.every((j) => isCopiedToConfirmedFlag(j.copied_to_confirmed) || normalizeLikelihoodPct(j.likelihood_pct, "pipeline") <= 0)
      ) {
        continue;
      }
    }
    const leadSource = serJobs.find((j) => String(j?.lead_source || "").trim())?.lead_source || "";
    dealTargets.push({
      jobId: null,
      retainerSeriesId: s.id,
      tabType: sTab,
      customerName: String(s.customer_name || "").trim(),
      jobName: String(s.series_name || "").trim(),
      projectCode: String(s.project_code || "").trim(),
      leadSource: String(leadSource || "").trim(),
      isRetainer: true,
      hasLegacyProposalFee: serJobs.some((j) => toNum(j?.jc_prop_succ_fee_pct, 0) > 0 || Boolean(j?.extra_fields?._commissionCrmSkip)),
      memberJobIds: serJobs.map((j) => j.id).filter(Boolean),
    });
  }
  for (const j of jobs) {
    if (!j?.id) continue;
    if (j.retainer_series_id && handledSeriesIds.has(j.retainer_series_id)) continue;
    const jTab = normText(j.tab_type) === "pipeline" ? "pipeline" : "confirmed";
    if (jTab === "pipeline") {
      if (isCopiedToConfirmedFlag(j.copied_to_confirmed)) continue;
      if (normalizeLikelihoodPct(j.likelihood_pct, "pipeline") <= 0) continue;
      if (normText(j.project_code) && confirmedProjectCodes.has(normText(j.project_code))) continue;
    }
    dealTargets.push({
      jobId: j.id,
      retainerSeriesId: null,
      tabType: jTab,
      customerName: String(j.customer_name || "").trim(),
      jobName: String(j.job_name || "").trim(),
      projectCode: String(j.project_code || "").trim(),
      leadSource: String(j.lead_source || "").trim(),
      isRetainer: Boolean(isRetainerJobRow(j)),
      hasLegacyProposalFee: toNum(j?.jc_prop_succ_fee_pct, 0) > 0 || Boolean(j?.extra_fields?._commissionCrmSkip),
      memberJobIds: [j.id],
    });
  }

  const agreementsByDealKey = new Map();
  for (const agr of existingAgreements) {
    const dk = agr.retainer_series_id ? `series:${agr.retainer_series_id}` : `job:${agr.job_id || ""}`;
    if (!agreementsByDealKey.has(dk)) agreementsByDealKey.set(dk, []);
    agreementsByDealKey.get(dk).push(agr);
  }

  for (const deal of dealTargets) {
    if (deal.hasLegacyProposalFee) continue;
    const dk = deal.retainerSeriesId ? `series:${deal.retainerSeriesId}` : `job:${deal.jobId}`;
    const existingForDeal = agreementsByDealKey.get(dk) || [];

    // Find matching crm_deals_raw row
    let matchedCrm = null;
    for (const jid of deal.memberJobIds) {
      if (crmByMatchedJobId.has(jid)) {
        matchedCrm = crmByMatchedJobId.get(jid);
        break;
      }
    }
    if (!matchedCrm && deal.projectCode) {
      matchedCrm = crmByProjectCode.get(normText(deal.projectCode)) || null;
    }
    if (!matchedCrm) {
      const pk = normalizeCrmDealMatchKey_(deal.customerName, deal.jobName);
      if (pk) matchedCrm = crmByNamePair.get(pk) || null;
    }

    const effectiveLeadSource = String(deal.leadSource || matchedCrm?.lead_source || "").trim();
    const matchingLeadRules = effectiveLeadSource
      ? activeLeadRules.filter((r) => normalizePayeeAliasKey(r.leadSource) === normalizePayeeAliasKey(effectiveLeadSource))
      : [];

    const rawPayeeRaw = matchedCrm ? readCrmDealPayloadField_(matchedCrm, cfm.commissionPayee, headerIndexMap) : "";
    const crmPayeeTokens =
      matchedCrm && cfm.commissionPayee ? extractCrmCommissionPayeeNames(rawPayeeRaw, { knownSingleKeys }) : [];
    const isExplicitBlankOrPlaceholderPayee =
      Boolean(cfm.commissionPayee && String(rawPayeeRaw || "").trim()) && crmPayeeTokens.length === 0;
    const rawRate = matchedCrm ? readCrmDealPayloadField_(matchedCrm, cfm.commissionRateOrAmount, headerIndexMap) : "";
    const rawTerms = matchedCrm ? readCrmDealPayloadField_(matchedCrm, cfm.commissionTerms, headerIndexMap) : "";

    let parsedRate =
      hasCrmMappings && matchedCrm
        ? parseCrmCommissionRateOrAmount(rawRate, {
            headerHint: cfm.commissionRateOrAmount,
            rawTerms,
          })
        : null;
    if (
      !parsedRate &&
      matchedCrm &&
      !cfm.commissionRateOrAmount &&
      crmPayeeTokens.length > 0 &&
      /[%£$€]|\b(?:fixed|flat|gbp|usd|eur)\b/i.test(rawPayeeRaw)
    ) {
      parsedRate = parseCrmCommissionRateOrAmount(rawPayeeRaw, { rawTerms });
    }
    if (
      !parsedRate &&
      matchedCrm &&
      crmPayeeTokens.length > 0 &&
      clientConfig.defaultCalcBasis &&
      clientConfig.defaultCalcBasis !== "none"
    ) {
      if (clientConfig.defaultCalcBasis === "fixed_amount" && clientConfig.defaultFixedAmount > 0) {
        parsedRate = {
          calcBasis: "fixed_amount",
          ratePct: 0,
          fixedAmount: clientConfig.defaultFixedAmount,
        };
      } else if (
        (clientConfig.defaultCalcBasis === "pct_fee_revenue" ||
          clientConfig.defaultCalcBasis === "pct_gross_margin") &&
        clientConfig.defaultRatePct > 0
      ) {
        parsedRate = {
          calcBasis: clientConfig.defaultCalcBasis,
          ratePct: clientConfig.defaultRatePct,
          fixedAmount: 0,
        };
      }
    }
    if (isExplicitBlankOrPlaceholderPayee && !rawRate) {
      parsedRate = null;
    }

    const desiredSpecs = [];

    if (parsedRate && !isExplicitBlankOrPlaceholderPayee) {
      const parsedTerms = parseCrmCommissionTerms(rawTerms, clientConfig);
      const dealIsRetainer = Boolean(deal.retainerSeriesId || deal.isRetainer);
      const clientFallbackName = clientName || tenantKeyInfo?.client_name || "";
      if (crmPayeeTokens.length > 0) {
        const splitRates = splitCommissionRateEvenly(parsedRate, crmPayeeTokens.length);
        for (let idx = 0; idx < crmPayeeTokens.length; idx++) {
          const token = crmPayeeTokens[idx];
          const resolvedPayee = await resolvePayee(token);
          const rateSlice = splitRates[idx] || parsedRate;
          desiredSpecs.push({
            client_id: clientId,
            client_name: clientFallbackName,
            job_id: deal.jobId,
            retainer_series_id: deal.retainerSeriesId,
            tab_type: deal.tabType,
            payee_type: resolvedPayee.payeeType,
            employee_id: resolvedPayee.employeeId,
            outgoing_item_id: resolvedPayee.outgoingItemId,
            payee_display_name: resolvedPayee.payeeDisplayName,
            calc_basis: rateSlice.calcBasis,
            rate_pct: rateSlice.ratePct,
            fixed_amount: rateSlice.fixedAmount,
            payment_trigger: parsedTerms.paymentTrigger,
            spread_months: parsedTerms.spreadMonths,
            spread_anchor: parsedTerms.spreadAnchor,
            retainer_duration_mode: dealIsRetainer ? parsedTerms.retainerDurationMode : "ongoing",
            retainer_duration_months: dealIsRetainer ? parsedTerms.retainerDurationMonths : null,
            timing_override_mode: "inherit",
            source: "crm",
            crm_locked: false,
            crm_raw_payee: sanitizeJsonStringField(token).slice(0, 160),
            crm_raw_rate: sanitizeJsonStringField(rawRate).slice(0, 160),
            crm_raw_terms: sanitizeJsonStringField(rawTerms).slice(0, 240),
            notes: "",
          });
        }
      } else {
        let resolvedPayee;
        if (matchingLeadRules.length > 0) {
          const r = matchingLeadRules[0];
          if (r.payeeType === "employee" && r.employeeId && empById.has(r.employeeId)) {
            const emp = empById.get(r.employeeId);
            resolvedPayee = {
              payeeType: "employee",
              employeeId: emp.id,
              outgoingItemId: null,
              payeeDisplayName: String(emp.employee_name || r.payeeDisplayName || "").trim(),
            };
          } else if (r.payeeType === "contractor") {
            const expRow = await resolveExpenseRowForPayee({
              preferredItemId: r.outgoingItemId && expById.has(r.outgoingItemId) ? r.outgoingItemId : null,
              costType: "delivery",
            });
            const contr = r.outgoingItemId ? contrById.get(r.outgoingItemId) : null;
            resolvedPayee = {
              payeeType: "contractor",
              employeeId: null,
              outgoingItemId: expRow?.id || r.outgoingItemId || null,
              payeeDisplayName: String(r.payeeDisplayName || contr?.name || "").trim(),
            };
          } else {
            resolvedPayee = await resolvePayee(r.payeeDisplayName);
          }
        } else {
          resolvedPayee = await resolvePayee("");
        }

        desiredSpecs.push({
          client_id: clientId,
          client_name: clientFallbackName,
          job_id: deal.jobId,
          retainer_series_id: deal.retainerSeriesId,
          tab_type: deal.tabType,
          payee_type: resolvedPayee.payeeType,
          employee_id: resolvedPayee.employeeId,
          outgoing_item_id: resolvedPayee.outgoingItemId,
          payee_display_name: resolvedPayee.payeeDisplayName,
          calc_basis: parsedRate.calcBasis,
          rate_pct: parsedRate.ratePct,
          fixed_amount: parsedRate.fixedAmount,
          payment_trigger: parsedTerms.paymentTrigger,
          spread_months: parsedTerms.spreadMonths,
          spread_anchor: parsedTerms.spreadAnchor,
          retainer_duration_mode: dealIsRetainer ? parsedTerms.retainerDurationMode : "ongoing",
          retainer_duration_months: dealIsRetainer ? parsedTerms.retainerDurationMonths : null,
          timing_override_mode: "inherit",
          source: "crm",
          crm_locked: false,
          crm_raw_payee: sanitizeJsonStringField(rawPayeeRaw).slice(0, 160),
          crm_raw_rate: sanitizeJsonStringField(rawRate).slice(0, 160),
          crm_raw_terms: sanitizeJsonStringField(rawTerms).slice(0, 240),
          notes: "",
        });
      }
    } else if (matchingLeadRules.length > 0 && !isExplicitBlankOrPlaceholderPayee) {
      // Only apply lead-source rules if no manual or explicit CRM agreement exists on the deal
      const hasHigherPriorityAgr = existingForDeal.some(
        (a) => a.source === "manual" || a.source === "crm" || Boolean(a.crm_locked)
      );
      if (!hasHigherPriorityAgr) {
        for (const r of matchingLeadRules) {
          const hasRate = r.calcBasis === "fixed_amount" ? r.fixedAmount > 0 : r.ratePct > 0;
          if (!hasRate) continue;
          let resolvedPayee = null;
          if (r.payeeType === "employee" && r.employeeId && empById.has(r.employeeId)) {
            const emp = empById.get(r.employeeId);
            resolvedPayee = {
              payeeType: "employee",
              employeeId: emp.id,
              outgoingItemId: null,
              payeeDisplayName: String(emp.employee_name || r.payeeDisplayName || "").trim(),
            };
          } else if (r.payeeType === "contractor") {
            const expRow = await resolveExpenseRowForPayee({
              preferredItemId: r.outgoingItemId && expById.has(r.outgoingItemId) ? r.outgoingItemId : null,
              costType: "delivery",
            });
            const contr = r.outgoingItemId ? contrById.get(r.outgoingItemId) : null;
            resolvedPayee = {
              payeeType: "contractor",
              employeeId: null,
              outgoingItemId: expRow?.id || r.outgoingItemId || null,
              payeeDisplayName: String(r.payeeDisplayName || contr?.name || "").trim(),
            };
          } else {
            resolvedPayee = await resolvePayee(r.payeeDisplayName);
          }

          desiredSpecs.push({
            client_id: clientId,
            client_name: clientName || tenantKeyInfo?.client_name || "",
            job_id: deal.jobId,
            retainer_series_id: deal.retainerSeriesId,
            tab_type: deal.tabType,
            payee_type: resolvedPayee.payeeType,
            employee_id: resolvedPayee.employeeId,
            outgoing_item_id: resolvedPayee.outgoingItemId,
            payee_display_name: resolvedPayee.payeeDisplayName,
            calc_basis: r.calcBasis,
            rate_pct: r.ratePct,
            fixed_amount: r.fixedAmount,
            payment_trigger: r.paymentTrigger,
            spread_months: r.spreadMonths,
            spread_anchor: r.spreadAnchor,
            retainer_duration_mode: deal.retainerSeriesId ? r.retainerDurationMode : "ongoing",
            retainer_duration_months: deal.retainerSeriesId ? r.retainerDurationMonths : null,
            timing_override_mode: "inherit",
            source: "lead_source_rule",
            crm_locked: false,
            crm_raw_payee: sanitizeJsonStringField(resolvedPayee.payeeDisplayName).slice(0, 160),
            crm_raw_rate: "",
            crm_raw_terms: sanitizeJsonStringField(`Lead source: ${r.leadSource}`).slice(0, 240),
            notes: "",
          });
        }
      }
    }

    const crmDesiredList = desiredSpecs.filter((d) => d.source === "crm");
    if (crmDesiredList.length > 0 && existingForDeal.some((a) => Boolean(a.crm_locked))) {
      continue;
    }

    const matchedExistingAutoIds = new Set();
    const singleCrmDesired = crmDesiredList.length === 1;
    const existingAutoList = existingForDeal.filter((a) => a.source === "crm" || a.source === "lead_source_rule");
    const singleExistingAuto = existingAutoList.length === 1;

    for (const desired of desiredSpecs) {
      if (desired.source === "crm") {
        const duplicateManual = existingForDeal.find(
          (a) =>
            a.source === "manual" &&
            ((desired.employee_id && a.employee_id === desired.employee_id) ||
              (desired.outgoing_item_id &&
                a.outgoing_item_id === desired.outgoing_item_id &&
                normalizePayeeAliasKey(a.payee_display_name) === normalizePayeeAliasKey(desired.payee_display_name)))
        );
        if (duplicateManual) continue;

        const desiredRawNorm = normalizePayeeAliasKey(desired.crm_raw_payee);
        const desiredDispNorm = normalizePayeeAliasKey(desired.payee_display_name);
        const existingAuto =
          existingForDeal.find(
            (a) =>
              (a.source === "crm" || a.source === "lead_source_rule") &&
              !a.crm_locked &&
              !matchedExistingAutoIds.has(a.id) &&
              ((desired.employee_id && a.employee_id === desired.employee_id) ||
                (desiredRawNorm && normalizePayeeAliasKey(a.crm_raw_payee) === desiredRawNorm) ||
                (desired.payee_type !== "unlinked" &&
                  desiredDispNorm &&
                  normalizePayeeAliasKey(a.payee_display_name) === desiredDispNorm))
          ) ||
          (singleCrmDesired && singleExistingAuto && !existingAutoList[0].crm_locked && !matchedExistingAutoIds.has(existingAutoList[0].id)
            ? existingAutoList[0]
            : null);

        if (existingAuto) {
          matchedExistingAutoIds.add(existingAuto.id);
          if (!crmAgreementFieldsDiffer_(existingAuto, desired)) continue;
          if (!dryRun) {
            const { error: updErr } = await supabase
              .from("pulse_job_commissions")
              .update(desired)
              .eq("client_id", clientId)
              .eq("id", existingAuto.id);
            if (updErr) throw new Error(`Failed updating CRM commission agreement: ${updErr.message}`);
          }
          Object.assign(existingAuto, desired);
          updatedCount++;
          logs.push(
            `[Commissions] Updated CRM commission on ${formatClientNameDisplay(deal.customerName)} — ${deal.jobName || "Job"} (${desired.payee_display_name}).`
          );
          continue;
        }
      } else if (desired.source === "lead_source_rule") {
        const existingRule = existingForDeal.find(
          (a) =>
            a.source === "lead_source_rule" &&
            !matchedExistingAutoIds.has(a.id) &&
            ((desired.employee_id && a.employee_id === desired.employee_id) ||
              (desired.outgoing_item_id && a.outgoing_item_id === desired.outgoing_item_id) ||
              normalizePayeeAliasKey(a.payee_display_name) === normalizePayeeAliasKey(desired.payee_display_name))
        );
        if (existingRule) {
          matchedExistingAutoIds.add(existingRule.id);
          if (existingRule.crm_locked) continue;
          if (!crmAgreementFieldsDiffer_(existingRule, desired)) continue;
          if (!dryRun) {
            const { error: updErr } = await supabase
              .from("pulse_job_commissions")
              .update(desired)
              .eq("client_id", clientId)
              .eq("id", existingRule.id);
            if (updErr) throw new Error(`Failed updating lead-source commission: ${updErr.message}`);
          }
          Object.assign(existingRule, desired);
          updatedCount++;
          logs.push(
            `[Commissions] Updated lead-source rule commission on ${formatClientNameDisplay(deal.customerName)} — ${deal.jobName || "Job"} (${desired.payee_display_name}).`
          );
          continue;
        }
      }

      if (!dryRun) {
        const { data: inserted, error: insErr } = await supabase
          .from("pulse_job_commissions")
          .insert(desired)
          .select("id")
          .single();
        if (insErr) throw new Error(`Failed creating CRM commission agreement: ${insErr.message}`);
        const newRow = { ...desired, id: inserted?.id };
        existingForDeal.push(newRow);
        existingAgreements.push(newRow);
        if (inserted?.id) matchedExistingAutoIds.add(inserted.id);
      }
      createdCount++;
      logs.push(
        `[Commissions] Attached ${desired.source === "crm" ? "CRM" : "lead-source"} commission on ${formatClientNameDisplay(deal.customerName)} — ${deal.jobName || "Job"} (${desired.payee_display_name}${desired.payee_type === "unlinked" ? " — unlinked" : ""}).`
      );
    }

    // Remove obsolete unlocked CRM split rows when a multi-payee CRM cell drops co-payees
    if (crmDesiredList.length > 0) {
      const staleAutoRows = existingForDeal.filter(
        (a) =>
          (a.source === "crm" || a.source === "lead_source_rule") &&
          !a.crm_locked &&
          a.id &&
          !matchedExistingAutoIds.has(a.id) &&
          !lockedCommissionIds.has(a.id)
      );
      if (!dryRun && staleAutoRows.length > 0) {
        const staleIds = staleAutoRows.map((s) => s.id);
        const { data: staleInsts } = await fetchAllPagedRows(() =>
          supabase
            .from("pulse_job_commission_instalments")
            .select("id")
            .eq("client_id", clientId)
            .in("commission_id", staleIds).order("id", { ascending: true })
        );
        const staleInstIds = (staleInsts || []).map((i) => i?.id).filter(Boolean);
        for (let i = 0; i < staleInstIds.length; i += 200) {
          const { error: delEntErr } = await supabase
            .from("pulse_contractor_entries")
            .delete()
            .eq("client_id", clientId)
            .in("commission_instalment_id", staleInstIds.slice(i, i + 200));
          if (delEntErr) throw new Error(`Failed removing stale CRM split contractor entries: ${delEntErr.message}`);
        }
        for (let i = 0; i < staleIds.length; i += 200) {
          const chunkIds = staleIds.slice(i, i + 200);
          const { error: delInstErr } = await supabase
            .from("pulse_job_commission_instalments")
            .delete()
            .eq("client_id", clientId)
            .in("commission_id", chunkIds);
          if (delInstErr) throw new Error(`Failed removing stale CRM split commission instalments: ${delInstErr.message}`);
          const { error: delAgrErr } = await supabase
            .from("pulse_job_commissions")
            .delete()
            .eq("client_id", clientId)
            .in("id", chunkIds);
          if (delAgrErr) throw new Error(`Failed removing stale CRM split commission: ${delAgrErr.message}`);
        }
      }
      for (const stale of staleAutoRows) {
        const idxInDeal = existingForDeal.indexOf(stale);
        if (idxInDeal >= 0) existingForDeal.splice(idxInDeal, 1);
        const idxInAll = existingAgreements.indexOf(stale);
        if (idxInAll >= 0) existingAgreements.splice(idxInAll, 1);
        updatedCount++;
        logs.push(
          `[Commissions] Removed stale CRM split commission on ${formatClientNameDisplay(deal.customerName)} — ${deal.jobName || "Job"} (${stale.payee_display_name || "Unlinked"}).`
        );
      }
    }
  }

  let dirtyDomains = [];
  if (!dryRun && (createdCount > 0 || updatedCount > 0 || linkedCount > 0)) {
    const syncRes = await syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName });
    dirtyDomains = syncRes.dirtyDomains || ["salaries", "outgoings"];
  }

  const unlinkedCount = existingAgreements.filter((a) => a.payee_type === "unlinked").length;
  return {
    createdCount,
    updatedCount,
    linkedCount,
    unlinkedCount,
    logs,
    dirtyDomains,
  };
}
