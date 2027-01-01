// Split module from services/commissionsService.js — verbatim extraction (no logic changes).

import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured } from "./supabaseClient.js";
import { checkCommissionsSchemaStatus, isMissingCommissionsSchemaError } from "./commissionsSchemaStatus.js";
import { computeFyCalendar, loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { loadClientYmLookups_ } from "./relationalWorkspaceInputsService.js";
import { sanitizeSpreadsheetTerms } from "../utils/helpers.js";
import { computePipelinePushedDates } from "../utils/pipelineDateShiftHelpers.js";
import { buildMonthMetaFromYm, ukTaxYearCodeForYm } from "../utils/payrollCalcCore.js";
import { evaluateScenarioCommissionsDeltas } from "./scenarioCommissionsHelper.js";
import { addMonthsToYm, computeAgreementJobDurationPnlSpread, getTodayLondonYmd, isCopiedToConfirmedFlag, isPrototypeSafeKey, normalizeClientCommissionsConfig, round2, toIsoYmdFromAny, toNum } from "./commissionsScheduleEngine.js";
import { ISO_YM_RE, SALARIES_SUBCOL_KEYS, SYSTEM_COMM_PHASING_DELIVERY_NAME, SYSTEM_COMM_PHASING_NONDELIVERY_NAME, UUID_RE, buildClosedActualMonthsSet, isAnySystemCommissionExpenseRow_, isEmployeeForecastOverrideMap, isSystemCommissionEmployeeRow, resolveEmployeeMonthlyBaseSalaryForecast, resolveFirstOpenForecastYm } from "./commissionsSharedHelpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/commissionsPortalModelsService.js must never run in browser code.");
}

// SCENARIO PLANNING COMMISSION MODEL BUILDER (`key-data.js`)
// ============================================================================

function splitAmountByDeliveryPct_(amt, delFrac) {
  const clean = round2(amt);
  if (Math.abs(clean) < 0.005) return { del: 0, nonDel: 0 };
  const f = Math.max(0, Math.min(1, toNum(delFrac, 1)));
  if (f >= 0.9999) return { del: clean, nonDel: 0 };
  if (f <= 0.0001) return { del: 0, nonDel: clean };
  const del = round2(clean * f);
  return { del, nonDel: round2(clean - del) };
}

function addToYmBucket_(obj, ym, delta) {
  if (!ISO_YM_RE.test(String(ym || "")) || !isPrototypeSafeKey(ym)) return;
  const d = round2(delta);
  if (Math.abs(d) < 0.005) return;
  const next = round2((Number(obj[ym]) || 0) + d);
  if (Math.abs(next) < 0.005) delete obj[ym];
  else obj[ym] = next;
}

function addToNestedYmBucket_(obj, ym, nameKey, delta) {
  if (!ISO_YM_RE.test(String(ym || "")) || !isPrototypeSafeKey(ym)) return;
  const cleanName = String(nameKey || "").trim();
  if (!cleanName || !isPrototypeSafeKey(cleanName)) return;
  const d = round2(delta);
  if (Math.abs(d) < 0.005) return;
  if (!obj[ym]) obj[ym] = {};
  const next = round2((Number(obj[ym][cleanName]) || 0) + d);
  if (Math.abs(next) < 0.005) {
    delete obj[ym][cleanName];
    if (Object.keys(obj[ym]).length === 0) delete obj[ym];
  } else {
    obj[ym][cleanName] = next;
  }
}

/**
 * Builds the Scenario Planning commission model for `/api/portal/key-data` so
 * toggling pipeline deals ("Assume confirmed" / "Include") dynamically updates
 * P&L, marginal UK NIC/Pension, Cash Runway, VAT, popovers, and expansions.
 */
export async function buildPortalScenarioCommissionsModel({
  supabase = null,
  clientId = undefined,
  clientName = "",
  portalPipelineJobs = [],
  tenantKeyInfo = null,
  relBundle = null,
  relInputsBundle = null,
  series = null,
  vatRate = 0.2,
  todayYmd = "",
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) return null;
  if (!Array.isArray(portalPipelineJobs) || portalPipelineJobs.length === 0) return null;

  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return null;

  const schema = await checkCommissionsSchemaStatus(sb);
  if (!schema.schemaReady) return null;

  const commCfg = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  if (commCfg.enabled === false) return null;

  const activePortalPipeJobs = portalPipelineJobs.filter((j) => {
    if (!j || typeof j !== "object") return false;
    if (isCopiedToConfirmedFlag(j.copiedToConfirmed || j.copiedToConf)) return false;
    // B01-09: Retain 0% pipeline jobs so "Assume confirmed" in Scenario Planning applies their unweighted commission
    return true;
  });
  if (activePortalPipeJobs.length === 0) return null;

  const portalJobByUuid = new Map();
  const portalJobBySeriesId = new Map();
  for (const pj of activePortalPipeJobs) {
    if (pj.jobUuid) portalJobByUuid.set(String(pj.jobUuid), pj);
    if (pj.retainerSeriesId) portalJobBySeriesId.set(String(pj.retainerSeriesId), pj);
  }

  const { data: agrRows, error: agrErr } = await fetchAllPagedRows((from, to) =>
    sb
      .from("pulse_job_commissions")
      .select(
        "id, client_id, job_id, retainer_series_id, tab_type, payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, rate_pct, fixed_amount, payment_trigger, spread_months, spread_anchor, retainer_duration_mode, retainer_duration_months, timing_override_mode, timing_cutoff_day, timing_lag_days, sort_order"
      )
      .eq("client_id", clientId)
      .order("sort_order", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (agrErr) {
    if (isMissingCommissionsSchemaError(agrErr)) return null;
    throw new Error(`Failed loading commissions for scenario model: ${agrErr.message}`);
  }
  const allAgreements = agrRows || [];
  if (allAgreements.length === 0) return null;

  const preloadedDbJobs = relBundle
    ? [...(relBundle.jobsByTab?.Confirmed || []), ...(relBundle.jobsByTab?.Pipeline || [])]
    : null;
  const dbJobs =
    preloadedDbJobs ||
    (
      await fetchAllPagedRows(() =>
        sb
          .from("pulse_jobs")
          .select(
            "id, tab_type, job_type, customer_name, job_name, retainer_series_id, start_date, end_date, likelihood_pct, copied_to_confirmed, uneven_split"
          )
          .eq("client_id", clientId).order("id", { ascending: true })
      )
    ).data ||
    [];

  const dbJobsById = new Map(dbJobs.filter((j) => j?.id).map((j) => [String(j.id), j]));
  const matchAgreementToPortalJob = (agr) => {
    if (!agr) return null;
    if (agr.job_id && portalJobByUuid.has(String(agr.job_id))) {
      return portalJobByUuid.get(String(agr.job_id));
    }
    if (agr.retainer_series_id && portalJobBySeriesId.has(String(agr.retainer_series_id))) {
      return portalJobBySeriesId.get(String(agr.retainer_series_id));
    }
    if (agr.job_id) {
      const dbJ = dbJobsById.get(String(agr.job_id));
      if (dbJ?.retainer_series_id && portalJobBySeriesId.has(String(dbJ.retainer_series_id))) {
        return portalJobBySeriesId.get(String(dbJ.retainer_series_id));
      }
    }
    return null;
  };

  const agreementsByPortalJobId = new Map();
  let matchedCount = 0;
  for (const agr of allAgreements) {
    const pj = matchAgreementToPortalJob(agr);
    if (!pj) continue;
    const pjKey = String(pj.id);
    if (!agreementsByPortalJobId.has(pjKey)) agreementsByPortalJobId.set(pjKey, []);
    agreementsByPortalJobId.get(pjKey).push(agr);
    matchedCount++;
  }
  if (matchedCount === 0) return null;

  const hasFullEmployees_ = (arr) =>
    Array.isArray(arr) &&
    arr.length > 0 &&
    Object.prototype.hasOwnProperty.call(arr[0], "fte_salary") &&
    Object.prototype.hasOwnProperty.call(arr[0], "delivery_pct") &&
    Object.prototype.hasOwnProperty.call(arr[0], "raw_scalars");
  const hasFullOutgoingItems_ = (arr) =>
    Array.isArray(arr) &&
    arr.length > 0 &&
    Object.prototype.hasOwnProperty.call(arr[0], "vat_applicable") &&
    Object.prototype.hasOwnProperty.call(arr[0], "payment_timing") &&
    Object.prototype.hasOwnProperty.call(arr[0], "invoice_timing") &&
    Object.prototype.hasOwnProperty.call(arr[0], "delivery_pct");

  const preloadedEmployees = hasFullEmployees_(relInputsBundle?.employees)
    ? relInputsBundle.employees
    : hasFullEmployees_(series?.inputs?.employees)
      ? series.inputs.employees
      : null;
  const preloadedOutgoingItems = hasFullOutgoingItems_(relInputsBundle?.outgoingItems)
    ? relInputsBundle.outgoingItems
    : hasFullOutgoingItems_(series?.inputs?.outgoingItems)
      ? series.inputs.outgoingItems
      : null;

  const [
    instRes,
    loadedTki,
    ymLookups,
    empData,
    outData,
    vatActData,
    outTxnData,
    seriesData,
    periodsData,
  ] = await Promise.all([
    fetchAllPagedRows(() =>
      sb
        .from("pulse_job_commission_instalments")
        .select(
          "id, commission_id, job_id, retainer_period_id, job_invoice_id, accounting_direct_cost_id, instalment_index, status, trigger_date, scheduled_ym, payment_date, unweighted_amount, likelihood_pct, effective_amount, paid_month_ym, description"
        )
        .eq("client_id", clientId)
        .order("instalment_index", { ascending: true })
        .order("id", { ascending: true })
    ),
    tenantKeyInfo || series?.tenantKeyInfo || relBundle?.tenantKeyInfo
      ? Promise.resolve(tenantKeyInfo || series?.tenantKeyInfo || relBundle?.tenantKeyInfo)
      : loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null),
    loadClientYmLookups_({ clientId, clientName }, sb).catch(() => null),
    preloadedEmployees
      ? Promise.resolve(preloadedEmployees)
      : sb
          .from("pulse_employees")
          .select(
            "id, employee_name, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_ym_overrides, monthly_overrides, raw_scalars"
          )
          .eq("client_id", clientId)
          .then((r) => r.data || []),
    preloadedOutgoingItems
      ? Promise.resolve(preloadedOutgoingItems)
      : fetchAllPagedRows((from, to) =>
          sb
            .from("pulse_outgoing_items")
            .select(
              "id, sheet_row_num, section, row_type, name, vat_applicable, invoice_timing, payment_timing, delivery_pct, raw_scalars"
            )
            .eq("client_id", clientId)
            .order("id", { ascending: true })
            .range(from, to)
        ).then((r) => r.data || []),
    series?.inputs?.vatPeriodActuals || relInputsBundle?.vatPeriodActuals
      ? Promise.resolve(series?.inputs?.vatPeriodActuals || relInputsBundle?.vatPeriodActuals)
      : sb
          .from("pulse_vat_period_actuals")
          .select("period_ym, is_reconciled")
          .eq("client_id", clientId)
          .then((r) => r.data || [], () => []),
    series?.inputs?.outgoingPeriodTransactions || relInputsBundle?.outgoingPeriodTransactions
      ? Promise.resolve(series?.inputs?.outgoingPeriodTransactions || relInputsBundle?.outgoingPeriodTransactions)
      : fetchAllPagedRows(() =>
          sb.from("pulse_outgoing_period_transactions").select("period_ym").eq("client_id", clientId).order("id", { ascending: true })
        ).then((r) => r.data || [], () => []),
    relBundle?.relLookup?.seriesById instanceof Map
      ? Promise.resolve([...relBundle.relLookup.seriesById.values()])
      : sb
          .from("pulse_retainer_series")
          .select("id, tab_type, series_type, customer_name, series_name, metadata")
          .eq("client_id", clientId)
          .then((r) => r.data || []),
    relBundle?.retainerPeriodsByJobId instanceof Map
      ? Promise.resolve(
          [...relBundle.retainerPeriodsByJobId.values()].flat().filter((p, idx, arr) =>
            p?.id ? arr.findIndex((x) => x?.id === p.id) === idx : true
          )
        )
      : fetchAllPagedRows(() =>
          sb
            .from("pulse_retainer_periods")
            .select("id, retainer_series_id, job_id, period_index, period_ym, start_date")
            .eq("client_id", clientId).order("id", { ascending: true })
        ).then((r) => r.data || []),
  ]);

  if (instRes.error) {
    if (isMissingCommissionsSchemaError(instRes.error)) return null;
    throw new Error(`Failed loading commission instalments for scenarios: ${instRes.error.message}`);
  }

  const instalments = instRes.data || [];
  const tki = loadedTki || {};
  const employees = empData || [];
  const outgoingItems = outData || [];
  const clientConfig = normalizeClientCommissionsConfig(tki?.key_info_extra?.commissions);
  const isJobDurationMode = String(clientConfig?.pnlRecognitionMode || "job_duration") === "job_duration";
  const resolvedTodayYmd = todayYmd || getTodayLondonYmd();
  const closedActualYms = buildClosedActualMonthsSet(vatActData || [], outTxnData || []);
  const firstOpenForecastYm = resolveFirstOpenForecastYm(closedActualYms);

  const effVatRate = Number.isFinite(Number(vatRate)) && Number(vatRate) >= 0 ? Number(vatRate) : 0.2;
  const isAccrualVat =
    String(tki?.vat_payment_scheme || tki?.vat_scheme || "Accrual").trim().toLowerCase() !== "cash";
  const isNotesMode = String(
    tki?.cashflow_contractors_method ?? tki?.contractors_method ?? "Notes metadata"
  )
    .trim()
    .toLowerCase()
    .includes("notes");
  const payeCycle = String(tki?.paye_cycle || "Monthly").trim();

  const outById = new Map(outgoingItems.filter((o) => o?.id).map((o) => [String(o.id), o]));
  const empById = new Map(
    employees.filter((e) => e?.id && !isSystemCommissionEmployeeRow(e)).map((e) => [String(e.id), e])
  );
  const seriesById = new Map((seriesData || []).filter((s) => s?.id).map((s) => [String(s.id), s]));

  const periodsBySeriesId = new Map();
  for (const p of periodsData || []) {
    if (!p?.retainer_series_id) continue;
    const sid = String(p.retainer_series_id);
    if (!periodsBySeriesId.has(sid)) periodsBySeriesId.set(sid, []);
    periodsBySeriesId.get(sid).push(p);
  }

  const jobsBySeriesId = new Map();
  for (const j of dbJobs) {
    if (!j?.retainer_series_id) continue;
    const sid = String(j.retainer_series_id);
    if (!jobsBySeriesId.has(sid)) jobsBySeriesId.set(sid, []);
    jobsBySeriesId.get(sid).push(j);
  }

  const instByCommId = new Map();
  for (const inst of instalments) {
    if (!inst || inst.status === "cancelled") continue;
    if (!instByCommId.has(inst.commission_id)) instByCommId.set(inst.commission_id, []);
    instByCommId.get(inst.commission_id).push(inst);
  }

  const salLookup = ymLookups?.Salaries || { colToKey: new Map(), keyToCol: new Map(), baseYmToCol: new Map() };
  const hasEmployeeActualPayrollForYm_ = (emp, ym) => {
    const monthlyYmOverrides =
      emp?.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object" ? emp.monthly_ym_overrides : {};
    const colOverrides =
      emp?.monthly_overrides && typeof emp.monthly_overrides === "object" ? emp.monthly_overrides : {};
    const forecastMap = isEmployeeForecastOverrideMap(emp?.raw_scalars);
    const hasAnyYmOverride = SALARIES_SUBCOL_KEYS.some((sub) => {
      const v = monthlyYmOverrides[`${ym}:${sub}`];
      return v !== undefined && v !== null && String(v).trim() !== "";
    });
    const startColIdx = salLookup?.baseYmToCol?.get(ym);
    const hasAnyColOverride =
      Number.isInteger(startColIdx) &&
      SALARIES_SUBCOL_KEYS.some((_, k) => {
        const v = colOverrides[String(startColIdx + k)];
        return v !== undefined && v !== null && String(v).trim() !== "";
      });
    return (hasAnyYmOverride || hasAnyColOverride) && !Boolean(forecastMap[ym]);
  };

  const fyCount = Math.max(3, Number(tki?.fy_count) || 3, Number(series?.fyCount) || 3);
  const fyCalendar = tki?.fy_start_date ? computeFyCalendar(tki.fy_start_date, { fyCount }) : null;

  const byJob = {};
  const aliases = {};
  const employeePipelineMap = new Map(); // empId -> { emp, agreements: [{ portalJob, agr, insts }] }

  for (const pj of activePortalPipeJobs) {
    const pjKey = String(pj.id);
    const jobAgrs = agreementsByPortalJobId.get(pjKey) || [];
    if (jobAgrs.length === 0) continue;

    let totalUnweightedCommission = 0;
    let totalEffectiveCommission = 0;

    const createEmptyExtMode = () => ({
      pnlDelExp: {},
      pnlNonDelExp: {},
      pnlDelStaff: {},
      pnlNonDelStaff: {},
      expByCategoryDel: {},
      expByCategoryNonDel: {},
      contractorByNameDel: {},
      contractorByNameNonDel: {},
      cashExpNet: {},
      cashExpVat: {},
      inputVat: {},
    });
    const extModel = {
      weighted: createEmptyExtMode(),
      confirmed: createEmptyExtMode(),
    };
    let hasExternal = false;
    let hasEmployee = false;

    for (const agr of jobAgrs) {
      const agrInsts = instByCommId.get(agr.id) || [];
      for (const inst of agrInsts) {
        totalUnweightedCommission = round2(totalUnweightedCommission + toNum(inst.unweighted_amount, 0));
        totalEffectiveCommission = round2(totalEffectiveCommission + toNum(inst.effective_amount, 0));
      }

      if (agr.payee_type === "employee" && agr.employee_id && empById.has(String(agr.employee_id))) {
        const empId = String(agr.employee_id);
        if (!employeePipelineMap.has(empId)) {
          employeePipelineMap.set(empId, { emp: empById.get(empId), items: [] });
        }
        employeePipelineMap.get(empId).items.push({ portalJob: pj, agr, insts: agrInsts });
        hasEmployee = true;
        continue;
      }

      if (agr.payee_type === "contractor" && agr.outgoing_item_id && outById.has(String(agr.outgoing_item_id))) {
        const item = outById.get(String(agr.outgoing_item_id));
        if (isAnySystemCommissionExpenseRow_(item)) continue;
        hasExternal = true;

        const isExpenseRow =
          item.section === "expense" ||
          (Number(item.sheet_row_num) >= 126 && Number(item.sheet_row_num) <= 223);
        const delFrac = Math.max(0, Math.min(1, toNum(item.delivery_pct, 1)));
        const catName = sanitizeSpreadsheetTerms(String(item.name || "Referral fees").trim() || "Referral fees");
        const isVatApplicable = String(item.vat_applicable || "No").trim().toLowerCase() === "yes";
        const isPayNextMonth = String(item.payment_timing || "").trim().toLowerCase() === "next";
        const isInvNextMonth = String(item.invoice_timing || "").trim().toLowerCase() === "next";

        const dbJob = agr.job_id ? dbJobsById.get(String(agr.job_id)) || null : null;
        const seriesObj = agr.retainer_series_id
          ? seriesById.get(String(agr.retainer_series_id)) || null
          : dbJob?.retainer_series_id
            ? seriesById.get(String(dbJob.retainer_series_id)) || null
            : null;
        const seriesPeriods = seriesObj ? periodsBySeriesId.get(String(seriesObj.id)) || [] : [];
        const seriesJobs = seriesObj ? jobsBySeriesId.get(String(seriesObj.id)) || [] : [];

        for (const modeKey of ["weighted", "confirmed"]) {
          const target = extModel[modeKey];
          const baselineByYm = {};
          const modeInsts = [];

          for (const inst of agrInsts) {
            if (!isExpenseRow && inst.accounting_direct_cost_id) continue;
            const amt = round2(
              toNum(modeKey === "confirmed" ? inst.unweighted_amount : inst.effective_amount, 0)
            );
            if (amt <= 0) continue;

            const scheduledYm = String(inst.scheduled_ym || "").trim();
            if (!ISO_YM_RE.test(scheduledYm)) continue;

            let projectedYm = scheduledYm;
            if (isExpenseRow && closedActualYms.has(scheduledYm)) {
              if (inst.status === "invoiced" || inst.status === "paid") continue;
              if (!firstOpenForecastYm) continue;
              projectedYm = firstOpenForecastYm;
            }

            modeInsts.push({ ...inst, effective_amount: amt });
            addToYmBucket_(baselineByYm, projectedYm, amt);

            const { del, nonDel } = splitAmountByDeliveryPct_(amt, delFrac);
            if (isExpenseRow) {
              addToYmBucket_(target.pnlDelExp, projectedYm, del);
              addToYmBucket_(target.pnlNonDelExp, projectedYm, nonDel);
              addToNestedYmBucket_(target.expByCategoryDel, projectedYm, catName, del);
              addToNestedYmBucket_(target.expByCategoryNonDel, projectedYm, catName, nonDel);
            } else {
              addToYmBucket_(target.pnlDelStaff, projectedYm, del);
              addToYmBucket_(target.pnlNonDelStaff, projectedYm, nonDel);
              addToNestedYmBucket_(target.contractorByNameDel, projectedYm, catName, del);
              addToNestedYmBucket_(target.contractorByNameNonDel, projectedYm, catName, nonDel);
            }

            let cashPayYm = isPayNextMonth ? addMonthsToYm(projectedYm, 1) : projectedYm;
            if (!isExpenseRow && isNotesMode) {
              const directPayYm = toIsoYmdFromAny(inst.payment_date, "").slice(0, 7);
              if (ISO_YM_RE.test(directPayYm)) cashPayYm = directPayYm;
            }
            addToYmBucket_(target.cashExpNet, cashPayYm, amt);
            if (isVatApplicable) {
              const vatAmt = round2(amt * effVatRate);
              addToYmBucket_(target.cashExpVat, cashPayYm, vatAmt);
              const invYm = isInvNextMonth ? addMonthsToYm(projectedYm, 1) : projectedYm;
              const vatYm = isAccrualVat ? invYm : cashPayYm;
              addToYmBucket_(target.inputVat, vatYm, vatAmt);
            }
          }

          if (isJobDurationMode && modeInsts.length > 0) {
            const spreadRes = computeAgreementJobDurationPnlSpread({
              agreement: agr,
              instalments: modeInsts,
              job: dbJob,
              retainerSeries: seriesObj,
              retainerPeriods: seriesPeriods,
              seriesJobs,
              tenantKeyInfo: tki,
              todayYmd: resolvedTodayYmd,
            });
            const allYms = new Set([...spreadRes.byYm.keys(), ...Object.keys(baselineByYm)]);
            for (const ym of allYms) {
              const spAmt = round2(spreadRes.byYm.get(ym) || 0);
              const baseAmt = round2(baselineByYm[ym] || 0);
              const diff = round2(spAmt - baseAmt);
              if (Math.abs(diff) < 0.005) continue;
              const { del, nonDel } = splitAmountByDeliveryPct_(diff, delFrac);
              addToYmBucket_(target.pnlDelExp, ym, del);
              addToYmBucket_(target.pnlNonDelExp, ym, nonDel);
              addToNestedYmBucket_(target.expByCategoryDel, ym, SYSTEM_COMM_PHASING_DELIVERY_NAME, del);
              addToNestedYmBucket_(target.expByCategoryNonDel, ym, SYSTEM_COMM_PHASING_NONDELIVERY_NAME, nonDel);
            }
          }
        }
      }
    }

    if (jobAgrs.length > 0) {
      byJob[pjKey] = {
        portalJobId: pjKey,
        summary: {
          totalUnweightedCommission,
          totalEffectiveCommission,
          agreementCount: jobAgrs.length,
        },
        ...(hasExternal ? { external: extModel } : {}),
        hasEmployee,
      };
      if (pj.jobUuid) aliases[String(pj.jobUuid)] = pjKey;
      if (pj.retainerSeriesId) aliases[String(pj.retainerSeriesId)] = pjKey;
    }
  }

  // Build opaque employeePools for multi-job NIC/pension calculation
  const employeePools = {};
  if (employeePipelineMap.size > 0) {
    // Pre-aggregate confirmed unsettled employee commissions by employeeId -> ym
    const confirmedEmpPnlByEmpYm = new Map();
    const confirmedEmpCashByEmpYm = new Map();
    const empPipelineIds = new Set(employeePipelineMap.keys());

    for (const agr of allAgreements) {
      if (agr.payee_type !== "employee" || !agr.employee_id) continue;
      const empId = String(agr.employee_id);
      if (!empPipelineIds.has(empId)) continue;
      if (matchAgreementToPortalJob(agr)) continue;

      const emp = empById.get(empId);
      if (!emp) continue;
      const agrInsts = (instByCommId.get(agr.id) || []).filter(
        (i) => Math.abs(round2(toNum(i.effective_amount, 0))) >= 0.005
      );
      if (agrInsts.length === 0) continue;

      // Cash months (always payout_month aligned unless actual payroll exists in payoutYm)
      if (!confirmedEmpCashByEmpYm.has(empId)) confirmedEmpCashByEmpYm.set(empId, {});
      const cMap = confirmedEmpCashByEmpYm.get(empId);
      for (const inst of agrInsts) {
        const payoutYm =
          inst.status === "paid" && ISO_YM_RE.test(String(inst.paid_month_ym || "").trim())
            ? String(inst.paid_month_ym).trim()
            : String(inst.scheduled_ym || "").trim();
        if (!ISO_YM_RE.test(payoutYm) || hasEmployeeActualPayrollForYm_(emp, payoutYm)) continue;
        addToYmBucket_(cMap, payoutYm, round2(toNum(inst.effective_amount, 0)));
      }

      // P&L months
      if (!confirmedEmpPnlByEmpYm.has(empId)) confirmedEmpPnlByEmpYm.set(empId, {});
      const pMap = confirmedEmpPnlByEmpYm.get(empId);
      if (isJobDurationMode) {
        const unsettledInsts = agrInsts.filter((inst) => {
          const instPayoutYm =
            inst.status === "paid" && ISO_YM_RE.test(String(inst.paid_month_ym || "").trim())
              ? String(inst.paid_month_ym).trim()
              : String(inst.scheduled_ym || "").trim();
          return !(ISO_YM_RE.test(instPayoutYm) && hasEmployeeActualPayrollForYm_(emp, instPayoutYm));
        });
        if (unsettledInsts.length > 0) {
          const dbJob = agr.job_id ? dbJobsById.get(String(agr.job_id)) || null : null;
          const seriesObj = agr.retainer_series_id
            ? seriesById.get(String(agr.retainer_series_id)) || null
            : dbJob?.retainer_series_id
              ? seriesById.get(String(dbJob.retainer_series_id)) || null
              : null;
          const seriesPeriods = seriesObj ? periodsBySeriesId.get(String(seriesObj.id)) || [] : [];
          const seriesJobs = seriesObj ? jobsBySeriesId.get(String(seriesObj.id)) || [] : [];
          const spreadRes = computeAgreementJobDurationPnlSpread({
            agreement: agr,
            instalments: unsettledInsts,
            job: dbJob,
            retainerSeries: seriesObj,
            retainerPeriods: seriesPeriods,
            seriesJobs,
            tenantKeyInfo: tki,
            todayYmd: resolvedTodayYmd,
          });
          for (const [ym, amt] of spreadRes.byYm.entries()) {
            addToYmBucket_(pMap, ym, amt);
          }
        }
      } else {
        for (const inst of agrInsts) {
          const ym =
            inst.status === "paid" && ISO_YM_RE.test(String(inst.paid_month_ym || "").trim())
              ? String(inst.paid_month_ym).trim()
              : String(inst.scheduled_ym || "").trim();
          if (!ISO_YM_RE.test(ym) || hasEmployeeActualPayrollForYm_(emp, ym)) continue;
          addToYmBucket_(pMap, ym, round2(toNum(inst.effective_amount, 0)));
        }
      }
    }

    let poolIdx = 0;
    for (const [empId, { emp, items }] of employeePipelineMap.entries()) {
      const forecastMap = isEmployeeForecastOverrideMap(emp.raw_scalars);
      const delFrac = Math.max(0, Math.min(1, toNum(emp.delivery_pct, 0)));
      const hasStudentLoan = String(emp.student_loan_plan ?? "").trim().toLowerCase() === "yes";
      const hasPension = String(emp.pension_pct ?? "").trim().toLowerCase() !== "no";

      const resolveBaseAndTaxYear = (ym) => {
        const mInfo = fyCalendar?.monthByYm?.get(ym) || buildMonthMetaFromYm(ym);
        const baseSalary =
          forecastMap[ym]?.salary !== undefined && forecastMap[ym]?.salary !== null
            ? round2(toNum(forecastMap[ym].salary, 0))
            : mInfo
              ? resolveEmployeeMonthlyBaseSalaryForecast(emp, mInfo)
              : 0;
        const ukTaxYearCode = mInfo?.ukTaxYearCode || ukTaxYearCodeForYm(ym);
        return { baseSalary, ukTaxYearCode };
      };

      const pnlMonths = {};
      const cashMonths = {};
      const confPnlMap = confirmedEmpPnlByEmpYm.get(empId) || {};
      const confCashMap = confirmedEmpCashByEmpYm.get(empId) || {};

      for (const { portalJob, agr, insts } of items) {
        const pjKey = String(portalJob.id);

        // Cash months by payoutYm
        for (const inst of insts) {
          const payoutYm = String(inst.scheduled_ym || "").trim();
          if (!ISO_YM_RE.test(payoutYm) || hasEmployeeActualPayrollForYm_(emp, payoutYm)) continue;
          const wAmt = round2(toNum(inst.effective_amount, 0));
          const cAmt = round2(toNum(inst.unweighted_amount, 0));
          if (wAmt <= 0 && cAmt <= 0) continue;
          if (!cashMonths[payoutYm]) {
            const { baseSalary, ukTaxYearCode } = resolveBaseAndTaxYear(payoutYm);
            cashMonths[payoutYm] = {
              baseSalary,
              ukTaxYearCode,
              confirmedComm: round2(confCashMap[payoutYm] || 0),
              jobs: {},
            };
          }
          if (!cashMonths[payoutYm].jobs[pjKey]) {
            cashMonths[payoutYm].jobs[pjKey] = { weighted: 0, confirmed: 0 };
          }
          cashMonths[payoutYm].jobs[pjKey].weighted = round2(cashMonths[payoutYm].jobs[pjKey].weighted + wAmt);
          cashMonths[payoutYm].jobs[pjKey].confirmed = round2(cashMonths[payoutYm].jobs[pjKey].confirmed + cAmt);
        }

        // P&L months
        const activeInsts = insts.filter((inst) => {
          const pYm = String(inst.scheduled_ym || "").trim();
          return ISO_YM_RE.test(pYm) && !hasEmployeeActualPayrollForYm_(emp, pYm);
        });
        if (activeInsts.length === 0) continue;

        if (isJobDurationMode) {
          const dbJob = agr.job_id ? dbJobsById.get(String(agr.job_id)) || null : null;
          const seriesObj = agr.retainer_series_id
            ? seriesById.get(String(agr.retainer_series_id)) || null
            : dbJob?.retainer_series_id
              ? seriesById.get(String(dbJob.retainer_series_id)) || null
              : null;
          const seriesPeriods = seriesObj ? periodsBySeriesId.get(String(seriesObj.id)) || [] : [];
          const seriesJobs = seriesObj ? jobsBySeriesId.get(String(seriesObj.id)) || [] : [];

          const wSpread = computeAgreementJobDurationPnlSpread({
            agreement: agr,
            instalments: activeInsts,
            job: dbJob,
            retainerSeries: seriesObj,
            retainerPeriods: seriesPeriods,
            seriesJobs,
            tenantKeyInfo: tki,
            todayYmd: resolvedTodayYmd,
          });
          const cSpread = computeAgreementJobDurationPnlSpread({
            agreement: agr,
            instalments: activeInsts.map((i) => ({ ...i, effective_amount: toNum(i.unweighted_amount, 0) })),
            job: dbJob,
            retainerSeries: seriesObj,
            retainerPeriods: seriesPeriods,
            seriesJobs,
            tenantKeyInfo: tki,
            todayYmd: resolvedTodayYmd,
          });
          const yms = new Set([...wSpread.byYm.keys(), ...cSpread.byYm.keys()]);
          for (const ym of yms) {
            const wAmt = round2(wSpread.byYm.get(ym) || 0);
            const cAmt = round2(cSpread.byYm.get(ym) || 0);
            if (wAmt <= 0 && cAmt <= 0) continue;
            if (!pnlMonths[ym]) {
              const { baseSalary, ukTaxYearCode } = resolveBaseAndTaxYear(ym);
              pnlMonths[ym] = {
                baseSalary,
                ukTaxYearCode,
                confirmedComm: round2(confPnlMap[ym] || 0),
                jobs: {},
              };
            }
            if (!pnlMonths[ym].jobs[pjKey]) {
              pnlMonths[ym].jobs[pjKey] = { weighted: 0, confirmed: 0 };
            }
            pnlMonths[ym].jobs[pjKey].weighted = round2(pnlMonths[ym].jobs[pjKey].weighted + wAmt);
            pnlMonths[ym].jobs[pjKey].confirmed = round2(pnlMonths[ym].jobs[pjKey].confirmed + cAmt);
          }
        } else {
          for (const inst of activeInsts) {
            const ym = String(inst.scheduled_ym || "").trim();
            const wAmt = round2(toNum(inst.effective_amount, 0));
            const cAmt = round2(toNum(inst.unweighted_amount, 0));
            if (wAmt <= 0 && cAmt <= 0) continue;
            if (!pnlMonths[ym]) {
              const { baseSalary, ukTaxYearCode } = resolveBaseAndTaxYear(ym);
              pnlMonths[ym] = {
                baseSalary,
                ukTaxYearCode,
                confirmedComm: round2(confPnlMap[ym] || 0),
                jobs: {},
              };
            }
            if (!pnlMonths[ym].jobs[pjKey]) {
              pnlMonths[ym].jobs[pjKey] = { weighted: 0, confirmed: 0 };
            }
            pnlMonths[ym].jobs[pjKey].weighted = round2(pnlMonths[ym].jobs[pjKey].weighted + wAmt);
            pnlMonths[ym].jobs[pjKey].confirmed = round2(pnlMonths[ym].jobs[pjKey].confirmed + cAmt);
          }
        }
      }

      if (Object.keys(pnlMonths).length > 0 || Object.keys(cashMonths).length > 0) {
        employeePools[`e${poolIdx++}`] = {
          delFrac,
          hasStudentLoan,
          hasPension,
          pnlMonths,
          cashMonths,
        };
      }
    }
  }

  const eaEligibleCfg =
    tki?.employment_allowance_eligible === true ||
    String(tki?.employment_allowance_eligible || "").trim().toLowerCase() === "yes";
  let eaHeadroomByYm = null;
  if (Array.isArray(series?.salariesResult?.monthlyRollups)) {
    eaHeadroomByYm = {};
    for (const r of series.salariesResult.monthlyRollups) {
      if (!r?.ym) continue;
      eaHeadroomByYm[r.ym] = {
        hasRollupChain: true,
        month1: Number(r.month1) || 0,
        eaAnnualReset: round2(toNum(r.eaAnnualReset, 0)),
        eaEligible: eaEligibleCfg,
        eaAvailable: round2(toNum(r.eaAvailable, 0)),
        eaClaimed: round2(toNum(r.eaClaimed, 0)),
        eaClaimedIsActual: Boolean(r.eaClaimedIsActual),
        baseErNic: round2(toNum(r.totals?.er_nic, 0)),
        baseGrossStaffCost: round2(toNum(r.grossStaffCost, 0)),
        baseDeliveryGrossStaffCost: round2(toNum(r.deliveryGrossStaffCost, 0)),
        baseNonDeliveryGrossStaffCost: round2(toNum(r.nonDeliveryGrossStaffCost, 0)),
        baseEmpCommDelGross: round2(toNum(r.empCommDeliveryGrossStaffCost, 0)),
        baseEmpCommNonDelGross: round2(toNum(r.empCommNonDeliveryGrossStaffCost, 0)),
      };
    }
  }

  const scenarioModel = {
    pnlRecognitionMode: clientConfig.pnlRecognitionMode,
    payeCycle,
    payrollTaxTables: tki?.payroll_tax_tables || null,
    eaHeadroomByYm,
    byJob,
    aliases,
    employeePools,
  };

  // Pre-compile per-job employee deltas so `Senior (Restricted)` gets exact aggregate deltas after `employeePools` is stripped
  for (const [pjKey, entry] of Object.entries(byJob)) {
    if (!entry.hasEmployee) continue;
    const targetJob = activePortalPipeJobs.find((j) => String(j.id) === pjKey);
    if (!targetJob) continue;

    const empOnlyScenarioModel = {
      ...scenarioModel,
      byJob: { [pjKey]: { portalJobId: pjKey } },
    };
    const confEval = evaluateScenarioCommissionsDeltas({
      jobs: [targetJob],
      confirmedJobs: new Set([pjKey]),
      disabledJobs: new Set(),
      scenarioCommissions: empOnlyScenarioModel,
    });
    const disEval = evaluateScenarioCommissionsDeltas({
      jobs: [targetJob],
      confirmedJobs: new Set(),
      disabledJobs: new Set([pjKey]),
      scenarioCommissions: empOnlyScenarioModel,
    });
    entry.precompiledEmployeeDelta = {
      confirmed: {
        pnlDelExp: { ...confEval.pnlDelExpByYm },
        pnlNonDelExp: { ...confEval.pnlNonDelExpByYm },
        expByCategoryDel: { ...confEval.expByCategoryDelByYm },
        expByCategoryNonDel: { ...confEval.expByCategoryNonDelByYm },
        pnlDelStaff: { ...confEval.pnlDelStaffByYm },
        pnlNonDelStaff: { ...confEval.pnlNonDelStaffByYm },
        empEaDel: { ...confEval.empEaDelByYm },
        empEaNonDel: { ...confEval.empEaNonDelByYm },
        cashStaff: { ...confEval.cashStaffByYm },
      },
      disabled: {
        pnlDelExp: { ...disEval.pnlDelExpByYm },
        pnlNonDelExp: { ...disEval.pnlNonDelExpByYm },
        expByCategoryDel: { ...disEval.expByCategoryDelByYm },
        expByCategoryNonDel: { ...disEval.expByCategoryNonDelByYm },
        pnlDelStaff: { ...disEval.pnlDelStaffByYm },
        pnlNonDelStaff: { ...disEval.pnlNonDelStaffByYm },
        empEaDel: { ...disEval.empEaDelByYm },
        empEaNonDel: { ...disEval.empEaNonDelByYm },
        cashStaff: { ...disEval.cashStaffByYm },
      },
    };
    delete entry.hasEmployee;
  }
  for (const entry of Object.values(byJob)) {
    if (Object.prototype.hasOwnProperty.call(entry, "hasEmployee")) {
      delete entry.hasEmployee;
    }
  }

  return scenarioModel;
}

const COMM_SHORT_MONTHS_ = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatCommissionYmShort_(ym) {
  const m = String(ym || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return String(ym || "");
  const mi = Number(m[2]) - 1;
  if (mi < 0 || mi > 11) return String(ym || "");
  return `${COMM_SHORT_MONTHS_[mi]} ${m[1].slice(2)}`;
}

function formatCommissionSpanLabel_(isRetainer, startDate, endDate, noEndDate) {
  if (isRetainer) return "Retainer";
  const sIso = toIsoYmdFromAny(startDate, "");
  const eIso = toIsoYmdFromAny(endDate, "");
  const sYm = ISO_YM_RE.test(sIso.slice(0, 7)) ? sIso.slice(0, 7) : "";
  const eYm = ISO_YM_RE.test(eIso.slice(0, 7)) ? eIso.slice(0, 7) : "";
  if (noEndDate) {
    return sYm ? `${formatCommissionYmShort_(sYm)} – Ongoing` : "Ongoing";
  }
  if (!sYm && !eYm) return "";
  if (sYm && (!eYm || sYm === eYm)) return formatCommissionYmShort_(sYm);
  if (!sYm && eYm) return formatCommissionYmShort_(eYm);
  return `${formatCommissionYmShort_(sYm)} – ${formatCommissionYmShort_(eYm)}`;
}

function stripInstalmentDescSuffix_(raw) {
  return String(raw || "")
    .replace(/\s*\((?:Inv|On confirmation|Pipeline|Retainer|\d{4}-\d{2})[^)]*\)\s*$/i, "")
    .replace(/\s*\(\d{4}-\d{2}\)\s*$/i, "")
    .trim();
}

/**
 * Builds read-only per-payee, per-job commission payout, phasing, and recognised P&L
 * breakdown metadata for Portal Performance & Expenses drill-downs.
 */
export async function buildPortalCommissionExpenseBreakdown({
  supabase = null,
  clientId = undefined,
  clientName = "",
  tenantKeyInfo = null,
  relBundle = null,
  relInputsBundle = null,
  series = null,
  todayYmd = "",
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) return null;

  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return null;

  const schema = await checkCommissionsSchemaStatus(sb);
  if (!schema.schemaReady) return null;

  const commCfg = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  if (commCfg.enabled === false) return null;

  const { data: agrRows, error: agrErr } = await fetchAllPagedRows((from, to) =>
    sb
      .from("pulse_job_commissions")
      .select(
        "id, client_id, job_id, retainer_series_id, tab_type, payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, rate_pct, fixed_amount, payment_trigger, spread_months, spread_anchor, retainer_duration_mode, retainer_duration_months, timing_override_mode, timing_cutoff_day, timing_lag_days, sort_order"
      )
      .eq("client_id", clientId)
      .order("sort_order", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (agrErr) {
    if (isMissingCommissionsSchemaError(agrErr)) return null;
    throw new Error(`Failed loading commissions for expense breakdown: ${agrErr.message}`);
  }
  const allAgreements = Array.isArray(agrRows) ? agrRows : [];
  if (allAgreements.length === 0) return null;

  const hasJobFields_ = (arr) =>
    Array.isArray(arr) &&
    arr.length > 0 &&
    Object.prototype.hasOwnProperty.call(arr[0], "start_date") &&
    Object.prototype.hasOwnProperty.call(arr[0], "end_date");
  const hasFullOut_ = (arr) =>
    Array.isArray(arr) &&
    arr.length > 0 &&
    Object.prototype.hasOwnProperty.call(arr[0], "delivery_pct") &&
    Object.prototype.hasOwnProperty.call(arr[0], "section");
  const hasFullEmp_ = (arr) =>
    Array.isArray(arr) &&
    arr.length > 0 &&
    Object.prototype.hasOwnProperty.call(arr[0], "employee_name") &&
    Object.prototype.hasOwnProperty.call(arr[0], "delivery_pct");

  const preloadedDbJobs = relBundle?.jobsByTab
    ? [...(relBundle.jobsByTab.Confirmed || []), ...(relBundle.jobsByTab.Pipeline || [])]
    : null;
  const preloadedOut = hasFullOut_(relInputsBundle?.outgoingItems)
    ? relInputsBundle.outgoingItems
    : hasFullOut_(series?.inputs?.outgoingItems)
      ? series.inputs.outgoingItems
      : null;
  const preloadedEmp = hasFullEmp_(relInputsBundle?.employees)
    ? relInputsBundle.employees
    : hasFullEmp_(series?.inputs?.employees)
      ? series.inputs.employees
      : null;

  const [
    instRes,
    loadedTki,
    dbJobsData,
    seriesData,
    periodsData,
    outData,
    empData,
    vatActData,
    outTxnData,
    accCostsRes,
  ] = await Promise.all([
    fetchAllPagedRows(() =>
      sb
        .from("pulse_job_commission_instalments")
        .select(
          "id, commission_id, job_id, retainer_period_id, job_invoice_id, accounting_direct_cost_id, instalment_index, status, trigger_date, scheduled_ym, payment_date, unweighted_amount, likelihood_pct, effective_amount, paid_month_ym, external_bill_id, description"
        )
        .eq("client_id", clientId)
        .order("instalment_index", { ascending: true })
        .order("id", { ascending: true })
    ),
    tenantKeyInfo || series?.tenantKeyInfo || relBundle?.tenantKeyInfo
      ? Promise.resolve(tenantKeyInfo || series?.tenantKeyInfo || relBundle?.tenantKeyInfo)
      : loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null),
    hasJobFields_(preloadedDbJobs)
      ? Promise.resolve(preloadedDbJobs)
      : fetchAllPagedRows(() =>
          sb
            .from("pulse_jobs")
            .select(
              "id, tab_type, job_type, customer_name, job_name, project_code, retainer_series_id, start_date, end_date, no_end_date, likelihood_pct, copied_to_confirmed, uneven_split"
            )
            .eq("client_id", clientId).order("id", { ascending: true })
        ).then((r) => r.data || []),
    relBundle?.relLookup?.seriesById instanceof Map
      ? Promise.resolve([...relBundle.relLookup.seriesById.values()])
      : sb
          .from("pulse_retainer_series")
          .select("id, tab_type, series_type, customer_name, series_name, project_code, start_date, end_date, no_end_date, metadata")
          .eq("client_id", clientId)
          .then((r) => r.data || []),
    relBundle?.retainerPeriodsByJobId instanceof Map
      ? Promise.resolve(
          [...relBundle.retainerPeriodsByJobId.values()].flat().filter((p, idx, arr) =>
            p?.id ? arr.findIndex((x) => x?.id === p.id) === idx : true
          )
        )
      : fetchAllPagedRows(() =>
          sb
            .from("pulse_retainer_periods")
            .select("id, retainer_series_id, job_id, period_index, period_ym, start_date")
            .eq("client_id", clientId).order("id", { ascending: true })
        ).then((r) => r.data || []),
    preloadedOut
      ? Promise.resolve(preloadedOut)
      : fetchAllPagedRows((from, to) =>
          sb
            .from("pulse_outgoing_items")
            .select(
              "id, sheet_row_num, section, row_type, name, vat_applicable, invoice_timing, payment_timing, delivery_pct, raw_scalars"
            )
            .eq("client_id", clientId)
            .order("id", { ascending: true })
            .range(from, to)
        ).then((r) => r.data || []),
    preloadedEmp
      ? Promise.resolve(preloadedEmp)
      : sb
          .from("pulse_employees")
          .select("id, employee_name, delivery_pct")
          .eq("client_id", clientId)
          .then((r) => r.data || []),
    series?.inputs?.vatPeriodActuals || relInputsBundle?.vatPeriodActuals
      ? Promise.resolve(series?.inputs?.vatPeriodActuals || relInputsBundle?.vatPeriodActuals)
      : sb
          .from("pulse_vat_period_actuals")
          .select("period_ym, is_reconciled")
          .eq("client_id", clientId)
          .then((r) => r.data || [], () => []),
    series?.inputs?.outgoingPeriodTransactions || relInputsBundle?.outgoingPeriodTransactions
      ? Promise.resolve(series?.inputs?.outgoingPeriodTransactions || relInputsBundle?.outgoingPeriodTransactions)
      : fetchAllPagedRows(() =>
          sb.from("pulse_outgoing_period_transactions").select("period_ym").eq("client_id", clientId).order("id", { ascending: true })
        ).then((r) => r.data || [], () => []),
    (async () => {
      try {
        return await fetchAllPagedRows(() =>
          sb.from("accounting_direct_costs").select("id, txn_date").eq("client_id", clientId).order("id", { ascending: true })
        );
      } catch {
        return { data: [] };
      }
    })(),
  ]);

  if (instRes.error) {
    if (isMissingCommissionsSchemaError(instRes.error)) return null;
    throw new Error(`Failed loading commission instalments for expense breakdown: ${instRes.error.message}`);
  }

  const instalments = Array.isArray(instRes.data) ? instRes.data : [];
  const tki = loadedTki || {};
  const clientConfig = normalizeClientCommissionsConfig(tki?.key_info_extra?.commissions);
  const isJobDurationMode = String(clientConfig?.pnlRecognitionMode || "job_duration") === "job_duration";
  const resolvedTodayYmd = todayYmd || getTodayLondonYmd();

  const closedActualYms = buildClosedActualMonthsSet(vatActData || [], outTxnData || []);
  const firstOpenForecastYm = resolveFirstOpenForecastYm(closedActualYms);

  const jobsById = new Map((dbJobsData || []).filter((j) => j?.id).map((j) => [String(j.id), j]));
  const seriesById = new Map((seriesData || []).filter((s) => s?.id).map((s) => [String(s.id), s]));
  const outById = new Map((outData || []).filter((o) => o?.id).map((o) => [String(o.id), o]));
  const empById = new Map((empData || []).filter((e) => e?.id).map((e) => [String(e.id), e]));
  const accCostsById = new Map((accCostsRes?.data || []).filter((c) => c?.id).map((c) => [String(c.id), c]));

  const periodsBySeriesId = new Map();
  for (const p of periodsData || []) {
    if (!p?.retainer_series_id) continue;
    const sid = String(p.retainer_series_id);
    if (!periodsBySeriesId.has(sid)) periodsBySeriesId.set(sid, []);
    periodsBySeriesId.get(sid).push(p);
  }
  const jobsBySeriesId = new Map();
  for (const j of dbJobsData || []) {
    if (!j?.retainer_series_id) continue;
    const sid = String(j.retainer_series_id);
    if (!jobsBySeriesId.has(sid)) jobsBySeriesId.set(sid, []);
    jobsBySeriesId.get(sid).push(j);
  }

  const instByCommId = new Map();
  for (const inst of instalments) {
    if (!inst || inst.status === "cancelled") continue;
    const cid = String(inst.commission_id || "");
    if (!cid) continue;
    if (!instByCommId.has(cid)) instByCommId.set(cid, []);
    instByCommId.get(cid).push(inst);
  }

  const addToObjMap = (obj, ym, amt) => {
    if (!ISO_YM_RE.test(String(ym || "")) || Math.abs(amt) < 0.005) return;
    obj[ym] = round2((Number(obj[ym]) || 0) + amt);
  };

  const resolveAgreementMeta_ = (agr, agrInsts) => {
    const job = agr.job_id ? jobsById.get(String(agr.job_id)) || null : null;
    const retainerSeries = agr.retainer_series_id
      ? seriesById.get(String(agr.retainer_series_id)) || null
      : job?.retainer_series_id
        ? seriesById.get(String(job.retainer_series_id)) || null
        : null;
    const customerName = String(job?.customer_name || retainerSeries?.customer_name || "").trim();
    const jobName = String(retainerSeries?.series_name || job?.job_name || "").trim();
    const fallbackDesc = stripInstalmentDescSuffix_(agrInsts?.[0]?.description || "");
    const jobLabel =
      [customerName, jobName].filter(Boolean).join(" · ") ||
      fallbackDesc ||
      "Commission";
    const isRetainer = Boolean(
      agr.retainer_series_id ||
        retainerSeries ||
        /retainer/i.test(String(job?.job_type || ""))
    );
    const rawSpanStart = job?.start_date || retainerSeries?.start_date || "";
    const rawSpanEnd = job?.end_date || retainerSeries?.end_date || "";
    const rawSpanNoEnd = Boolean(job?.no_end_date || retainerSeries?.no_end_date);
    const spanIsPipeline = String(job?.tab_type || retainerSeries?.tab_type || agr.tab_type || "confirmed")
      .toLowerCase()
      .includes("pipe");
    const spanJob = job || (retainerSeries?.id ? (jobsBySeriesId.get(String(retainerSeries.id)) || [])[0] : null) || null;
    const spanEff = spanIsPipeline
      ? computePipelinePushedDates({
          jobType: isRetainer ? "Retainer" : "Project",
          startDate: rawSpanStart,
          endDate: rawSpanEnd,
          noEndDate: rawSpanNoEnd,
          likelihoodPct: spanJob?.likelihood_pct ?? 0.5,
          copiedToConfirmed: Boolean(spanJob && isCopiedToConfirmedFlag(spanJob.copied_to_confirmed)),
          dateRules: tki?.date_adjustment_rules || {},
          isPipeline: true,
          todayYmd: resolvedTodayYmd,
        })
      : { displayStartDate: rawSpanStart, displayEndDate: rawSpanEnd };
    const spanLabel = formatCommissionSpanLabel_(
      isRetainer,
      spanEff.displayStartDate,
      spanEff.displayEndDate,
      rawSpanNoEnd
    );
    const resolvedSeriesId = retainerSeries?.id || job?.retainer_series_id || null;
    const jobTarget =
      job?.id || resolvedSeriesId || customerName || jobName
        ? {
            jobId: job?.id ? String(job.id) : null,
            retainerSeriesId: resolvedSeriesId ? String(resolvedSeriesId) : null,
            projectCode: String(job?.project_code || retainerSeries?.project_code || ""),
            customerName,
            jobName,
            rawJobName: String(job?.job_name || jobName),
            stage: String(job?.tab_type || retainerSeries?.tab_type || agr.tab_type || "confirmed")
              .toLowerCase()
              .includes("pipe")
              ? "pipeline"
              : "confirmed",
            isVariableRetainer: retainerSeries?.series_type === "variable",
            isZeroPercent: false,
          }
        : null;
    return { job, retainerSeries, customerName, jobName, jobLabel, isRetainer, spanLabel, jobTarget };
  };

  const targetItemMeta = {};
  const openPayoutsByTargetYm = {};
  const ledgerMap = new Map();
  const empEntryMap = new Map();

  for (const agr of allAgreements) {
    if (!agr) continue;
    const agrInsts = (instByCommId.get(String(agr.id)) || []).filter(
      (i) => Math.abs(round2(toNum(i.effective_amount, 0))) >= 0.005
    );
    if (agrInsts.length === 0) continue;

    const meta = resolveAgreementMeta_(agr, agrInsts);
    const retainerPeriods = meta.retainerSeries ? periodsBySeriesId.get(String(meta.retainerSeries.id)) || [] : [];
    const seriesJobs = meta.retainerSeries ? jobsBySeriesId.get(String(meta.retainerSeries.id)) || [] : [];

    if (agr.payee_type === "contractor" && agr.outgoing_item_id) {
      const targetItemId = String(agr.outgoing_item_id);
      const item = outById.get(targetItemId) || null;
      if (!item || isAnySystemCommissionExpenseRow_(item)) continue;

      const delFrac = Math.max(0, Math.min(1, toNum(item.delivery_pct, 1)));
      const isExpenseRow =
        item.section === "expense" ||
        (Number(item.sheet_row_num) >= 126 && Number(item.sheet_row_num) <= 223);
      const payee = String(agr.payee_display_name || "External payee").trim() || "External payee";

      if (!Object.prototype.hasOwnProperty.call(targetItemMeta, targetItemId)) {
        targetItemMeta[targetItemId] = {
          name: String(item.name || "").trim(),
          delFrac,
          isExpenseRow,
        };
      }

      const groupKey = `${targetItemId}|${payee.toLowerCase()}|${meta.job?.id || meta.retainerSeries?.id || agr.id}`;
      let ledgerEntry = ledgerMap.get(groupKey);
      if (!ledgerEntry) {
        ledgerEntry = {
          key: groupKey,
          targetItemId,
          targetCategoryName: String(item.name || "").trim(),
          isExpenseRow,
          delFrac,
          payee,
          jobLabel: meta.jobLabel,
          spanLabel: meta.spanLabel,
          ...(meta.jobTarget ? { jobTarget: meta.jobTarget } : {}),
          recognisedByYm: {},
          baselineByYm: {},
          phasingByYm: {},
        };
        ledgerMap.set(groupKey, ledgerEntry);
      }

      // 1. Open projected payouts (exact verbatim mirror of projectExternalCommissionsToExpenses_)
      const openByYmForAgr = {};
      for (const inst of agrInsts) {
        const amt = round2(toNum(inst.effective_amount, 0));
        if (Math.abs(amt) < 0.005) continue;
        if (!isExpenseRow && inst.accounting_direct_cost_id) continue;
        const scheduledYm = String(inst.scheduled_ym || "").trim();
        if (!ISO_YM_RE.test(scheduledYm)) continue;

        let projectedYm = scheduledYm;
        let isCarryForward = false;
        if (isExpenseRow && closedActualYms.has(scheduledYm)) {
          if (inst.status === "invoiced" || inst.status === "paid") continue;
          if (!firstOpenForecastYm) continue;
          projectedYm = firstOpenForecastYm;
          isCarryForward = true;
        }
        if (isExpenseRow && closedActualYms.has(projectedYm)) continue;

        const billRef = String(inst.external_bill_id || "").trim();
        const stRaw = String(inst.status || "scheduled").trim().toLowerCase();
        const likPct = Math.round(toNum(inst.likelihood_pct, 1) * 100);
        const cfSuffix = isCarryForward ? ` · carry-forward from ${formatCommissionYmShort_(scheduledYm)}` : "";
        let statusLabel = "";
        if (stRaw === "paid") {
          statusLabel = billRef ? `Paid · ${billRef}` : "Paid";
        } else if (stRaw === "invoiced") {
          statusLabel = billRef ? `Bill ${billRef}` : "Billed";
        } else if (stRaw === "payable") {
          statusLabel = `Payable${cfSuffix}`;
        } else if (stRaw === "pipeline") {
          statusLabel = `Pipeline ${likPct}%${cfSuffix}`;
        } else {
          statusLabel = `Scheduled${cfSuffix}`;
        }

        if (!openPayoutsByTargetYm[targetItemId]) openPayoutsByTargetYm[targetItemId] = {};
        if (!openPayoutsByTargetYm[targetItemId][projectedYm]) openPayoutsByTargetYm[targetItemId][projectedYm] = [];
        openPayoutsByTargetYm[targetItemId][projectedYm].push({
          instalmentId: String(inst.id || ""),
          agreementId: String(agr.id),
          payee,
          jobLabel: meta.jobLabel,
          amount: amt,
          status: stRaw,
          statusLabel,
          isCarryForward,
          origYm: isCarryForward ? scheduledYm : "",
          spanLabel: meta.spanLabel,
          ...(meta.jobTarget ? { jobTarget: meta.jobTarget } : {}),
        });

        addToObjMap(openByYmForAgr, projectedYm, amt);
        addToObjMap(ledgerEntry.baselineByYm, projectedYm, amt);
      }

      // 2. Closed actual bills in baseline (exact verbatim mirror of syncExternalCommissionPhasingRows_)
      for (const inst of agrInsts) {
        if (inst.status !== "invoiced" && inst.status !== "paid") continue;
        const amt = round2(toNum(inst.effective_amount, 0));
        if (Math.abs(amt) < 0.005) continue;
        const accCost = inst.accounting_direct_cost_id
          ? accCostsById.get(String(inst.accounting_direct_cost_id)) || null
          : null;
        const accTxnYm = accCost?.txn_date ? toIsoYmdFromAny(accCost.txn_date, "").slice(0, 7) : "";
        const billYm = ISO_YM_RE.test(accTxnYm) ? accTxnYm : String(inst.scheduled_ym || "").trim();
        if (!ISO_YM_RE.test(billYm)) continue;

        const belongsToBaselineActual = isExpenseRow
          ? closedActualYms.has(billYm)
          : Boolean(inst.accounting_direct_cost_id);
        if (belongsToBaselineActual) {
          addToObjMap(ledgerEntry.baselineByYm, billYm, amt);
        }
      }

      // 3. Recognised P&L spread by month
      if (isJobDurationMode) {
        const spreadRes = computeAgreementJobDurationPnlSpread({
          agreement: agr,
          instalments: agrInsts,
          job: meta.job,
          retainerSeries: meta.retainerSeries,
          retainerPeriods,
          seriesJobs,
          tenantKeyInfo: tki,
          todayYmd: resolvedTodayYmd,
        });
        for (const [ym, amt] of spreadRes.byYm.entries()) {
          addToObjMap(ledgerEntry.recognisedByYm, ym, amt);
        }
      } else {
        for (const [ym, amt] of Object.entries(openByYmForAgr)) {
          addToObjMap(ledgerEntry.recognisedByYm, ym, amt);
        }
        for (const inst of agrInsts) {
          if (inst.status !== "invoiced" && inst.status !== "paid") continue;
          const amt = round2(toNum(inst.effective_amount, 0));
          if (Math.abs(amt) < 0.005) continue;
          const accCost = inst.accounting_direct_cost_id
            ? accCostsById.get(String(inst.accounting_direct_cost_id)) || null
            : null;
          const accTxnYm = accCost?.txn_date ? toIsoYmdFromAny(accCost.txn_date, "").slice(0, 7) : "";
          const billYm = ISO_YM_RE.test(accTxnYm) ? accTxnYm : String(inst.scheduled_ym || "").trim();
          const belongsToBaselineActual = isExpenseRow
            ? closedActualYms.has(billYm)
            : Boolean(inst.accounting_direct_cost_id);
          if (belongsToBaselineActual) {
            addToObjMap(ledgerEntry.recognisedByYm, billYm, amt);
          }
        }
      }
      continue;
    }

    if (agr.payee_type === "employee" && agr.employee_id) {
      const emp = empById.get(String(agr.employee_id)) || null;
      const empName = String(emp?.employee_name || agr.payee_display_name || "Employee").trim() || "Employee";
      const delFrac = Math.max(0, Math.min(1, toNum(emp?.delivery_pct, 1)));
      const empKey = `emp|${agr.employee_id}|${meta.job?.id || meta.retainerSeries?.id || agr.id}`;
      let empEntry = empEntryMap.get(empKey);
      if (!empEntry) {
        empEntry = {
          key: empKey,
          payee: empName,
          jobLabel: meta.jobLabel,
          spanLabel: meta.spanLabel,
          delFrac,
          isEmployee: true,
          ...(meta.jobTarget ? { jobTarget: meta.jobTarget } : {}),
          baseRecognisedByYm: {},
        };
        empEntryMap.set(empKey, empEntry);
      }
      if (isJobDurationMode) {
        const spreadRes = computeAgreementJobDurationPnlSpread({
          agreement: agr,
          instalments: agrInsts,
          job: meta.job,
          retainerSeries: meta.retainerSeries,
          retainerPeriods,
          seriesJobs,
          tenantKeyInfo: tki,
          todayYmd: resolvedTodayYmd,
        });
        for (const [ym, amt] of spreadRes.byYm.entries()) {
          addToObjMap(empEntry.baseRecognisedByYm, ym, amt);
        }
      } else {
        for (const inst of agrInsts) {
          const ym = String(inst.scheduled_ym || "").trim();
          const amt = round2(toNum(inst.effective_amount, 0));
          addToObjMap(empEntry.baseRecognisedByYm, ym, amt);
        }
      }
    }
  }

  const jobLedger = [];
  for (const entry of ledgerMap.values()) {
    const allYms = new Set([
      ...Object.keys(entry.recognisedByYm),
      ...Object.keys(entry.baselineByYm),
    ]);
    for (const ym of [...allYms].sort()) {
      const rec = round2(Number(entry.recognisedByYm[ym]) || 0);
      const base = round2(Number(entry.baselineByYm[ym]) || 0);
      const diff = round2(rec - base);
      if (Math.abs(diff) >= 0.005) {
        entry.phasingByYm[ym] = diff;
      }
    }
    if (
      Object.keys(entry.recognisedByYm).length > 0 ||
      Object.keys(entry.baselineByYm).length > 0 ||
      Object.keys(entry.phasingByYm).length > 0
    ) {
      jobLedger.push(entry);
    }
  }

  const employeeJobEntries = Array.from(empEntryMap.values()).filter(
    (e) => Object.keys(e.baseRecognisedByYm).length > 0
  );

  if (
    Object.keys(openPayoutsByTargetYm).length === 0 &&
    jobLedger.length === 0 &&
    employeeJobEntries.length === 0
  ) {
    return null;
  }

  return {
    pnlRecognitionMode: isJobDurationMode ? "job_duration" : "payout_month",
    closedActualYms: [...closedActualYms].sort(),
    firstOpenForecastYm: firstOpenForecastYm || "",
    targetItemMeta,
    openPayoutsByTargetYm,
    jobLedger,
    employeeJobEntries,
  };
}
