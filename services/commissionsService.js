/**
 * ============================================================================
 * COMMISSIONS PERSISTENCE, PROJECTION & REDACTION SERVICE
 * (`services/commissionsService.js`)
 * ============================================================================
 * Manages:
 *   1. Agreement & instalment CRUD (`pulse_job_commissions`,
 *      `pulse_job_commission_instalments`, `pulse_commission_payee_aliases`).
 *   2. Self-healing Pipeline -> Confirmed promotion (`autoPromoteCopiedPipelineCommissions_`
 *      & `relinkCommissionsForJobTransition`).
 *   3. Idempotent downstream projection into:
 *        - `pulse_employees` (`Salaries` forecast overrides + hover notes,
 *          skipping actual payroll months so payslips never double-count)
 *        - `pulse_outgoing_items` + `pulse_contractor_entries` (`Outgoings`
 *          & `OutgNotes` `PLACE-COMM-...` blocks + single-block cashflow guard)
 *   4. Pre-`0050` safe degradation (`checkCommissionsSchemaStatus`) and cache-safe
 *      `Senior (Restricted)` redaction (`redactCommissionsPayloadForUser`).
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 14, 15).
 * Zero `sheetsClient` / `googleapis` imports.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured } from "./supabaseClient.js";
import { toPositiveRowNum, toNonNegativeColIdx } from "../utils/rowNumHelpers.js";
import { checkCommissionsSchemaStatus, isMissingCommissionsSchemaError } from "./commissionsSchemaStatus.js";
import { computeDualFyCalendars, computeFyCalendar, loadTenantKeyInfo, monthYmToCashColIdx } from "./tenantKeyInfoService.js";
import { computePayrollTaxesForMonthlySalary, computeSalariesRollups } from "./calcEngine/salariesCalc.js";
import { buildMonthMetaFromYm, ukTaxYearCodeForYm } from "../utils/payrollCalcCore.js";
import { CASH_ROW_TO_SEMANTIC, compileA1FormulaToSemantic } from "./semanticFormulaService.js";
import { isCanonicalCashBlueprintFormula } from "./calcEngine/statementsCalc.js";
import { evalSafeArithmeticFormula_ } from "./calcEngine/outgoingsCalc.js";
import { loadClientYmLookups_, computeOutgoingFyTotals_ } from "./relationalWorkspaceInputsService.js";
import { applyNormalizedCellWrite_ } from "./relationalWorkspaceCore.js";
import { convertColMapToYmMap, convertSalariesColMapToSemanticMap, convertSalariesSemanticMapToColMap, convertYmMapToColMap } from "./phase8BridgeLayoutService.js";
import { checkEmployeeAdjustmentsSchemaStatus } from "./employeeAdjustmentsSchemaStatus.js";
import { isPlaceholderExpense, sanitizeFormulaInput } from "../utils/helpers.js";
import { recordNonJobFormulaOverrides_ } from "./formulaOverrideHelper.js";
import { addMonthsToYm, allocatePenniesProportionally, computeAgreementJobDurationPnlSpread, generateCommissionInstalments, getMonthEndYmd, getTodayLondonYmd, isCopiedToConfirmedFlag, normalizeClientCommissionsConfig, round2, toIsoYmdFromAny, toNum } from "./commissionsScheduleEngine.js";
import { AUTO_COMM_CASH_NOTE_RE, AUTO_COMM_CASH_NOTE_STRIP_RE, COMMISSION_NOTE_MARKER, ISO_YM_RE, SALARIES_SUBCOL_KEYS, SYSTEM_COMM_PHASING_DELIVERY_NAME, SYSTEM_COMM_PHASING_NONDELIVERY_NAME, SYSTEM_COMM_ROW_DELIVERY_NAME, SYSTEM_COMM_ROW_NONDELIVERY_NAME, SYSTEM_EMP_COMM_EXPENSE_DELIVERY_NAME, SYSTEM_EMP_COMM_EXPENSE_NONDELIVERY_NAME, UUID_RE, allocateFreeRowNumForSupabase_, appendAutoCommissionSalaryNote, buildClosedActualMonthsSet, buildCommissionOutgNotesBlock, buildPlaceCommAppId, buildPlaceCommBaseAppId, findClaimableBlankExpenseRow_, formatShortDdMmmYy, getSystemCommissionBucket, isAnySystemCommissionExpenseRow_, isEmployeeForecastOverrideMap, isSystemCommissionEmployeeRow, isSystemCommissionPhasingExpenseRow, isSystemEmployeeCommissionExpenseRow, normText, parseOutgoingsFyInfo, readCommissionActualByYmMap, readCommissionForecastByYmMap, readCommissionProjectedByYmMap, readPayrollSplitByYmMap, resolveEmployeeMonthlyBaseSalaryForecast, resolveFirstOpenForecastYm, runChunkedParallel_, stripAutoCommissionSalaryNote } from "./commissionsSharedHelpers.js";

// ============================================================================
// SELF-HEALING PIPELINE -> CONFIRMED PROMOTION & RELINKING
// ============================================================================

/**
 * Updates `pulse_job_commissions` and `pulse_job_commission_instalments`
 * when a Pipeline job is promoted (or unconfirmed) into a Confirmed job or
 * Retainer series. Non-blocking when schema `0050` is not yet applied.
 */
export async function relinkCommissionsForJobTransition({
  supabase = null,
  clientId = undefined,
  fromJobId = null,
  fromRetainerSeriesId = null,
  toJobId = null,
  toRetainerSeriesId = null,
  toTabType = "confirmed",
  clearRetainerSeriesIfAbsent = false,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    return { handled: false, updated: 0 };
  }
  const cleanFromJobId = fromJobId && UUID_RE.test(String(fromJobId)) ? String(fromJobId) : null;
  const cleanFromSeriesId =
    fromRetainerSeriesId && UUID_RE.test(String(fromRetainerSeriesId)) ? String(fromRetainerSeriesId) : null;
  if (!cleanFromJobId && !cleanFromSeriesId) {
    return { handled: false, updated: 0 };
  }
  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return { handled: false, updated: 0 };

  const status = await checkCommissionsSchemaStatus(sb);
  if (!status.schemaReady) return { handled: false, updated: 0 };

  const byId = new Map();
  if (cleanFromJobId) {
    const { data, error } = await sb
      .from("pulse_job_commissions")
      .select("id, job_id, retainer_series_id, tab_type")
      .eq("client_id", clientId)
      .eq("job_id", cleanFromJobId);
    if (error) {
      if (isMissingCommissionsSchemaError(error)) return { handled: false, updated: 0 };
      throw new Error(`Failed loading commissions for job relink: ${error.message}`);
    }
    for (const r of data || []) {
      if (r?.id) byId.set(r.id, r);
    }
  }
  if (cleanFromSeriesId) {
    const { data, error } = await sb
      .from("pulse_job_commissions")
      .select("id, job_id, retainer_series_id, tab_type")
      .eq("client_id", clientId)
      .eq("retainer_series_id", cleanFromSeriesId);
    if (error) {
      if (isMissingCommissionsSchemaError(error)) return { handled: false, updated: 0 };
      throw new Error(`Failed loading commissions by retainer series for relink: ${error.message}`);
    }
    for (const r of data || []) {
      if (r?.id) byId.set(r.id, r);
    }
  }

  const matchingAgreements = [...byId.values()];
  if (matchingAgreements.length === 0) {
    return { handled: true, updated: 0 };
  }

  const nextTab = String(toTabType || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
  const cleanToJobId = toJobId && UUID_RE.test(String(toJobId)) ? String(toJobId) : null;
  const cleanToSeriesId =
    toRetainerSeriesId && UUID_RE.test(String(toRetainerSeriesId)) ? String(toRetainerSeriesId) : null;
  const agreementIds = matchingAgreements.map((a) => a.id);

  // Respect chk_pulse_job_commissions_anchor (job_id IS NOT NULL OR retainer_series_id IS NOT NULL)
  const canSafelyClearSeries = Boolean(
    cleanToJobId || matchingAgreements.every((a) => Boolean(a.job_id))
  );
  const shouldClearSeries = Boolean(
    !cleanToSeriesId &&
    canSafelyClearSeries &&
    (clearRetainerSeriesIfAbsent || nextTab === "pipeline" || Boolean(cleanFromSeriesId))
  );

  const patch = {
    tab_type: nextTab,
    ...(cleanToJobId ? { job_id: cleanToJobId } : {}),
    ...(cleanToSeriesId
      ? { retainer_series_id: cleanToSeriesId }
      : shouldClearSeries
        ? { retainer_series_id: null }
        : {}),
  };

  const { error: updErr } = await sb
    .from("pulse_job_commissions")
    .update(patch)
    .eq("client_id", clientId)
    .in("id", agreementIds);
  if (updErr) throw new Error(`Failed relinking commission agreements: ${updErr.message}`);

  if (cleanToJobId) {
    const { error: instErr } = await sb
      .from("pulse_job_commission_instalments")
      .update({ job_id: cleanToJobId })
      .eq("client_id", clientId)
      .in("commission_id", agreementIds);
    if (instErr) throw new Error(`Failed relinking commission instalments: ${instErr.message}`);
  }

  return { handled: true, updated: agreementIds.length };
}

/**
 * Propagates percentage-based ongoing or remaining fixed-term commissions onto a
 * newly created split retainer (`changeRetainerMonthlyAmountDirect`) or extra-revenue
 * split retainer row (`applyRetainerSplitInvoiceDirect`). Non-blocking if schema `0050` is not applied.
 */
export async function propagateCommissionsForRetainerSplit({
  supabase = null,
  clientId = undefined,
  clientName = "",
  fromJobId = null,
  fromRetainerSeriesId = null,
  toJobId = null,
  toRetainerSeriesId = null,
  preSplitElapsedMonths = 0,
  isSingleExtraMonthSplit = false,
} = {}) {
  if (!clientId || !UUID_RE.test(String(clientId))) {
    return { handled: false, created: 0 };
  }
  const cleanFromJobId = fromJobId && UUID_RE.test(String(fromJobId)) ? String(fromJobId) : null;
  const cleanFromSeriesId =
    fromRetainerSeriesId && UUID_RE.test(String(fromRetainerSeriesId)) ? String(fromRetainerSeriesId) : null;
  const cleanToJobId = toJobId && UUID_RE.test(String(toJobId)) ? String(toJobId) : null;
  const cleanToSeriesId =
    toRetainerSeriesId && UUID_RE.test(String(toRetainerSeriesId)) ? String(toRetainerSeriesId) : null;
  if ((!cleanFromJobId && !cleanFromSeriesId) || (!cleanToJobId && !cleanToSeriesId)) {
    return { handled: false, created: 0 };
  }
  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return { handled: false, created: 0 };

  const status = await checkCommissionsSchemaStatus(sb);
  if (!status.schemaReady) return { handled: false, created: 0 };

  const sourceById = new Map();
  if (cleanFromJobId) {
    const { data, error } = await sb
      .from("pulse_job_commissions")
      .select("*")
      .eq("client_id", clientId)
      .eq("job_id", cleanFromJobId);
    if (error) {
      if (isMissingCommissionsSchemaError(error)) return { handled: false, created: 0 };
      throw new Error(`Failed loading source commissions for retainer split: ${error.message}`);
    }
    for (const r of data || []) {
      if (r?.id) sourceById.set(r.id, r);
    }
  }
  if (cleanFromSeriesId) {
    const { data, error } = await sb
      .from("pulse_job_commissions")
      .select("*")
      .eq("client_id", clientId)
      .eq("retainer_series_id", cleanFromSeriesId);
    if (error) {
      if (isMissingCommissionsSchemaError(error)) return { handled: false, created: 0 };
      throw new Error(`Failed loading series commissions for retainer split: ${error.message}`);
    }
    for (const r of data || []) {
      if (r?.id) sourceById.set(r.id, r);
    }
  }

  const sourceAgreements = [...sourceById.values()].filter(
    (a) => a && normText(a.tab_type) !== "pipeline"
  );
  if (sourceAgreements.length === 0) {
    return { handled: true, created: 0 };
  }

  // Load existing target agreements to keep split propagation idempotent
  const existingTargetKeys = new Set();
  const addTargetSig = (a) => {
    const sig = `${a.payee_type}|${a.employee_id || ""}|${a.outgoing_item_id || ""}|${normText(a.payee_display_name)}|${a.calc_basis}|${a.source || "manual"}`;
    existingTargetKeys.add(sig);
  };
  if (cleanToJobId) {
    const { data } = await sb
      .from("pulse_job_commissions")
      .select("payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, source")
      .eq("client_id", clientId)
      .eq("job_id", cleanToJobId);
    for (const r of data || []) addTargetSig(r);
  }
  if (cleanToSeriesId) {
    const { data } = await sb
      .from("pulse_job_commissions")
      .select("payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, source")
      .eq("client_id", clientId)
      .eq("retainer_series_id", cleanToSeriesId);
    for (const r of data || []) addTargetSig(r);
  }

  const elapsed = Math.max(0, Math.trunc(Number(preSplitElapsedMonths) || 0));
  const inserts = [];
  for (const agr of sourceAgreements) {
    const durMode = String(agr.retainer_duration_mode || "ongoing").trim().toLowerCase();
    if (durMode === "one_off") continue;
    // Clone percentage-based commissions; fixed_amount agreements stay on the parent deal unless explicitly added
    if (agr.calc_basis !== "pct_fee_revenue" && agr.calc_basis !== "pct_gross_margin") continue;

    let nextDurMode = "ongoing";
    let nextDurMonths = null;
    if (durMode === "first_x_months") {
      const cap = Math.max(0, Math.trunc(Number(agr.retainer_duration_months) || 0));
      const remaining = cap - elapsed;
      if (remaining <= 0) continue;
      nextDurMode = "first_x_months";
      nextDurMonths = isSingleExtraMonthSplit ? 1 : remaining;
    } else if (isSingleExtraMonthSplit) {
      nextDurMode = "first_x_months";
      nextDurMonths = 1;
    }

    const sig = `${agr.payee_type}|${agr.employee_id || ""}|${agr.outgoing_item_id || ""}|${normText(agr.payee_display_name)}|${agr.calc_basis}|${agr.source || "manual"}`;
    if (existingTargetKeys.has(sig)) continue;
    existingTargetKeys.add(sig);

    inserts.push({
      client_id: clientId,
      client_name: clientName || agr.client_name || "",
      job_id: cleanToJobId,
      retainer_series_id: cleanToSeriesId,
      tab_type: "confirmed",
      payee_type: agr.payee_type,
      employee_id: agr.employee_id || null,
      outgoing_item_id: agr.outgoing_item_id || null,
      payee_display_name: agr.payee_display_name || "",
      calc_basis: agr.calc_basis,
      rate_pct: agr.rate_pct,
      fixed_amount: agr.fixed_amount || 0,
      payment_trigger: agr.payment_trigger,
      spread_months: agr.spread_months || 1,
      spread_anchor: agr.spread_anchor || "confirmation",
      retainer_duration_mode: nextDurMode,
      retainer_duration_months: nextDurMonths,
      timing_override_mode: agr.timing_override_mode || "inherit",
      timing_cutoff_day: agr.timing_cutoff_day ?? null,
      timing_lag_days: agr.timing_lag_days ?? null,
      custom_schedule: Array.isArray(agr.custom_schedule) ? agr.custom_schedule : [],
      source: agr.source || "manual",
      crm_locked: Boolean(agr.crm_locked),
      crm_raw_payee: agr.crm_raw_payee || "",
      crm_raw_rate: agr.crm_raw_rate || "",
      crm_raw_terms: agr.crm_raw_terms || "",
      notes: agr.notes || "",
      sort_order: agr.sort_order ?? 0,
      created_by: agr.created_by || "",
    });
  }

  if (inserts.length === 0) {
    return { handled: true, created: 0 };
  }

  const { error: insErr } = await sb.from("pulse_job_commissions").insert(inserts);
  if (insErr) throw new Error(`Failed propagating commissions for retainer split: ${insErr.message}`);

  return { handled: true, created: inserts.length };
}

async function autoPromoteCopiedPipelineCommissions_({
  supabase,
  clientId,
  agreements,
  jobs,
  retainerSeries,
}) {
  const jobsById = new Map((jobs || []).map((j) => [j.id, j]));
  const seriesById = new Map((retainerSeries || []).map((s) => [s.id, s]));
  const confirmedJobs = (jobs || []).filter((j) => normText(j.tab_type) === "confirmed");
  const confirmedSeries = (retainerSeries || []).filter((s) => normText(s.tab_type) === "confirmed");

  let promotedAny = false;
  for (const agr of agreements || []) {
    if (normText(agr.tab_type) !== "pipeline") continue;
    const srcJob = agr.job_id ? jobsById.get(agr.job_id) : null;
    const srcSeries = !srcJob && agr.retainer_series_id ? seriesById.get(agr.retainer_series_id) || null : null;
    let codeNorm = "";
    let custNorm = "";
    let nameNorm = "";

    if (srcJob) {
      if (!isCopiedToConfirmedFlag(srcJob.copied_to_confirmed)) continue;
      codeNorm = normText(srcJob.project_code);
      custNorm = normText(srcJob.customer_name);
      nameNorm = normText(srcJob.job_name);
    } else if (srcSeries) {
      const sJobs = (jobs || []).filter((j) => j.retainer_series_id === srcSeries.id);
      const isCopied =
        isCopiedToConfirmedFlag(srcSeries.copied_to_confirmed) ||
        isCopiedToConfirmedFlag(srcSeries.metadata?.copiedToConfirmed) ||
        sJobs.some((j) => isCopiedToConfirmedFlag(j.copied_to_confirmed));
      if (!isCopied) continue;
      codeNorm = normText(srcSeries.project_code);
      custNorm = normText(srcSeries.customer_name);
      nameNorm = normText(srcSeries.series_name);
    } else {
      continue;
    }

    let matchedJob = null;
    let matchedSeries = null;

    if (codeNorm) {
      matchedSeries = confirmedSeries.find((s) => normText(s.project_code) === codeNorm) || null;
      matchedJob = confirmedJobs.find((j) => !j.is_child_row && normText(j.project_code) === codeNorm) || null;
    }
    if (!matchedSeries && custNorm && nameNorm) {
      matchedSeries =
        confirmedSeries.find((s) => normText(s.customer_name) === custNorm && normText(s.series_name) === nameNorm) ||
        null;
    }
    if (!matchedJob && custNorm && nameNorm) {
      matchedJob =
        confirmedJobs.find((j) => !j.is_child_row && normText(j.customer_name) === custNorm && normText(j.job_name) === nameNorm) || null;
    }

    if (!matchedJob && !matchedSeries) continue;

    const nextPatch = {
      tab_type: "confirmed",
      job_id: matchedJob ? matchedJob.id : null,
      retainer_series_id: matchedSeries ? matchedSeries.id : (matchedJob?.retainer_series_id || null),
    };

    const { error: updErr } = await supabase
      .from("pulse_job_commissions")
      .update(nextPatch)
      .eq("client_id", clientId)
      .eq("id", agr.id);
    if (!updErr) {
      agr.tab_type = "confirmed";
      agr.job_id = nextPatch.job_id;
      agr.retainer_series_id = nextPatch.retainer_series_id;
      promotedAny = true;
    }
  }
  return promotedAny;
}

// ============================================================================
// DOWNSTREAM PROJECTION: SALARIES SYSTEM ROWS & OUTGOINGS EXPENSES
// ============================================================================

async function projectEmployeeCommissionsToSalaries_({
  supabase,
  clientId,
  clientName = "",
  employees,
  instalments,
  agreements = [],
  agreementsById,
  jobsById,
  seriesById = new Map(),
  periodsBySeriesId = new Map(),
  jobsBySeriesId = new Map(),
  tenantKeyInfo,
  ymLookups,
  clientConfig = null,
  todayYmd = "",
}) {
  const fyCalendar = tenantKeyInfo?.fy_start_date
    ? computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount: Math.max(3, Number(tenantKeyInfo?.fy_count) || 3) })
    : null;
  const salLookup = ymLookups?.Salaries || { colToKey: new Map(), keyToCol: new Map(), baseYmToCol: new Map() };
  const nowIso = new Date().toISOString();
  const isJobDurationMode = String(clientConfig?.pnlRecognitionMode || "job_duration") === "job_duration";
  const resolvedTodayYmd = todayYmd || getTodayLondonYmd();
  let employeesChanged = false;

  const regularEmployees = (employees || []).filter((e) => e?.id && !isSystemCommissionEmployeeRow(e));
  const systemRows = (employees || []).filter((e) => e?.id && isSystemCommissionEmployeeRow(e));

  // Helper: detect if an employee row has imported actuals (non-forecast override) in `ym`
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

  // Step 1: Strip any legacy inline commission forecast overrides/notes from individual employee rows
  // so every individual employee row stays 100% pure base salary.
  for (const emp of regularEmployees) {
    const rawScalars = emp.raw_scalars && typeof emp.raw_scalars === "object" ? { ...emp.raw_scalars } : {};
    const prevCommMap = readCommissionForecastByYmMap(rawScalars);
    const forecastMap = isEmployeeForecastOverrideMap(rawScalars);
    const fieldNotes = emp.field_notes && typeof emp.field_notes === "object" ? { ...emp.field_notes } : {};
    const cellNotes = emp.cell_notes && typeof emp.cell_notes === "object" ? { ...emp.cell_notes } : {};

    const legacyYms = new Set([...Object.keys(prevCommMap)]);
    for (const [ym, meta] of Object.entries(forecastMap)) {
      if (meta?.managedByCommissions) legacyYms.add(ym);
    }
    for (const fk of Object.keys(fieldNotes)) {
      const m = fk.match(/^ym:(\d{4}-\d{2}):salary$/);
      if (m && String(fieldNotes[fk] || "").includes(COMMISSION_NOTE_MARKER)) {
        legacyYms.add(m[1]);
      }
    }
    if (legacyYms.size === 0) continue;

    const monthlyYmOverrides =
      emp.monthly_ym_overrides && typeof emp.monthly_ym_overrides === "object" ? { ...emp.monthly_ym_overrides } : {};
    const colOverrides =
      emp.monthly_overrides && typeof emp.monthly_overrides === "object" ? { ...emp.monthly_overrides } : {};
    const hasStudentLoan = String(emp.student_loan_plan ?? "").trim().toLowerCase() === "yes";
    const hasPension = String(emp.pension_pct ?? "").trim().toLowerCase() !== "no";

    let rowChanged = false;
    for (const ym of [...legacyYms].sort()) {
      const startColIdx = salLookup?.baseYmToCol?.get(ym);
      const isActual = hasEmployeeActualPayrollForYm_(emp, ym);
      if (!isActual && forecastMap[ym]?.managedByCommissions) {
        const manualBase =
          forecastMap[ym].manualBaseSalary !== undefined && forecastMap[ym].manualBaseSalary !== null
            ? toNum(forecastMap[ym].manualBaseSalary, null)
            : null;
        if (manualBase !== null) {
          const mInfo = fyCalendar?.monthByYm?.get(ym) || null;
          const taxRes = computePayrollTaxesForMonthlySalary(
            manualBase,
            { hasStudentLoan, hasPension },
            tenantKeyInfo?.payroll_tax_tables || {},
            mInfo?.ukTaxYearCode || ""
          );
          const vals7 = SALARIES_SUBCOL_KEYS.map((k) => round2(taxRes[k] || 0));
          for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
            monthlyYmOverrides[`${ym}:${SALARIES_SUBCOL_KEYS[k]}`] = vals7[k];
            if (Number.isInteger(startColIdx) && startColIdx >= 11) {
              colOverrides[String(startColIdx + k)] = vals7[k];
            }
          }
          forecastMap[ym] = { salary: manualBase, updatedAt: nowIso };
        } else {
          for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
            delete monthlyYmOverrides[`${ym}:${SALARIES_SUBCOL_KEYS[k]}`];
            if (Number.isInteger(startColIdx) && startColIdx >= 11) {
              delete colOverrides[String(startColIdx + k)];
            }
          }
          delete forecastMap[ym];
        }
        rowChanged = true;
      }

      if (prevCommMap[ym]) {
        delete prevCommMap[ym];
        rowChanged = true;
      }

      const stripped = stripAutoCommissionSalaryNote(fieldNotes[`ym:${ym}:salary`]);
      if (stripped !== String(fieldNotes[`ym:${ym}:salary`] || "")) {
        if (stripped) fieldNotes[`ym:${ym}:salary`] = stripped;
        else delete fieldNotes[`ym:${ym}:salary`];
        if (Number.isInteger(startColIdx) && startColIdx >= 11) {
          if (stripped) cellNotes[String(startColIdx)] = stripped;
          else delete cellNotes[String(startColIdx)];
        }
        rowChanged = true;
      }
    }

    if (!rowChanged) continue;

    if (Object.keys(forecastMap).length > 0) rawScalars._forecastOverrideMonths = forecastMap;
    else delete rawScalars._forecastOverrideMonths;
    if (Object.keys(prevCommMap).length > 0) rawScalars._commissionForecastByYm = prevCommMap;
    else delete rawScalars._commissionForecastByYm;

    const mergedSemFromCols = convertSalariesColMapToSemanticMap(colOverrides, salLookup);
    const nextMonthlyYmOverrides = { ...mergedSemFromCols, ...monthlyYmOverrides };
    for (const ym of legacyYms) {
      if (!hasEmployeeActualPayrollForYm_(emp, ym) && !forecastMap[ym]) {
        for (const sub of SALARIES_SUBCOL_KEYS) {
          if (!Object.prototype.hasOwnProperty.call(monthlyYmOverrides, `${ym}:${sub}`)) {
            delete nextMonthlyYmOverrides[`${ym}:${sub}`];
          }
        }
      }
    }
    const nextMonthlyOverrides = {
      ...colOverrides,
      ...convertSalariesSemanticMapToColMap(nextMonthlyYmOverrides, salLookup),
    };

    const { error: cleanErr } = await supabase
      .from("pulse_employees")
      .update({
        monthly_ym_overrides: nextMonthlyYmOverrides,
        monthly_overrides: nextMonthlyOverrides,
        raw_scalars: rawScalars,
        field_notes: fieldNotes,
        cell_notes: cellNotes,
      })
      .eq("client_id", clientId)
      .eq("id", emp.id);
    if (cleanErr) throw new Error(`Failed restoring pure base salary on employee ${emp.id}: ${cleanErr.message}`);
    emp.monthly_ym_overrides = nextMonthlyYmOverrides;
    emp.monthly_overrides = nextMonthlyOverrides;
    emp.raw_scalars = rawScalars;
    emp.field_notes = fieldNotes;
    emp.cell_notes = cellNotes;
    employeesChanged = true;
  }

  // Step 2: Group active employee commission instalments by (employee_id, ym) for payout_month baseline
  const targetByEmpYm = new Map();
  for (const inst of instalments || []) {
    if (!inst || inst.status === "cancelled") continue;
    const amt = round2(toNum(inst.effective_amount, 0));
    if (Math.abs(amt) < 0.005) continue;
    const agr = agreementsById.get(inst.commission_id);
    if (!agr || agr.payee_type !== "employee" || !agr.employee_id) continue;
    const ym =
      inst.status === "paid" && ISO_YM_RE.test(String(inst.paid_month_ym || "").trim())
        ? String(inst.paid_month_ym).trim()
        : String(inst.scheduled_ym || "").trim();
    if (!ISO_YM_RE.test(ym)) continue;

    const empKey = String(agr.employee_id);
    if (!targetByEmpYm.has(empKey)) targetByEmpYm.set(empKey, new Map());
    const ymMap = targetByEmpYm.get(empKey);
    if (!ymMap.has(ym)) ymMap.set(ym, { total: 0, items: [] });
    const bucket = ymMap.get(ym);
    bucket.total = round2(bucket.total + amt);

    const job = inst.job_id ? jobsById.get(inst.job_id) : null;
    const jobTag = job ? [job.customer_name, job.job_name].filter(Boolean).join(" - ") : "Commission";
    const pipeTag = inst.status === "pipeline" ? ` (Pipeline ${Math.round(toNum(inst.likelihood_pct, 1) * 100)}%)` : "";
    bucket.items.push(`£${amt.toFixed(2)} ${jobTag}${pipeTag}`);
  }

  // Step 3: Compute per-employee marginal UK tax deltas & aggregate into "delivery" and "non_delivery" buckets
  const regularById = new Map(regularEmployees.map((e) => [String(e.id), e]));
  const addToSalaryBucket_ = (targetBuckets, bucketName, ym, vec7, sliceComm, lineStr) => {
    if (sliceComm <= 0 && !vec7.some((v) => Math.abs(v) >= 0.005)) return;
    const targetMap = targetBuckets[bucketName];
    if (!targetMap.has(ym)) {
      targetMap.set(ym, { vals7: [0, 0, 0, 0, 0, 0, 0], totalCommission: 0, lines: [] });
    }
    const entry = targetMap.get(ym);
    for (let i = 0; i < 7; i++) entry.vals7[i] = round2(entry.vals7[i] + vec7[i]);
    entry.totalCommission = round2(entry.totalCommission + sliceComm);
    if (lineStr) entry.lines.push(lineStr);
  };

  const splitEmployeeVecToBuckets_ = (targetBuckets, emp, ym, vec7, labelDetail) => {
    const commAmt = round2(vec7[0]);
    if (commAmt <= 0 && !vec7.some((v) => Math.abs(v) >= 0.005)) return;
    const delFrac = Math.max(0, Math.min(1, toNum(emp.delivery_pct, 0)));
    if (delFrac >= 0.9999) {
      addToSalaryBucket_(
        targetBuckets,
        "delivery",
        ym,
        vec7,
        commAmt,
        `  - ${emp.employee_name || "Employee"}: £${commAmt.toFixed(2)} ${labelDetail}`
      );
    } else if (delFrac <= 0.0001) {
      addToSalaryBucket_(
        targetBuckets,
        "non_delivery",
        ym,
        vec7,
        commAmt,
        `  - ${emp.employee_name || "Employee"}: £${commAmt.toFixed(2)} ${labelDetail}`
      );
    } else {
      const delVec7 = vec7.map((v) => round2(v * delFrac));
      const nonDelVec7 = vec7.map((v, idx) => round2(v - delVec7[idx]));
      addToSalaryBucket_(
        targetBuckets,
        "delivery",
        ym,
        delVec7,
        delVec7[0],
        `  - ${emp.employee_name || "Employee"} (${Math.round(delFrac * 100)}% delivery): £${delVec7[0].toFixed(2)} ${labelDetail}`
      );
      addToSalaryBucket_(
        targetBuckets,
        "non_delivery",
        ym,
        nonDelVec7,
        nonDelVec7[0],
        `  - ${emp.employee_name || "Employee"} (${Math.round((1 - delFrac) * 100)}% non-delivery): £${nonDelVec7[0].toFixed(2)} ${labelDetail}`
      );
    }
  };

  const payoutBucketTotals = {
    delivery: new Map(), // ym -> { vals7: [...], totalCommission, lines: [] }
    non_delivery: new Map(),
  };

  for (const [empKey, ymMap] of targetByEmpYm.entries()) {
    const emp = regularById.get(empKey);
    if (!emp) continue;
    const forecastMap = isEmployeeForecastOverrideMap(emp.raw_scalars);
    const hasStudentLoan = String(emp.student_loan_plan ?? "").trim().toLowerCase() === "yes";
    const hasPension = String(emp.pension_pct ?? "").trim().toLowerCase() !== "no";

    for (const [ym, empBucket] of ymMap.entries()) {
      const commAmt = round2(empBucket.total);
      if (Math.abs(commAmt) < 0.005) continue;

      // Skip if actual payroll has already been imported for this employee in `ym` (never double-count payslips)
      if (hasEmployeeActualPayrollForYm_(emp, ym)) continue;

      const mInfo = fyCalendar?.monthByYm?.get(ym) || buildMonthMetaFromYm(ym);
      const ukTaxYearCode = mInfo?.ukTaxYearCode || ukTaxYearCodeForYm(ym);
      const baseSalary =
        forecastMap[ym]?.salary !== undefined && forecastMap[ym]?.salary !== null
          ? round2(toNum(forecastMap[ym].salary, 0))
          : mInfo
            ? resolveEmployeeMonthlyBaseSalaryForecast(emp, mInfo)
            : 0;

      const baseTax = computePayrollTaxesForMonthlySalary(
        baseSalary,
        { hasStudentLoan, hasPension },
        tenantKeyInfo?.payroll_tax_tables || {},
        ukTaxYearCode
      );
      const combTax = computePayrollTaxesForMonthlySalary(
        Math.max(0, round2(baseSalary + commAmt)),
        { hasStudentLoan, hasPension },
        tenantKeyInfo?.payroll_tax_tables || {},
        ukTaxYearCode
      );
      const delta7 = SALARIES_SUBCOL_KEYS.map((k, idx) =>
        idx === 0 ? commAmt : round2(Math.max(0, round2(combTax[k] || 0) - round2(baseTax[k] || 0)))
      );

      splitEmployeeVecToBuckets_(
        payoutBucketTotals,
        emp,
        ym,
        delta7,
        `on £${baseSalary.toFixed(2)} base (${empBucket.items.join("; ")})`
      );
    }
  }

  // Reconstruct actual settled split totals per bucket & month from regular employees' `_payrollCommissionSplitByYm`
  const actualSplitByBucketYm = { delivery: new Map(), non_delivery: new Map() };
  const settledInstVec7ById = new Map();
  const instByIdAll = new Map((instalments || []).filter((i) => i?.id).map((i) => [String(i.id), i]));

  for (const emp of regularEmployees) {
    const splitMap = readPayrollSplitByYmMap(emp.raw_scalars);
    const delFrac = Math.max(0, Math.min(1, toNum(emp.delivery_pct, 0)));
    for (const [splitYm, rec] of Object.entries(splitMap)) {
      const d7 = Array.isArray(rec?.delta7) ? rec.delta7.map((v) => round2(toNum(v, 0))) : [0, 0, 0, 0, 0, 0, 0];
      while (d7.length < 7) d7.push(0);
      if (d7[0] <= 0 && !d7.some((v) => Math.abs(v) >= 0.005)) continue;

      // Aggregate settled splits per (bucket, splitYm)
      if (delFrac >= 0.9999) {
        const cur = actualSplitByBucketYm.delivery.get(splitYm) || [0, 0, 0, 0, 0, 0, 0];
        actualSplitByBucketYm.delivery.set(splitYm, cur.map((v, k) => round2(v + d7[k])));
      } else if (delFrac <= 0.0001) {
        const cur = actualSplitByBucketYm.non_delivery.get(splitYm) || [0, 0, 0, 0, 0, 0, 0];
        actualSplitByBucketYm.non_delivery.set(splitYm, cur.map((v, k) => round2(v + d7[k])));
      } else {
        const del7 = d7.map((v) => round2(v * delFrac));
        const nonDel7 = d7.map((v, k) => round2(v - del7[k]));
        const curD = actualSplitByBucketYm.delivery.get(splitYm) || [0, 0, 0, 0, 0, 0, 0];
        actualSplitByBucketYm.delivery.set(splitYm, curD.map((v, k) => round2(v + del7[k])));
        const curN = actualSplitByBucketYm.non_delivery.get(splitYm) || [0, 0, 0, 0, 0, 0, 0];
        actualSplitByBucketYm.non_delivery.set(splitYm, curN.map((v, k) => round2(v + nonDel7[k])));
      }

      // Attribute settled `delta7` back to individual instalments for tax true-up across job duration
      const splitInsts = (rec.instalmentIds || [])
        .map((iid) => instByIdAll.get(String(iid)))
        .filter((i) => i && i.status !== "cancelled" && round2(toNum(i.effective_amount, 0)) > 0);
      if (splitInsts.length > 0) {
        const weights = splitInsts.map((i) => round2(toNum(i.effective_amount, 0)));
        const colAllocs = [];
        for (let k = 0; k < 7; k++) {
          colAllocs.push(allocatePenniesProportionally(d7[k], weights));
        }
        splitInsts.forEach((sInst, idx) => {
          settledInstVec7ById.set(
            String(sInst.id),
            [0, 1, 2, 3, 4, 5, 6].map((k) => colAllocs[k][idx] || 0)
          );
        });
      }
    }
  }

  let bucketTotals = payoutBucketTotals;
  if (isJobDurationMode) {
    bucketTotals = { delivery: new Map(), non_delivery: new Map() };
    const unsettledByEmpYm = new Map();
    const instByCommId = new Map();
    for (const inst of instalments || []) {
      if (!inst || inst.status === "cancelled") continue;
      if (!instByCommId.has(inst.commission_id)) instByCommId.set(inst.commission_id, []);
      instByCommId.get(inst.commission_id).push(inst);
    }

    const empAgreements = (agreements && agreements.length > 0 ? agreements : [...agreementsById.values()]).filter(
      (a) => a && a.payee_type === "employee" && a.employee_id
    );

    for (const agr of empAgreements) {
      const emp = regularById.get(String(agr.employee_id));
      if (!emp) continue;
      const agrInsts = (instByCommId.get(agr.id) || []).filter((i) => Math.abs(round2(toNum(i.effective_amount, 0))) >= 0.005);
      if (agrInsts.length === 0) continue;

      const job = agr.job_id ? jobsById.get(agr.job_id) || null : null;
      const series = agr.retainer_series_id
        ? seriesById.get(agr.retainer_series_id) || null
        : job?.retainer_series_id
          ? seriesById.get(job.retainer_series_id) || null
          : null;
      const retainerPeriods = series ? periodsBySeriesId.get(series.id) || [] : [];
      const seriesJobs = series ? jobsBySeriesId.get(series.id) || [] : [];

      const spreadRes = computeAgreementJobDurationPnlSpread({
        agreement: agr,
        instalments: agrInsts,
        job,
        retainerSeries: series,
        retainerPeriods,
        seriesJobs,
        tenantKeyInfo,
        todayYmd: resolvedTodayYmd,
      });
      if (spreadRes.byYm.size === 0) continue;

      const spreadYms = [...spreadRes.byYm.keys()].sort();
      const spreadWeights = spreadYms.map((ym) => Math.max(0, round2(spreadRes.byYm.get(ym) || 0)));
      const weightSum = spreadWeights.reduce((s, w) => s + w, 0);
      if (weightSum <= 0) continue;

      const settledSum7 = [0, 0, 0, 0, 0, 0, 0];
      let unsettledGross = 0;
      for (const inst of agrInsts) {
        const sVec = settledInstVec7ById.get(String(inst.id)) || null;
        if (sVec) {
          for (let k = 0; k < 7; k++) settledSum7[k] = round2(settledSum7[k] + sVec[k]);
        } else {
          // Never double-count commission instalments whose payout month already has actual
          // imported payroll on this employee (payslip already reflects the commission payout).
          const instPayoutYm =
            inst.status === "paid" && ISO_YM_RE.test(String(inst.paid_month_ym || "").trim())
              ? String(inst.paid_month_ym).trim()
              : String(inst.scheduled_ym || "").trim();
          if (ISO_YM_RE.test(instPayoutYm) && hasEmployeeActualPayrollForYm_(emp, instPayoutYm)) {
            continue;
          }
          unsettledGross = round2(unsettledGross + round2(toNum(inst.effective_amount, 0)));
        }
      }

      const jobTag = job ? [job.customer_name, job.job_name].filter(Boolean).join(" - ") : "Commission";

      // Settled portion: spread exact settled payroll 7-col vector across job duration (true-up)
      if (settledSum7[0] > 0 || settledSum7.some((v) => Math.abs(v) >= 0.005)) {
        const settledColAllocs = [0, 1, 2, 3, 4, 5, 6].map((k) =>
          allocatePenniesProportionally(settledSum7[k], spreadWeights)
        );
        spreadYms.forEach((ym, idx) => {
          const slice7 = [0, 1, 2, 3, 4, 5, 6].map((k) => settledColAllocs[k][idx] || 0);
          splitEmployeeVecToBuckets_(
            bucketTotals,
            emp,
            ym,
            slice7,
            `(${jobTag}, job-duration spread, payroll true-up)`
          );
        });
      }

      // Unsettled portion: allocate gross proportionally across job duration & compute marginal tax per month
      if (Math.abs(unsettledGross) >= 0.005) {
        const empKey = String(emp.id);
        if (!unsettledByEmpYm.has(empKey)) unsettledByEmpYm.set(empKey, new Map());
        const empUnsettledMap = unsettledByEmpYm.get(empKey);
        const grossAllocs = allocatePenniesProportionally(unsettledGross, spreadWeights);
        spreadYms.forEach((ym, idx) => {
          const sliceAmt = round2(grossAllocs[idx] || 0);
          if (Math.abs(sliceAmt) < 0.005) return;
          if (!empUnsettledMap.has(ym)) empUnsettledMap.set(ym, { total: 0, items: [] });
          const rec = empUnsettledMap.get(ym);
          rec.total = round2(rec.total + sliceAmt);
          rec.items.push(`£${sliceAmt.toFixed(2)} ${jobTag} (job-duration spread)`);
        });
      }
    }

    for (const [empKey, ymMap] of unsettledByEmpYm.entries()) {
      const emp = regularById.get(empKey);
      if (!emp) continue;
      const forecastMap = isEmployeeForecastOverrideMap(emp.raw_scalars);
      const hasStudentLoan = String(emp.student_loan_plan ?? "").trim().toLowerCase() === "yes";
      const hasPension = String(emp.pension_pct ?? "").trim().toLowerCase() !== "no";

      for (const [ym, empBucket] of ymMap.entries()) {
        const commAmt = round2(empBucket.total);
        if (Math.abs(commAmt) < 0.005) continue;
        const mInfo = fyCalendar?.monthByYm?.get(ym) || buildMonthMetaFromYm(ym);
        const ukTaxYearCode = mInfo?.ukTaxYearCode || ukTaxYearCodeForYm(ym);
        const baseSalary =
          forecastMap[ym]?.salary !== undefined && forecastMap[ym]?.salary !== null
            ? round2(toNum(forecastMap[ym].salary, 0))
            : mInfo
              ? resolveEmployeeMonthlyBaseSalaryForecast(emp, mInfo)
              : 0;
        const baseTax = computePayrollTaxesForMonthlySalary(
          baseSalary,
          { hasStudentLoan, hasPension },
          tenantKeyInfo?.payroll_tax_tables || {},
          ukTaxYearCode
        );
        const combTax = computePayrollTaxesForMonthlySalary(
          Math.max(0, round2(baseSalary + commAmt)),
          { hasStudentLoan, hasPension },
          tenantKeyInfo?.payroll_tax_tables || {},
          ukTaxYearCode
        );
        const delta7 = SALARIES_SUBCOL_KEYS.map((k, idx) =>
          idx === 0 ? commAmt : round2(Math.max(0, round2(combTax[k] || 0) - round2(baseTax[k] || 0)))
        );
        splitEmployeeVecToBuckets_(
          bucketTotals,
          emp,
          ym,
          delta7,
          `on £${baseSalary.toFixed(2)} base (${empBucket.items.join("; ")})`
        );
      }
    }
  }

  // Step 4: Upsert / update / clean up dedicated system commission rows in `pulse_employees`
  const sysRowByBucket = { delivery: null, non_delivery: null };
  for (const sr of systemRows) {
    const b = getSystemCommissionBucket(sr);
    if (!sysRowByBucket[b]) sysRowByBucket[b] = sr;
  }

  for (const bucketKey of ["delivery", "non_delivery"]) {
    const desiredByYm = bucketTotals[bucketKey];
    let sysRow = sysRowByBucket[bucketKey];
    const actualByYm = readCommissionActualByYmMap(sysRow?.raw_scalars);
    const hasDesired = desiredByYm.size > 0;
    const hasActuals = Object.keys(actualByYm).length > 0;

    if (!sysRow && !hasDesired) continue;

    if (sysRow && !hasDesired && !hasActuals) {
      const { error: delSysErr } = await supabase
        .from("pulse_employees")
        .delete()
        .eq("client_id", clientId)
        .eq("id", sysRow.id);
      if (delSysErr) throw new Error(`Failed removing unused commission row: ${delSysErr.message}`);
      const sysIdx = Array.isArray(employees) ? employees.findIndex((e) => e?.id === sysRow.id) : -1;
      if (sysIdx !== -1) employees.splice(sysIdx, 1);
      sysRowByBucket[bucketKey] = null;
      employeesChanged = true;
      continue;
    }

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
      const delPctVal = bucketKey === "delivery" ? 1 : 0;
      const fyStart = tenantKeyInfo?.fy_start_date ? String(tenantKeyInfo.fy_start_date).trim() : "";
      const initRawScalars = {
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
      };
      const maxSort = (employees || []).reduce((m, e) => Math.max(m, Number(e?.sort_order) || 0), 0);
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
          delivery_pct: delPctVal,
          student_loan_plan: "No",
          pension_pct: "No",
          monthly_overrides: {},
          monthly_forecasts: {},
          monthly_effective: {},
          monthly_ym_overrides: {},
          monthly_ym_forecasts: {},
          monthly_ym_effective: {},
          raw_scalars: initRawScalars,
          custom_formulas: {},
          cell_notes: {},
          field_formulas: {},
          field_notes: {},
        })
        .select("*")
        .single();
      if (insSysErr) throw new Error(`Failed creating dedicated employee commissions row: ${insSysErr.message}`);
      sysRow = insertedSys;
      if (Array.isArray(employees)) employees.push(sysRow);
      employeesChanged = true;
    }

    const rawScalars = sysRow.raw_scalars && typeof sysRow.raw_scalars === "object" ? { ...sysRow.raw_scalars } : {};
    rawScalars._isSystemCommissionRow = true;
    rawScalars._commissionDeliveryBucket = bucketKey;
    const prevCommMap = readCommissionForecastByYmMap(rawScalars);
    const forecastMap = isEmployeeForecastOverrideMap(rawScalars);
    const monthlyYmOverrides =
      sysRow.monthly_ym_overrides && typeof sysRow.monthly_ym_overrides === "object"
        ? { ...sysRow.monthly_ym_overrides }
        : {};
    const colOverrides =
      sysRow.monthly_overrides && typeof sysRow.monthly_overrides === "object" ? { ...sysRow.monthly_overrides } : {};
    const fieldNotes = sysRow.field_notes && typeof sysRow.field_notes === "object" ? { ...sysRow.field_notes } : {};
    const cellNotes = sysRow.cell_notes && typeof sysRow.cell_notes === "object" ? { ...sysRow.cell_notes } : {};

    const touchedYms = new Set([
      ...desiredByYm.keys(),
      ...Object.keys(prevCommMap),
      ...Object.keys(forecastMap),
      ...Object.keys(actualByYm),
    ]);
    let sysChanged = false;

    // Preserve pre-phasing settled vals7 in `_actualCommissionByYm` so toggling back to payout_month is lossless
    if (!rawScalars._commissionPhasingActive) {
      for (const [actYm, actRec] of Object.entries(actualByYm)) {
        if (actRec && typeof actRec === "object" && !Array.isArray(actRec.vals7)) {
          const fromSplit = actualSplitByBucketYm[bucketKey].get(actYm) || null;
          const fromRow = SALARIES_SUBCOL_KEYS.map((sub) => round2(toNum(monthlyYmOverrides[`${actYm}:${sub}`], 0)));
          const vals7 = fromSplit || fromRow;
          actualByYm[actYm] = { ...actRec, vals7 };
          if (isJobDurationMode) sysChanged = true;
        }
      }
    }
    if (isJobDurationMode) {
      if (!rawScalars._commissionPhasingActive) sysChanged = true;
      rawScalars._commissionPhasingActive = true;
    } else if (rawScalars._commissionPhasingActive) {
      delete rawScalars._commissionPhasingActive;
      sysChanged = true;
    }

    for (const ym of [...touchedYms].sort()) {
      // In payout_month mode, never overwrite actual commission values settled by Payroll Import
      // (and restore them cleanly if switching back from job_duration phasing mode).
      if (!isJobDurationMode && actualByYm[ym]) {
        const settledVals7 =
          actualSplitByBucketYm[bucketKey].get(ym) ||
          (Array.isArray(actualByYm[ym]?.vals7) ? actualByYm[ym].vals7 : null);
        const startColIdx = salLookup?.baseYmToCol?.get(ym);
        if (settledVals7) {
          let needsRestore = false;
          for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
            const subKey = SALARIES_SUBCOL_KEYS[k];
            if (round2(toNum(monthlyYmOverrides[`${ym}:${subKey}`], NaN)) !== round2(settledVals7[k])) {
              monthlyYmOverrides[`${ym}:${subKey}`] = round2(settledVals7[k]);
              if (Number.isInteger(startColIdx) && startColIdx >= 11) {
                colOverrides[String(startColIdx + k)] = round2(settledVals7[k]);
              }
              needsRestore = true;
            }
          }
          if (needsRestore) sysChanged = true;
        }
        if (prevCommMap[ym]) {
          delete prevCommMap[ym];
          sysChanged = true;
        }
        if (forecastMap[ym]) {
          delete forecastMap[ym];
          sysChanged = true;
        }
        continue;
      }

      const startColIdx = salLookup?.baseYmToCol?.get(ym);
      const target = desiredByYm.get(ym) || null;
      const prevRec = prevCommMap[ym] || null;

      if (target && target.totalCommission > 0) {
        const noteText = `${COMMISSION_NOTE_MARKER} Employee commissions £${target.totalCommission.toFixed(2)}:\n${target.lines.join("\n")}`.slice(0, 3500);
        const nextNote = appendAutoCommissionSalaryNote(fieldNotes[`ym:${ym}:salary`], noteText);
        const curSal = toNum(monthlyYmOverrides[`${ym}:salary`], NaN);
        const curErNic = toNum(monthlyYmOverrides[`${ym}:er_nic`], NaN);

        if (
          prevRec &&
          round2(prevRec.commissionAmount) === round2(target.totalCommission) &&
          Number.isFinite(curSal) &&
          round2(curSal) === round2(target.vals7[0]) &&
          Number.isFinite(curErNic) &&
          round2(curErNic) === round2(target.vals7[2]) &&
          String(fieldNotes[`ym:${ym}:salary`] || "") === nextNote
        ) {
          continue;
        }

        for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
          const subKey = SALARIES_SUBCOL_KEYS[k];
          monthlyYmOverrides[`${ym}:${subKey}`] = target.vals7[k];
          if (Number.isInteger(startColIdx) && startColIdx >= 11) {
            colOverrides[String(startColIdx + k)] = target.vals7[k];
          }
        }
        fieldNotes[`ym:${ym}:salary`] = nextNote;
        if (Number.isInteger(startColIdx) && startColIdx >= 11) {
          cellNotes[String(startColIdx)] = nextNote;
        }
        forecastMap[ym] = {
          salary: target.vals7[0],
          commissionAmount: target.totalCommission,
          managedByCommissions: true,
          updatedAt: nowIso,
        };
        prevCommMap[ym] = {
          commissionAmount: target.totalCommission,
          totalCommission: target.totalCommission,
          baseSalary: 0,
          items: target.lines.map((ln) => ln.trim()),
        };
        sysChanged = true;
      } else if (
        prevRec ||
        forecastMap[ym] ||
        (isJobDurationMode &&
          actualByYm[ym] &&
          SALARIES_SUBCOL_KEYS.some((sub) => Math.abs(toNum(monthlyYmOverrides[`${ym}:${sub}`], 0)) >= 0.005))
      ) {
        for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
          delete monthlyYmOverrides[`${ym}:${SALARIES_SUBCOL_KEYS[k]}`];
          if (Number.isInteger(startColIdx) && startColIdx >= 11) {
            delete colOverrides[String(startColIdx + k)];
          }
        }
        delete forecastMap[ym];
        delete prevCommMap[ym];
        const restoredNote = stripAutoCommissionSalaryNote(fieldNotes[`ym:${ym}:salary`]);
        if (restoredNote) {
          fieldNotes[`ym:${ym}:salary`] = restoredNote;
          if (Number.isInteger(startColIdx) && startColIdx >= 11) cellNotes[String(startColIdx)] = restoredNote;
        } else {
          delete fieldNotes[`ym:${ym}:salary`];
          if (Number.isInteger(startColIdx) && startColIdx >= 11) delete cellNotes[String(startColIdx)];
        }
        sysChanged = true;
      }
    }

    if (!sysChanged) continue;

    if (Object.keys(forecastMap).length > 0) rawScalars._forecastOverrideMonths = forecastMap;
    else delete rawScalars._forecastOverrideMonths;
    if (Object.keys(prevCommMap).length > 0) rawScalars._commissionForecastByYm = prevCommMap;
    else delete rawScalars._commissionForecastByYm;
    if (Object.keys(actualByYm).length > 0) rawScalars._actualCommissionByYm = actualByYm;
    else delete rawScalars._actualCommissionByYm;

    const mergedSemFromCols = convertSalariesColMapToSemanticMap(colOverrides, salLookup);
    const nextMonthlyYmOverrides = { ...mergedSemFromCols, ...monthlyYmOverrides };
    for (const ym of touchedYms) {
      if (!desiredByYm.has(ym) && (!actualByYm[ym] || isJobDurationMode) && !forecastMap[ym]) {
        for (const sub of SALARIES_SUBCOL_KEYS) {
          if (!Object.prototype.hasOwnProperty.call(monthlyYmOverrides, `${ym}:${sub}`)) {
            delete nextMonthlyYmOverrides[`${ym}:${sub}`];
          }
        }
      }
    }
    const nextMonthlyOverrides = {
      ...colOverrides,
      ...convertSalariesSemanticMapToColMap(nextMonthlyYmOverrides, salLookup),
    };

    const { error: sysUpdErr } = await supabase
      .from("pulse_employees")
      .update({
        monthly_ym_overrides: nextMonthlyYmOverrides,
        monthly_overrides: nextMonthlyOverrides,
        raw_scalars: rawScalars,
        field_notes: fieldNotes,
        cell_notes: cellNotes,
      })
      .eq("client_id", clientId)
      .eq("id", sysRow.id);
    if (sysUpdErr) throw new Error(`Failed updating dedicated employee commissions row: ${sysUpdErr.message}`);
    sysRow.monthly_ym_overrides = nextMonthlyYmOverrides;
    sysRow.monthly_overrides = nextMonthlyOverrides;
    sysRow.raw_scalars = rawScalars;
    sysRow.field_notes = fieldNotes;
    sysRow.cell_notes = cellNotes;
    sysRowByBucket[bucketKey] = sysRow;
    employeesChanged = true;
  }

  // Build simulated system rows for both `job_duration` and `payout_month` so `syncCommissionCashAdjustments_`
  // can compute exact Salary Cash Row 9 offsets (Net Pay, HMRC M+1, Pension, EA) via `computeSalariesRollups`.
  const buildSimulatedSysRow_ = (bucketKey, sourceBucketMap, actualMapForBucket) => {
    const baseRow = sysRowByBucket[bucketKey];
    const ymOv = {};
    const allSimYms = new Set([...sourceBucketMap.keys(), ...actualMapForBucket.keys()]);
    for (const ym of allSimYms) {
      const vals7 = actualMapForBucket.get(ym) || sourceBucketMap.get(ym)?.vals7 || null;
      if (!vals7) continue;
      for (let k = 0; k < SALARIES_SUBCOL_KEYS.length; k++) {
        ymOv[`${ym}:${SALARIES_SUBCOL_KEYS[k]}`] = round2(toNum(vals7[k], 0));
      }
    }
    if (Object.keys(ymOv).length === 0 && !baseRow) return null;
    const colOv = convertSalariesSemanticMapToColMap(ymOv, salLookup);
    return {
      id: baseRow?.id || `sim-comm-${bucketKey}`,
      sheet_row_num: baseRow?.sheet_row_num ?? null,
      employee_name: baseRow?.employee_name || (bucketKey === "delivery" ? SYSTEM_COMM_ROW_DELIVERY_NAME : SYSTEM_COMM_ROW_NONDELIVERY_NAME),
      role_title: "Auto-calculated commissions",
      fte_salary: 0,
      fte: 0,
      start_date: baseRow?.start_date || (tenantKeyInfo?.fy_start_date ? String(tenantKeyInfo.fy_start_date).trim() : ""),
      end_date: "",
      delivery_pct: bucketKey === "delivery" ? 1 : 0,
      student_loan_plan: "No",
      pension_pct: "No",
      monthly_ym_overrides: ymOv,
      monthly_overrides: colOv,
      raw_scalars: { _isSystemCommissionRow: true, _commissionDeliveryBucket: bucketKey },
    };
  };

  const payoutActualMaps = {
    delivery: new Map(actualSplitByBucketYm.delivery),
    non_delivery: new Map(actualSplitByBucketYm.non_delivery),
  };
  for (const bucketKey of ["delivery", "non_delivery"]) {
    const actMeta = readCommissionActualByYmMap(sysRowByBucket[bucketKey]?.raw_scalars);
    for (const [ym, rec] of Object.entries(actMeta)) {
      if (!payoutActualMaps[bucketKey].has(ym) && Array.isArray(rec?.vals7)) {
        payoutActualMaps[bucketKey].set(ym, rec.vals7);
      }
    }
  }

  const phasedSysRowsByBucket = {
    delivery: isJobDurationMode ? buildSimulatedSysRow_("delivery", bucketTotals.delivery, new Map()) : null,
    non_delivery: isJobDurationMode ? buildSimulatedSysRow_("non_delivery", bucketTotals.non_delivery, new Map()) : null,
  };
  const payoutSysRowsByBucket = {
    delivery: isJobDurationMode
      ? buildSimulatedSysRow_("delivery", payoutBucketTotals.delivery, payoutActualMaps.delivery)
      : sysRowByBucket.delivery,
    non_delivery: isJobDurationMode
      ? buildSimulatedSysRow_("non_delivery", payoutBucketTotals.non_delivery, payoutActualMaps.non_delivery)
      : sysRowByBucket.non_delivery,
  };

  return { employeesChanged, phasedSysRowsByBucket, payoutSysRowsByBucket };
}

async function projectExternalCommissionsToExpenses_({
  supabase,
  clientId,
  clientName,
  outgoingItems,
  contractorEntries,
  instalments,
  agreementsById,
  jobsById,
  ymLookups,
  closedActualYms = new Set(),
  todayYmd = "",
}) {
  const outLookup = ymLookups?.Outgoings || { ymToCol: new Map(), colToYm: new Map() };
  const ymToCol = outLookup?.ymToCol instanceof Map ? outLookup.ymToCol : new Map();
  const outById = new Map((outgoingItems || []).map((it) => [String(it.id), it]));
  const firstOpenForecastYm = resolveFirstOpenForecastYm(closedActualYms);
  const resolvedTodayYmd = /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) ? todayYmd : getTodayLondonYmd();
  void resolvedTodayYmd;

  // Group active external commission instalments by (outgoing_item_id, projectedYm)
  const targetByItemYm = new Map();
  for (const inst of instalments || []) {
    if (!inst || inst.status === "cancelled") continue;
    const amt = round2(toNum(inst.effective_amount, 0));
    if (Math.abs(amt) < 0.005) continue;
    const agr = agreementsById.get(inst.commission_id);
    if (!agr || agr.payee_type !== "contractor" || !agr.outgoing_item_id) continue;
    const item = outById.get(String(agr.outgoing_item_id)) || null;
    if (!item) continue;

    const isExpenseRow =
      item.section === "expense" ||
      (Number(item.sheet_row_num) >= 126 && Number(item.sheet_row_num) <= 223);

    // For legacy contractor rows (`section === 'contractor'`), skip bills already synced via accounting_direct_costs
    if (!isExpenseRow && inst.accounting_direct_cost_id) continue;

    const scheduledYm = String(inst.scheduled_ym || "").trim();
    if (!ISO_YM_RE.test(scheduledYm)) continue;

    let projectedYm = scheduledYm;
    let isCarryForward = false;

    if (isExpenseRow && closedActualYms.has(scheduledYm)) {
      // Closed actuals month: never double-count invoiced/paid bills, and roll unbilled payables into first open forecast month
      if (inst.status === "invoiced" || inst.status === "paid") continue;
      if (!firstOpenForecastYm) continue;
      projectedYm = firstOpenForecastYm;
      isCarryForward = true;
    }

    const itemKey = String(agr.outgoing_item_id);
    if (!targetByItemYm.has(itemKey)) targetByItemYm.set(itemKey, new Map());
    const ymMap = targetByItemYm.get(itemKey);
    if (!ymMap.has(projectedYm)) ymMap.set(projectedYm, []);
    ymMap.get(projectedYm).push({ inst, agr, isCarryForward, origYm: scheduledYm });
  }

  // Group existing contractor entries by (outgoing_item_id, ym) so legacy blocks can be cleaned/maintained cleanly
  const entriesByItemYm = new Map();
  const orphanManagedEntryIds = [];
  for (const e of contractorEntries || []) {
    if (!e?.outgoing_item_id) continue;
    const targetItem = outById.get(String(e.outgoing_item_id)) || null;
    const isExp =
      targetItem &&
      (targetItem.section === "expense" ||
        (Number(targetItem.sheet_row_num) >= 126 && Number(targetItem.sheet_row_num) <= 223));
    if (isExp && (e.managed_by_commissions || String(e.external_app_id || "").startsWith("PLACE-COMM-"))) {
      if (e.id) orphanManagedEntryIds.push(e.id);
      continue;
    }
    let ym = String(e.period_ym || "").trim();
    const ceColIdx = toNonNegativeColIdx(e.sheet_col_idx);
    if (!ISO_YM_RE.test(ym) && ceColIdx !== null && outLookup?.colToYm instanceof Map) {
      ym = outLookup.colToYm.get(ceColIdx) || "";
    }
    if (!ISO_YM_RE.test(ym)) continue;
    const key = `${e.outgoing_item_id}\0${ym}`;
    if (!entriesByItemYm.has(key)) entriesByItemYm.set(key, []);
    entriesByItemYm.get(key).push(e);
  }

  let outgoingsChanged = false;
  if (orphanManagedEntryIds.length > 0) {
    for (let i = 0; i < orphanManagedEntryIds.length; i += 200) {
      const { error: delOrphanErr } = await supabase
        .from("pulse_contractor_entries")
        .delete()
        .eq("client_id", clientId)
        .in("id", orphanManagedEntryIds.slice(i, i + 200));
      if (delOrphanErr) throw new Error(`Failed deleting orphan managed contractor entries: ${delOrphanErr.message}`);
    }
    outgoingsChanged = true;
  }

  const openProjectedByItemId = new Map();
  for (const [itemKey, ymMap] of targetByItemYm.entries()) {
    const outMap = new Map();
    for (const [ym, wraps] of ymMap.entries()) {
      const s = round2(wraps.reduce((acc, w) => acc + toNum(w.inst.effective_amount, 0), 0));
      if (s > 0) outMap.set(ym, s);
    }
    if (outMap.size > 0) openProjectedByItemId.set(itemKey, outMap);
  }

  const candidateItems = (outgoingItems || []).filter(
    (it) =>
      it &&
      !isAnySystemCommissionExpenseRow_(it) &&
      (it.section === "expense" ||
        it.section === "contractor" ||
        (Number(it.sheet_row_num) >= 13 && Number(it.sheet_row_num) <= 223))
  );

  for (const item of candidateItems) {
    if (!item?.id) continue;
    const itemTargetMap = targetByItemYm.get(String(item.id)) || new Map();
    const rawScalars = item.raw_scalars && typeof item.raw_scalars === "object" ? { ...item.raw_scalars } : {};
    const prevProjectedMap = readCommissionProjectedByYmMap(rawScalars);

    const touchedYms = new Set([...itemTargetMap.keys(), ...Object.keys(prevProjectedMap)]);
    if (touchedYms.size === 0) continue;

    const isExpenseRow =
      item.section === "expense" ||
      (Number(item.sheet_row_num) >= 126 && Number(item.sheet_row_num) <= 223);

    const monthlyYmAmounts =
      item.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? { ...item.monthly_ym_amounts } : {};
    const colMap = convertYmMapToColMap(monthlyYmAmounts, ymToCol);
    const monthlyAmounts = {
      ...(item.monthly_amounts && typeof item.monthly_amounts === "object" ? item.monthly_amounts : {}),
      ...colMap,
    };
    const fieldNotes = item.field_notes && typeof item.field_notes === "object" ? { ...item.field_notes } : {};
    const cellNotes = item.cell_notes && typeof item.cell_notes === "object" ? { ...item.cell_notes } : {};
    const customFormulas =
      item.custom_formulas && typeof item.custom_formulas === "object" && !Array.isArray(item.custom_formulas)
        ? { ...item.custom_formulas }
        : {};
    const fieldFormulas =
      item.field_formulas && typeof item.field_formulas === "object" && !Array.isArray(item.field_formulas)
        ? { ...item.field_formulas }
        : {};
    const formulaOverridesToRecord = {};
    const sheetRowNum = Number(item.sheet_row_num);
    const nowIso = new Date().toISOString();

    const clearOpenMonthFormula_ = (ymKey, colIdxVal) => {
      let cleared = false;
      const colKeyStr = Number.isInteger(colIdxVal) ? String(colIdxVal) : "";
      const candidates = [
        fieldFormulas[`ym:${ymKey}`],
        fieldFormulas[ymKey],
        colKeyStr ? customFormulas[colKeyStr] : undefined,
      ];
      const existingFormula = candidates.find((v) => typeof v === "string" && v.trim() !== "");
      if (Object.prototype.hasOwnProperty.call(fieldFormulas, `ym:${ymKey}`)) {
        delete fieldFormulas[`ym:${ymKey}`];
        cleared = true;
      }
      if (Object.prototype.hasOwnProperty.call(fieldFormulas, ymKey)) {
        delete fieldFormulas[ymKey];
        cleared = true;
      }
      if (colKeyStr && Object.prototype.hasOwnProperty.call(customFormulas, colKeyStr)) {
        delete customFormulas[colKeyStr];
        cleared = true;
      }
      if (
        cleared &&
        existingFormula &&
        Number.isInteger(sheetRowNum) &&
        sheetRowNum >= 2 &&
        Number.isInteger(colIdxVal) &&
        colIdxVal >= 0
      ) {
        formulaOverridesToRecord[`${sheetRowNum - 1}:${colIdxVal}`] = {
          formula: existingFormula.trim(),
          overriddenAt: nowIso,
        };
      }
      return cleared;
    };

    let itemChanged = false;
    const entryIdsToDelete = [];
    const entryRowsToInsert = [];

    if (isExpenseRow && rawScalars._commissionExclusiveRow) {
      const colToYm = outLookup?.colToYm instanceof Map ? outLookup.colToYm : new Map();
      const extraFormulaYms = new Set();
      for (const k of Object.keys(fieldFormulas)) {
        const cleanYm = k.startsWith("ym:") ? k.slice(3) : k;
        if (ISO_YM_RE.test(cleanYm) && !closedActualYms.has(cleanYm)) {
          extraFormulaYms.add(cleanYm);
        }
      }
      for (const cKey of Object.keys(customFormulas)) {
        const cNum = Number(cKey);
        const mappedYm = Number.isInteger(cNum) ? colToYm.get(cNum) || "" : "";
        if (ISO_YM_RE.test(mappedYm) && !closedActualYms.has(mappedYm)) {
          extraFormulaYms.add(mappedYm);
        }
      }
      for (const fYm of extraFormulaYms) {
        const fCol = ymToCol.get(fYm);
        if (clearOpenMonthFormula_(fYm, fCol)) {
          itemChanged = true;
        }
      }
    }

    for (const ym of [...touchedYms].sort()) {
      const targetWraps = (itemTargetMap.get(ym) || []).sort(
        (a, b) => (Number(a.inst.instalment_index) || 0) - (Number(b.inst.instalment_index) || 0)
      );
      const colIdx = ymToCol.get(ym);

      if (isExpenseRow) {
        // Closed actuals months MUST NEVER be overwritten on Outgoings -> Expenses rows!
        if (closedActualYms.has(ym)) {
          if (Object.prototype.hasOwnProperty.call(prevProjectedMap, ym)) {
            delete prevProjectedMap[ym];
            const prevNote = String(
              fieldNotes[`ym:${ym}`] || (Number.isInteger(colIdx) ? cellNotes[String(colIdx)] : "") || ""
            );
            const strippedNote = stripAutoCommissionSalaryNote(prevNote);
            if (strippedNote !== prevNote.trim()) {
              if (strippedNote) {
                fieldNotes[`ym:${ym}`] = strippedNote;
                if (Number.isInteger(colIdx)) cellNotes[String(colIdx)] = strippedNote;
              } else {
                delete fieldNotes[`ym:${ym}`];
                if (Number.isInteger(colIdx)) delete cellNotes[String(colIdx)];
              }
            }
            itemChanged = true;
          }
          continue;
        }

        const newCommSum = round2(targetWraps.reduce((acc, w) => acc + toNum(w.inst.effective_amount, 0), 0));
        const prevCommSum = round2(prevProjectedMap[ym] || 0);
        const clearedCellFormula =
          rawScalars._commissionExclusiveRow || newCommSum > 0 || prevCommSum > 0
            ? clearOpenMonthFormula_(ym, colIdx)
            : false;
        const existingRawCell =
          Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)
            ? monthlyYmAmounts[ym]
            : Number.isInteger(colIdx)
              ? monthlyAmounts[String(colIdx)]
              : undefined;
        const curTotal = toNum(existingRawCell, 0);
        const nonCommBase = rawScalars._commissionExclusiveRow
          ? 0
          : round2(Math.max(0, curTotal - prevCommSum));
        const nextTotal = round2(nonCommBase + newCommSum);

        let nextNote = stripAutoCommissionSalaryNote(
          fieldNotes[`ym:${ym}`] || (Number.isInteger(colIdx) ? cellNotes[String(colIdx)] : "") || ""
        );
        if (newCommSum > 0) {
          const detailLines = targetWraps.map((w) => {
            const { inst, agr, isCarryForward, origYm } = w;
            const job = inst.job_id ? jobsById.get(inst.job_id) : null;
            const jobTag = job ? [job.customer_name, job.job_name].filter(Boolean).join(" · ") : (inst.description || "Commission");
            const payee = agr.payee_display_name || "External payee";
            const stTag =
              inst.status === "paid"
                ? ` [Paid${inst.external_bill_id ? ` ${inst.external_bill_id}` : ""}]`
                : inst.status === "invoiced"
                  ? ` [Bill ${inst.external_bill_id || "received"}]`
                  : inst.status === "payable"
                    ? " [Payable]"
                    : inst.status === "pipeline"
                      ? ` [Pipeline ${Math.round(toNum(inst.likelihood_pct, 1) * 100)}%]`
                      : "";
            const cfTag = isCarryForward ? ` (unbilled carry-forward from ${origYm})` : "";
            return `  - ${payee} — ${jobTag}${cfTag}: £${round2(inst.effective_amount).toFixed(2)}${stTag}`;
          });
          const commNoteBlock = `${COMMISSION_NOTE_MARKER} £${newCommSum.toFixed(2)} total:\n${detailLines.join("\n")}`.slice(0, 3500);
          nextNote = nextNote ? `${nextNote}\n${commNoteBlock}` : commNoteBlock;
        }

        const prevNoteStr = String(
          fieldNotes[`ym:${ym}`] || (Number.isInteger(colIdx) ? cellNotes[String(colIdx)] : "") || ""
        ).trim();
        const amtChanged =
          round2(curTotal) !== nextTotal || round2(prevCommSum) !== newCommSum || (newCommSum === 0 && prevCommSum > 0);
        const noteChanged = prevNoteStr !== nextNote.trim();

        if (!amtChanged && !noteChanged && !clearedCellFormula) continue;

        if (nextTotal > 0 || nonCommBase > 0) {
          monthlyYmAmounts[ym] = nextTotal;
          if (Number.isInteger(colIdx)) monthlyAmounts[String(colIdx)] = nextTotal;
        } else {
          delete monthlyYmAmounts[ym];
          if (Number.isInteger(colIdx)) delete monthlyAmounts[String(colIdx)];
        }

        if (newCommSum > 0) prevProjectedMap[ym] = newCommSum;
        else delete prevProjectedMap[ym];

        if (nextNote) {
          fieldNotes[`ym:${ym}`] = nextNote;
          if (Number.isInteger(colIdx)) cellNotes[String(colIdx)] = nextNote;
        } else {
          delete fieldNotes[`ym:${ym}`];
          if (Number.isInteger(colIdx)) delete cellNotes[String(colIdx)];
        }
        itemChanged = true;
        continue;
      }

      // Legacy contractor-section path (kept backwards-compatible for existing contractor rows & cleanups)
      const targetInsts = targetWraps.map((w) => w.inst);
      const newCommSum = round2(targetInsts.reduce((acc, i) => acc + toNum(i.effective_amount, 0), 0));
      const prevCommSum = round2(prevProjectedMap[ym] || 0);

      const existingRawCell =
        Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)
          ? monthlyYmAmounts[ym]
          : Number.isInteger(colIdx)
            ? monthlyAmounts[String(colIdx)]
            : undefined;
      const cellEntries = entriesByItemYm.get(`${item.id}\0${ym}`) || [];
      const nonCommEntries = cellEntries.filter(
        (e) =>
          !e.managed_by_commissions &&
          !String(e.external_app_id || "").startsWith("PLACE-COMM-") &&
          !String(e.external_app_id || "").startsWith("PLACE-EXP-COMMBASE-")
      );
      const realSyncedSum = round2(
        nonCommEntries
          .filter((e) => e?.external_app_id && !isPlaceholderExpense(e.external_app_id))
          .reduce((s, e) => s + Math.max(0, toNum(e.amount, 0)), 0)
      );
      const curTotal = toNum(existingRawCell, 0);
      const nonCommBase = round2(Math.max(realSyncedSum, curTotal - prevCommSum));
      const nextTotal = round2(nonCommBase + newCommSum);
      const existingManagedEntries = cellEntries.filter(
        (e) =>
          e.managed_by_commissions ||
          String(e.external_app_id || "").startsWith("PLACE-COMM-") ||
          String(e.external_app_id || "").startsWith("PLACE-EXP-COMMBASE-")
      );

      const desiredManagedBlocks = [];
      const hasNonCommStructured = nonCommEntries.some(
        (e) => String(e.external_app_id || "").trim() !== "" || String(e.raw_block || "").includes("{App ID:")
      );

      if (newCommSum > 0 && nonCommBase > 0.005 && !hasNonCommStructured) {
        const baseRec = getMonthEndYmd(ym);
        const payYmResolved =
          String(item.payment_timing || "").trim().toLowerCase() === "next"
            ? getMonthEndYmd(addMonthsToYm(ym, 1))
            : baseRec;
        const baseRecFmt = formatShortDdMmmYy(baseRec, ym);
        const basePayFmt = formatShortDdMmmYy(payYmResolved, ym);
        const baseAppId = buildPlaceCommBaseAppId(item.id, ym);
        const baseDesc = `Regular contractor forecast - ${item.name || "Contractor"}`;
        desiredManagedBlocks.push({
          commission_instalment_id: null,
          external_app_id: baseAppId,
          amount: nonCommBase,
          received_date: baseRecFmt,
          payment_date: basePayFmt,
          description: baseDesc,
          raw_block: buildCommissionOutgNotesBlock({
            appId: baseAppId,
            amount: nonCommBase,
            recDate: baseRecFmt,
            payDate: basePayFmt,
            description: baseDesc,
          }),
        });
      }

      for (const inst of targetInsts) {
        const job = inst.job_id ? jobsById.get(inst.job_id) : null;
        const jobTag = job ? [job.customer_name, job.job_name].filter(Boolean).join(" - ") : "Commission";
        const pipeTag =
          inst.status === "pipeline" ? ` [Pipeline ${Math.round(toNum(inst.likelihood_pct, 1) * 100)}%]` : "";
        const appId = buildPlaceCommAppId(inst.id);
        const recFmt = formatShortDdMmmYy(inst.trigger_date || `${ym}-01`, ym);
        const payFmt = formatShortDdMmmYy(inst.payment_date || getMonthEndYmd(ym), ym);
        const desc = `[Commission] ${jobTag}${pipeTag}`.slice(0, 220);
        const amt = round2(inst.effective_amount);
        desiredManagedBlocks.push({
          commission_instalment_id: inst.id,
          external_app_id: appId,
          amount: amt,
          received_date: recFmt,
          payment_date: payFmt,
          description: desc,
          raw_block: buildCommissionOutgNotesBlock({
            appId,
            amount: amt,
            recDate: recFmt,
            payDate: payFmt,
            description: desc,
            status: inst.status === "payable" ? "Payable" : "",
          }),
        });
      }

      const prevManagedSig = existingManagedEntries
        .sort((a, b) => (Number(a.block_order) || 0) - (Number(b.block_order) || 0))
        .map((e) => `${e.commission_instalment_id || ""}|${e.raw_block || ""}`)
        .join("\n");
      const nextManagedSig = desiredManagedBlocks
        .map((b) => `${b.commission_instalment_id || ""}|${b.raw_block || ""}`)
        .join("\n");

      const amountChanged =
        round2(curTotal) !== nextTotal || round2(prevCommSum) !== newCommSum || (newCommSum === 0 && prevCommSum > 0);
      const entriesChanged = prevManagedSig !== nextManagedSig;

      if (!amountChanged && !entriesChanged) continue;

      if (nextTotal > 0) {
        monthlyYmAmounts[ym] = nextTotal;
        if (Number.isInteger(colIdx)) monthlyAmounts[String(colIdx)] = nextTotal;
      } else if (nonCommBase === 0 && newCommSum === 0) {
        delete monthlyYmAmounts[ym];
        if (Number.isInteger(colIdx)) delete monthlyAmounts[String(colIdx)];
      } else {
        monthlyYmAmounts[ym] = nonCommBase;
        if (Number.isInteger(colIdx)) monthlyAmounts[String(colIdx)] = nonCommBase;
      }

      if (newCommSum > 0) prevProjectedMap[ym] = newCommSum;
      else delete prevProjectedMap[ym];

      for (const oldEnt of existingManagedEntries) {
        if (oldEnt?.id) entryIdsToDelete.push(oldEnt.id);
      }

      const sortedNonComm = [...nonCommEntries].sort((a, b) => (Number(a.block_order) || 0) - (Number(b.block_order) || 0));
      let nextOrder = sortedNonComm.length > 0 ? Math.max(...sortedNonComm.map((e) => Number(e.block_order) || 0)) + 1 : 0;
      const effCol = Number.isInteger(colIdx) ? colIdx : -1;
      const { fyIndex, monthIndex } = Number.isInteger(colIdx) ? parseOutgoingsFyInfo(colIdx) : { fyIndex: 1, monthIndex: 0 };

      for (const blk of desiredManagedBlocks) {
        entryRowsToInsert.push({
          client_id: clientId,
          client_name: clientName || item.client_name || "",
          outgoing_item_id: item.id,
          accounting_direct_cost_id: null,
          entry_type: "placeholder",
          sheet_row_num: item.sheet_row_num != null ? Number(item.sheet_row_num) : 0,
          sheet_col_idx: effCol,
          fy_index: fyIndex,
          month_index: monthIndex,
          period_ym: ym,
          block_order: nextOrder++,
          external_app_id: blk.external_app_id,
          amount: blk.amount,
          status: "",
          received_date: blk.received_date,
          payment_date: blk.payment_date,
          description: blk.description,
          is_placeholder: true,
          raw_block: blk.raw_block,
          custom_formula: "",
          managed_by_commissions: true,
          commission_instalment_id: blk.commission_instalment_id,
        });
      }

      const combinedNoteBlocks = [
        ...sortedNonComm.map((e) => String(e.raw_block || "").trim()).filter(Boolean),
        ...desiredManagedBlocks.map((b) => String(b.raw_block || "").trim()).filter(Boolean),
      ].join("");

      if (combinedNoteBlocks) {
        fieldNotes[`ym:${ym}`] = combinedNoteBlocks;
        if (Number.isInteger(colIdx)) cellNotes[String(colIdx)] = combinedNoteBlocks;
      } else {
        delete fieldNotes[`ym:${ym}`];
        if (Number.isInteger(colIdx)) delete cellNotes[String(colIdx)];
      }

      itemChanged = true;
    }

    if (!itemChanged) continue;

    if (entryIdsToDelete.length > 0) {
      for (let i = 0; i < entryIdsToDelete.length; i += 200) {
        const chunk = entryIdsToDelete.slice(i, i + 200);
        const { error: delErr } = await supabase
          .from("pulse_contractor_entries")
          .delete()
          .eq("client_id", clientId)
          .in("id", chunk);
        if (delErr) throw new Error(`Failed clearing obsolete commission entries: ${delErr.message}`);
      }
    }

    if (entryRowsToInsert.length > 0) {
      for (let i = 0; i < entryRowsToInsert.length; i += 200) {
        const chunk = entryRowsToInsert.slice(i, i + 200);
        const { error: insErr } = await supabase.from("pulse_contractor_entries").insert(chunk);
        if (insErr) throw new Error(`Failed inserting commission contractor entries: ${insErr.message}`);
      }
    }

    if (Object.keys(prevProjectedMap).length > 0) rawScalars._commissionProjectedByYm = prevProjectedMap;
    else delete rawScalars._commissionProjectedByYm;

    const mergedYmAmounts = { ...convertColMapToYmMap(monthlyAmounts, outLookup?.colToYm), ...monthlyYmAmounts };
    for (const ym of touchedYms) {
      if (!Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)) {
        delete mergedYmAmounts[ym];
      }
    }
    const nextMonthlyAmounts = {
      ...monthlyAmounts,
      ...convertYmMapToColMap(mergedYmAmounts, ymToCol),
    };
    for (const ym of touchedYms) {
      const c = ymToCol.get(ym);
      if (Number.isInteger(c) && !Object.prototype.hasOwnProperty.call(mergedYmAmounts, ym)) {
        delete nextMonthlyAmounts[String(c)];
      }
    }
    const nextFyTotals = computeOutgoingFyTotals_(nextMonthlyAmounts, item.fy_totals, item.sheet_row_num);

    const { error: itemUpdErr } = await supabase
      .from("pulse_outgoing_items")
      .update({
        monthly_ym_amounts: mergedYmAmounts,
        monthly_amounts: nextMonthlyAmounts,
        fy_totals: nextFyTotals,
        raw_scalars: rawScalars,
        field_notes: fieldNotes,
        cell_notes: cellNotes,
        custom_formulas: customFormulas,
        field_formulas: fieldFormulas,
      })
      .eq("client_id", clientId)
      .eq("id", item.id);

    if (itemUpdErr) throw new Error(`Failed updating commission outgoings amounts: ${itemUpdErr.message}`);
    if (Object.keys(formulaOverridesToRecord).length > 0) {
      await recordNonJobFormulaOverrides_(supabase, clientId, "Outgoings", formulaOverridesToRecord).catch(() => {});
    }
    outgoingsChanged = true;
  }

  return { contractorsChanged: outgoingsChanged, openProjectedByItemId };
}

/**
 * Synchronizes system-managed `Commission phasing` and
 * `Commission phasing (non-delivery)` Outgoings rows when
 * `clientConfig.pnlRecognitionMode === "job_duration"`.
 * Writes signed offsets across BOTH closed actual months and open forecast
 * months (`vat_applicable = "No"`, `payment_timing = "Curr"`), and deletes
 * them cleanly when switched back to `"payout_month"`.
 */
async function syncExternalCommissionPhasingRows_({
  supabase,
  clientId,
  clientName = "",
  clientConfig,
  tenantKeyInfo,
  ymLookups,
  agreements = [],
  instalments = [],
  outgoingItems = [],
  jobsById = new Map(),
  seriesById = new Map(),
  periodsBySeriesId = new Map(),
  jobsBySeriesId = new Map(),
  closedActualYms = new Set(),
  openProjectedByItemId = new Map(),
  accCostsById = new Map(),
  todayYmd = "",
}) {
  const isJobDurationMode = String(clientConfig?.pnlRecognitionMode || "job_duration") === "job_duration";
  const resolvedTodayYmd = todayYmd || getTodayLondonYmd();
  const outLookup = ymLookups?.Outgoings || { ymToCol: new Map(), colToYm: new Map() };
  const ymToCol = outLookup?.ymToCol instanceof Map ? outLookup.ymToCol : new Map();
  const outById = new Map((outgoingItems || []).filter((it) => it?.id).map((it) => [String(it.id), it]));

  const existingPhasingByBucket = { delivery: null, non_delivery: null };
  for (const it of outgoingItems || []) {
    if (!it?.id || !isSystemCommissionPhasingExpenseRow(it)) continue;
    const explicitBucket = it?.raw_scalars?._commissionPhasingBucket;
    const isNonDel =
      explicitBucket === "non_delivery" ||
      toNum(it.delivery_pct, 1) < 0.5 ||
      /non[-\s]*delivery/i.test(String(it.name || ""));
    const bKey = isNonDel ? "non_delivery" : "delivery";
    if (!existingPhasingByBucket[bKey]) existingPhasingByBucket[bKey] = it;
  }

  const externalPhasingByBucketYm = {
    delivery: new Map(),
    non_delivery: new Map(),
  };

  let phasingChanged = false;
  const desiredByBucketYm = {
    delivery: new Map(),
    non_delivery: new Map(),
  };
  const phasingByTargetByBucket = {
    delivery: null,
    non_delivery: null,
  };

  if (isJobDurationMode) {
    const spreadByBucketYm = { delivery: new Map(), non_delivery: new Map() };
    const baselineByBucketYm = { delivery: new Map(), non_delivery: new Map() };
    const spreadByBucketTargetYm = { delivery: new Map(), non_delivery: new Map() };
    const baselineByBucketTargetYm = { delivery: new Map(), non_delivery: new Map() };
    const instByCommId = new Map();
    for (const inst of instalments || []) {
      if (!inst || inst.status === "cancelled") continue;
      if (!instByCommId.has(inst.commission_id)) instByCommId.set(inst.commission_id, []);
      instByCommId.get(inst.commission_id).push(inst);
    }

    const addBucketAmt = (bucketMap, bucketKey, ym, amt) => {
      if (!ISO_YM_RE.test(String(ym || "")) || Math.abs(amt) < 0.005) return;
      const m = bucketMap[bucketKey];
      m.set(ym, round2((m.get(ym) || 0) + amt));
    };

    const addBucketTargetAmt = (bucketTargetMap, bucketKey, targetId, ym, amt) => {
      const tid = String(targetId || "").trim();
      if (!tid || !ISO_YM_RE.test(String(ym || "")) || Math.abs(amt) < 0.005) return;
      const bMap = bucketTargetMap[bucketKey];
      let tMap = bMap.get(tid);
      if (!tMap) {
        tMap = new Map();
        bMap.set(tid, tMap);
      }
      tMap.set(ym, round2((tMap.get(ym) || 0) + amt));
    };

    const splitByItemDelFrac = (bucketMap, bucketTargetMap, targetId, delFrac, ym, amt) => {
      if (Math.abs(amt) < 0.005) return;
      if (delFrac >= 0.9999) {
        addBucketAmt(bucketMap, "delivery", ym, amt);
        if (bucketTargetMap) addBucketTargetAmt(bucketTargetMap, "delivery", targetId, ym, amt);
      } else if (delFrac <= 0.0001) {
        addBucketAmt(bucketMap, "non_delivery", ym, amt);
        if (bucketTargetMap) addBucketTargetAmt(bucketTargetMap, "non_delivery", targetId, ym, amt);
      } else {
        const delPart = round2(amt * delFrac);
        const nonDelPart = round2(amt - delPart);
        addBucketAmt(bucketMap, "delivery", ym, delPart);
        addBucketAmt(bucketMap, "non_delivery", ym, nonDelPart);
        if (bucketTargetMap) {
          addBucketTargetAmt(bucketTargetMap, "delivery", targetId, ym, delPart);
          addBucketTargetAmt(bucketTargetMap, "non_delivery", targetId, ym, nonDelPart);
        }
      }
    };

    for (const agr of agreements || []) {
      if (!agr || agr.payee_type !== "contractor" || !agr.outgoing_item_id) continue;
      const item = outById.get(String(agr.outgoing_item_id)) || null;
      if (!item || isAnySystemCommissionExpenseRow_(item)) continue;
      const agrInsts = (instByCommId.get(agr.id) || []).filter((i) => Math.abs(round2(toNum(i.effective_amount, 0))) >= 0.005);
      if (agrInsts.length === 0) continue;

      const delFrac = Math.max(0, Math.min(1, toNum(item.delivery_pct, 1)));
      const isExpenseRow =
        item.section === "expense" ||
        (Number(item.sheet_row_num) >= 126 && Number(item.sheet_row_num) <= 223);
      const targetKey = isExpenseRow ? String(item.id) : "";
      const job = agr.job_id ? jobsById.get(agr.job_id) || null : null;
      const series = agr.retainer_series_id
        ? seriesById.get(agr.retainer_series_id) || null
        : job?.retainer_series_id
          ? seriesById.get(job.retainer_series_id) || null
          : null;
      const retainerPeriods = series ? periodsBySeriesId.get(series.id) || [] : [];
      const seriesJobs = series ? jobsBySeriesId.get(series.id) || [] : [];

      const spreadRes = computeAgreementJobDurationPnlSpread({
        agreement: agr,
        instalments: agrInsts,
        job,
        retainerSeries: series,
        retainerPeriods,
        seriesJobs,
        tenantKeyInfo,
        todayYmd: resolvedTodayYmd,
      });

      for (const [ym, amt] of spreadRes.byYm.entries()) {
        splitByItemDelFrac(spreadByBucketYm, isExpenseRow ? spreadByBucketTargetYm : null, targetKey, delFrac, ym, amt);
      }

      // Include closed-month (and direct-cost-linked contractor) actual bills in baseline so
      // `Commission phasing` offsets actuals cleanly in closed months and avoids spikes on late bills.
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
          splitByItemDelFrac(baselineByBucketYm, isExpenseRow ? baselineByBucketTargetYm : null, targetKey, delFrac, billYm, amt);
        }
      }
    }

    // Add open-month projected amounts written by `projectExternalCommissionsToExpenses_`
    for (const [itemKey, ymMap] of openProjectedByItemId.entries()) {
      const item = outById.get(itemKey) || null;
      if (!item || isAnySystemCommissionExpenseRow_(item)) continue;
      const delFrac = Math.max(0, Math.min(1, toNum(item.delivery_pct, 1)));
      const isExpenseRow =
        item.section === "expense" ||
        (Number(item.sheet_row_num) >= 126 && Number(item.sheet_row_num) <= 223);
      const targetKey = isExpenseRow ? String(item.id) : "";
      for (const [ym, openAmt] of ymMap.entries()) {
        splitByItemDelFrac(baselineByBucketYm, isExpenseRow ? baselineByBucketTargetYm : null, targetKey, delFrac, ym, openAmt);
      }
    }

    for (const bucketKey of ["delivery", "non_delivery"]) {
      const targetIds = Array.from(
        new Set([
          ...spreadByBucketTargetYm[bucketKey].keys(),
          ...baselineByBucketTargetYm[bucketKey].keys(),
        ])
      ).sort();
      const targetObj = {};
      for (const tid of targetIds) {
        const spMap = spreadByBucketTargetYm[bucketKey].get(tid);
        const bsMap = baselineByBucketTargetYm[bucketKey].get(tid);
        const tYms = Array.from(
          new Set([
            ...(spMap ? spMap.keys() : []),
            ...(bsMap ? bsMap.keys() : []),
          ])
        ).sort();
        const ymDiffs = {};
        for (const ym of tYms) {
          const spAmt = round2(spMap?.get(ym) || 0);
          const bsAmt = round2(bsMap?.get(ym) || 0);
          const d = round2(spAmt - bsAmt);
          if (Math.abs(d) >= 0.005) {
            ymDiffs[ym] = d;
          }
        }
        if (Object.keys(ymDiffs).length > 0) {
          targetObj[tid] = ymDiffs;
        }
      }
      phasingByTargetByBucket[bucketKey] = Object.keys(targetObj).length > 0 ? targetObj : null;

      const allYms = new Set([
        ...spreadByBucketYm[bucketKey].keys(),
        ...baselineByBucketYm[bucketKey].keys(),
      ]);
      for (const ym of [...allYms].sort()) {
        const spAmt = round2(spreadByBucketYm[bucketKey].get(ym) || 0);
        const baseAmt = round2(baselineByBucketYm[bucketKey].get(ym) || 0);
        const diff = round2(spAmt - baseAmt);
        if (Math.abs(diff) >= 0.005) {
          desiredByBucketYm[bucketKey].set(ym, { diff, spreadAmt: spAmt, baselineAmt: baseAmt });
          externalPhasingByBucketYm[bucketKey].set(ym, diff);
        }
      }
    }
  }

  for (const bucketKey of ["delivery", "non_delivery"]) {
    const desiredMap = desiredByBucketYm[bucketKey];
    const desiredPhasingByTarget = phasingByTargetByBucket[bucketKey] || null;
    let phasingRow = existingPhasingByBucket[bucketKey];

    if (desiredMap.size === 0) {
      if (phasingRow?.id) {
        const { error: delErr } = await supabase
          .from("pulse_outgoing_items")
          .delete()
          .eq("client_id", clientId)
          .eq("id", phasingRow.id);
        if (delErr) throw new Error(`Failed deleting unused commission phasing row: ${delErr.message}`);
        if (Array.isArray(outgoingItems)) {
          const idx = outgoingItems.findIndex((o) => o?.id === phasingRow.id);
          if (idx !== -1) outgoingItems.splice(idx, 1);
        }
        phasingChanged = true;
      }
      continue;
    }

    const rowName = bucketKey === "delivery" ? SYSTEM_COMM_PHASING_DELIVERY_NAME : SYSTEM_COMM_PHASING_NONDELIVERY_NAME;
    const delPctVal = bucketKey === "delivery" ? 1 : 0;
    const pctStr = bucketKey === "delivery" ? "100%" : "0%";

    if (!phasingRow) {
      const sbCtx = { clientId, clientName };
      const newRow = await allocateFreeRowNumForSupabase_({
        supabase,
        sbCtx,
        clientId,
        tabType: "outgoings",
        tableName: "pulse_outgoing_items",
        minRow: 126,
        maxRow: 223,
        existingRows: outgoingItems,
        preferBottom: true,
      });
      const claimedBlank = newRow === null ? findClaimableBlankExpenseRow_(outgoingItems) : null;
      if (claimedBlank) {
        phasingRow = claimedBlank;
      } else {
        const rawScalars = {
          _isCommissionPhasingRow: true,
          _commissionPhasingBucket: bucketKey,
          _commissionExclusiveRow: true,
          ...(desiredPhasingByTarget ? { _commissionPhasingByTarget: desiredPhasingByTarget } : {}),
        };
        const customFormulas = {};
        const r0 = newRow !== null ? newRow - 1 : 125;
        applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(rowName));
        applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, "No");
        applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, "Curr");
        applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, "Curr");
        applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, pctStr);

        const maxSort = (outgoingItems || [])
          .filter((r) => r?.section === "expense" || (Number(r?.sheet_row_num) >= 126 && Number(r?.sheet_row_num) <= 223))
          .reduce((m, r) => Math.max(m, Number(r?.sort_order) || 125), 125);
        const { data: insertedPh, error: insPhErr } = await supabase
          .from("pulse_outgoing_items")
          .insert({
            client_id: clientId,
            client_name: clientName || tenantKeyInfo?.client_name || "",
            section: "expense",
            row_type: "item",
            sort_order: newRow !== null ? newRow : maxSort + 1,
            sheet_row_num: newRow,
            name: rowName,
            vat_applicable: "No",
            invoice_timing: "Curr",
            payment_timing: "Curr",
            delivery_pct: delPctVal,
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
          })
          .select("*")
          .single();
        if (insPhErr) throw new Error(`Failed creating commission phasing row: ${insPhErr.message}`);
        phasingRow = insertedPh;
        if (Array.isArray(outgoingItems)) outgoingItems.push(phasingRow);
        phasingChanged = true;
      }
    }

    const rawScalars = phasingRow.raw_scalars && typeof phasingRow.raw_scalars === "object" ? { ...phasingRow.raw_scalars } : {};
    rawScalars._isCommissionPhasingRow = true;
    rawScalars._commissionPhasingBucket = bucketKey;
    rawScalars._commissionExclusiveRow = true;
    if (desiredPhasingByTarget) {
      rawScalars._commissionPhasingByTarget = desiredPhasingByTarget;
    } else {
      delete rawScalars._commissionPhasingByTarget;
    }
    const prevProjectedMap = readCommissionProjectedByYmMap(rawScalars);
    const monthlyYmAmounts =
      phasingRow.monthly_ym_amounts && typeof phasingRow.monthly_ym_amounts === "object"
        ? { ...phasingRow.monthly_ym_amounts }
        : {};
    const colMap = convertYmMapToColMap(monthlyYmAmounts, ymToCol);
    const monthlyAmounts = {
      ...(phasingRow.monthly_amounts && typeof phasingRow.monthly_amounts === "object" ? phasingRow.monthly_amounts : {}),
      ...colMap,
    };
    const fieldNotes = phasingRow.field_notes && typeof phasingRow.field_notes === "object" ? { ...phasingRow.field_notes } : {};
    const cellNotes = phasingRow.cell_notes && typeof phasingRow.cell_notes === "object" ? { ...phasingRow.cell_notes } : {};
    const customFormulas =
      phasingRow.custom_formulas && typeof phasingRow.custom_formulas === "object" && !Array.isArray(phasingRow.custom_formulas)
        ? { ...phasingRow.custom_formulas }
        : {};
    const fieldFormulas =
      phasingRow.field_formulas && typeof phasingRow.field_formulas === "object" && !Array.isArray(phasingRow.field_formulas)
        ? { ...phasingRow.field_formulas }
        : {};

    let rowChanged = false;
    const phRowNum = toPositiveRowNum(phasingRow.sheet_row_num);
    const r0Ph = phRowNum !== null ? phRowNum - 1 : 125;
    const rawDelScalar = rawScalars["4"];
    const delScalarNeedsWrite =
      typeof rawDelScalar !== "number" ||
      !Number.isFinite(rawDelScalar) ||
      Math.abs(rawDelScalar - delPctVal) > 1e-6;
    const delColNeedsWrite = Math.abs(toNum(phasingRow.delivery_pct, -1) - delPctVal) > 1e-6;
    if (
      String(phasingRow.name || "").trim() !== rowName ||
      rawScalars["0"] !== sanitizeFormulaInput(rowName) ||
      rawScalars["1"] !== "No" ||
      rawScalars["2"] !== "Curr" ||
      rawScalars["3"] !== "Curr" ||
      delScalarNeedsWrite ||
      delColNeedsWrite ||
      !phasingRow.raw_scalars?._isCommissionPhasingRow ||
      phasingRow.raw_scalars?._commissionPhasingBucket !== bucketKey ||
      !phasingRow.raw_scalars?._commissionExclusiveRow ||
      JSON.stringify(phasingRow.raw_scalars?._commissionPhasingByTarget || null) !== JSON.stringify(desiredPhasingByTarget)
    ) {
      applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0Ph, 0, sanitizeFormulaInput(rowName));
      applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0Ph, 1, "No");
      applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0Ph, 2, "Curr");
      applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0Ph, 3, "Curr");
      applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0Ph, 4, pctStr);
      rowChanged = true;
    }

    const touchedYms = new Set([
      ...desiredMap.keys(),
      ...Object.keys(prevProjectedMap),
      ...Object.keys(monthlyYmAmounts).filter((k) => ISO_YM_RE.test(k)),
    ]);

    for (const ym of [...touchedYms].sort()) {
      const colIdx = ymToCol.get(ym);
      const target = desiredMap.get(ym) || null;
      const nextDiff = target ? round2(target.diff) : 0;
      const curRaw = Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)
        ? monthlyYmAmounts[ym]
        : Number.isInteger(colIdx)
          ? monthlyAmounts[String(colIdx)]
          : undefined;
      const curVal = curRaw !== undefined && curRaw !== null && curRaw !== "" ? round2(toNum(curRaw, 0)) : null;

      let nextNote = "";
      if (target && Math.abs(nextDiff) >= 0.005) {
        const signStr = nextDiff >= 0 ? "+" : "-";
        nextNote = `[Auto Commission Phasing] Recognised £${target.spreadAmt.toFixed(2)} vs billed/forecast £${target.baselineAmt.toFixed(2)} (${signStr}£${Math.abs(nextDiff).toFixed(2)})`;
      }
      const prevNote = String(
        fieldNotes[`ym:${ym}`] || (Number.isInteger(colIdx) ? cellNotes[String(colIdx)] : "") || ""
      ).trim();

      if (Number.isInteger(colIdx) && Object.prototype.hasOwnProperty.call(customFormulas, String(colIdx))) {
        delete customFormulas[String(colIdx)];
        rowChanged = true;
      }
      if (Object.prototype.hasOwnProperty.call(fieldFormulas, `ym:${ym}`)) {
        delete fieldFormulas[`ym:${ym}`];
        rowChanged = true;
      }
      if (Object.prototype.hasOwnProperty.call(fieldFormulas, ym)) {
        delete fieldFormulas[ym];
        rowChanged = true;
      }

      const expectedVal = Math.abs(nextDiff) >= 0.005 ? nextDiff : null;
      const amtSame =
        expectedVal === null
          ? curVal === null
          : curVal !== null && round2(curVal) === round2(expectedVal);
      const prevMapVal = Object.prototype.hasOwnProperty.call(prevProjectedMap, ym) ? round2(prevProjectedMap[ym]) : null;
      const mapSame =
        expectedVal === null
          ? prevMapVal === null
          : prevMapVal !== null && round2(prevMapVal) === round2(expectedVal);

      if (amtSame && mapSame && prevNote === nextNote.trim()) continue;

      if (expectedVal !== null) {
        monthlyYmAmounts[ym] = expectedVal;
        if (Number.isInteger(colIdx)) monthlyAmounts[String(colIdx)] = expectedVal;
        prevProjectedMap[ym] = expectedVal;
      } else {
        delete monthlyYmAmounts[ym];
        if (Number.isInteger(colIdx)) delete monthlyAmounts[String(colIdx)];
        delete prevProjectedMap[ym];
      }

      if (nextNote) {
        fieldNotes[`ym:${ym}`] = nextNote;
        if (Number.isInteger(colIdx)) cellNotes[String(colIdx)] = nextNote;
      } else {
        delete fieldNotes[`ym:${ym}`];
        if (Number.isInteger(colIdx)) delete cellNotes[String(colIdx)];
      }
      rowChanged = true;
    }

    if (String(phasingRow.vat_applicable || "").trim() !== "No" || String(phasingRow.payment_timing || "").trim() !== "Curr") {
      rowChanged = true;
    }

    if (!rowChanged) continue;

    if (Object.keys(prevProjectedMap).length > 0) rawScalars._commissionProjectedByYm = prevProjectedMap;
    else delete rawScalars._commissionProjectedByYm;

    const mergedYmAmounts = { ...convertColMapToYmMap(monthlyAmounts, outLookup?.colToYm), ...monthlyYmAmounts };
    for (const ym of touchedYms) {
      if (!Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)) {
        delete mergedYmAmounts[ym];
      }
    }
    const nextMonthlyAmounts = {
      ...monthlyAmounts,
      ...convertYmMapToColMap(mergedYmAmounts, ymToCol),
    };
    for (const ym of touchedYms) {
      const c = ymToCol.get(ym);
      if (Number.isInteger(c) && !Object.prototype.hasOwnProperty.call(mergedYmAmounts, ym)) {
        delete nextMonthlyAmounts[String(c)];
      }
    }
    const nextFyTotals = computeOutgoingFyTotals_(nextMonthlyAmounts, phasingRow.fy_totals, phasingRow.sheet_row_num);

    const phUpdPatch = {
      section: "expense",
      row_type: "item",
      is_hidden: false,
      name: rowName,
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: delPctVal,
      monthly_ym_amounts: mergedYmAmounts,
      monthly_amounts: nextMonthlyAmounts,
      fy_totals: nextFyTotals,
      raw_scalars: rawScalars,
      field_notes: fieldNotes,
      cell_notes: cellNotes,
      custom_formulas: customFormulas,
      field_formulas: fieldFormulas,
    };
    const { error: phUpdErr } = await supabase
      .from("pulse_outgoing_items")
      .update(phUpdPatch)
      .eq("client_id", clientId)
      .eq("id", phasingRow.id);
    if (phUpdErr) throw new Error(`Failed updating commission phasing row: ${phUpdErr.message}`);
    Object.assign(phasingRow, phUpdPatch);
    phasingChanged = true;
  }

  return { phasingChanged, externalPhasingByBucketYm };
}

/**
 * Reclassifies the net employer P&L cost of Employee commissions
 * (`commission + ErNIC + ErPension − pro-rata EA`) out of `Staff costs` and
 * into cash-neutral, VAT-exempt system row(s) under `Outgoings -> Expenses`
 * (`Employee commissions` / `Employee commissions (non-delivery)`), allocated
 * bottom-up (`223 -> 126`).
 *
 * Strictly idempotent: performs zero DB updates when already synchronized.
 * Aggregate-only notes: never writes employee names into `pulse_outgoing_items`.
 */
async function syncEmployeeCommissionExpenseRows_({
  supabase,
  clientId,
  clientName = "",
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  ymLookups = null,
  employees = [],
  outgoingItems = [],
  nbToFindMeta = null,
  liveEmployeeAdjustments = [],
}) {
  const existingByBucket = { delivery: null, non_delivery: null };
  for (const it of outgoingItems || []) {
    if (!it?.id || !isSystemEmployeeCommissionExpenseRow(it)) continue;
    const explicitBucket = it?.raw_scalars?._employeeCommissionBucket;
    const isNonDel =
      explicitBucket === "non_delivery" ||
      toNum(it.delivery_pct, 1) < 0.5 ||
      /non[-\s]*delivery/i.test(String(it.name || ""));
    const bKey = isNonDel ? "non_delivery" : "delivery";
    if (!existingByBucket[bKey]) existingByBucket[bKey] = it;
  }

  const sysEmpRows = (employees || []).filter((e) => isSystemCommissionEmployeeRow(e));
  let minOverrideYm = "";
  let maxOverrideYm = "";
  let hasAnyNonZeroSysEmp = false;
  for (const e of sysEmpRows) {
    const ymOv = e?.monthly_ym_overrides && typeof e.monthly_ym_overrides === "object" ? e.monthly_ym_overrides : {};
    for (const [k, v] of Object.entries(ymOv)) {
      const m = /^(\d{4}-\d{2}):(salary|er_nic|er_pension)$/.exec(k);
      if (!m) continue;
      if (Math.abs(toNum(v, 0)) >= 0.005) {
        hasAnyNonZeroSysEmp = true;
        if (!minOverrideYm || m[1] < minOverrideYm) minOverrideYm = m[1];
        if (!maxOverrideYm || m[1] > maxOverrideYm) maxOverrideYm = m[1];
      }
    }
  }

  const desiredByBucketYm = {
    delivery: new Map(),
    non_delivery: new Map(),
  };

  if (hasAnyNonZeroSysEmp) {
    const baseFyCount = Math.max(3, Number(tenantKeyInfo?.fy_count) || 3);
    const baseStartDate = tenantKeyInfo?.fy_start_date
      ? String(tenantKeyInfo.fy_start_date).trim()
      : minOverrideYm
        ? `${minOverrideYm}-01`
        : "";
    if (baseStartDate) {
      let resolvedFyCount = baseFyCount;
      for (let guard = 0; guard < 8; guard++) {
        const probeCal = tenantKeyInfo?.fy_start_date
          ? computeDualFyCalendars({ ...tenantKeyInfo, fy_count: resolvedFyCount })?.pulseFyCalendar ||
            computeFyCalendar(baseStartDate, { fyCount: resolvedFyCount })
          : computeFyCalendar(baseStartDate, { fyCount: resolvedFyCount });
        const lastCalYm = probeCal?.months?.[probeCal.months.length - 1]?.ym || "";
        if (!maxOverrideYm || !lastCalYm || maxOverrideYm <= lastCalYm || resolvedFyCount >= 10) {
          break;
        }
        resolvedFyCount += 1;
      }

      const fyCalendar = tenantKeyInfo?.fy_start_date
        ? computeDualFyCalendars({ ...tenantKeyInfo, fy_count: resolvedFyCount })?.pulseFyCalendar ||
          computeFyCalendar(baseStartDate, { fyCount: resolvedFyCount })
        : computeFyCalendar(baseStartDate, { fyCount: resolvedFyCount });

      if (fyCalendar?.months?.length > 0) {
        const salMeta = nbToFindMeta && typeof nbToFindMeta === "object" ? nbToFindMeta : {};
        const eaActualsByYm =
          salMeta?.eaActualsByYm && typeof salMeta.eaActualsByYm === "object" ? salMeta.eaActualsByYm : {};
        const eaOpeningBalance =
          salMeta?.eaOpeningBalance !== undefined && salMeta.eaOpeningBalance !== null
            ? salMeta.eaOpeningBalance
            : null;
        const salaryIncreaseRules = Array.isArray(salMeta?.salaryIncreaseRules) ? salMeta.salaryIncreaseRules : [];
        const statutoryRecoveryActualsByYm =
          salMeta?.statutoryRecoveryActualsByYm && typeof salMeta.statutoryRecoveryActualsByYm === "object"
            ? salMeta.statutoryRecoveryActualsByYm
            : {};

        const { loadClientEmployeeTermsBundle } = await import("./employeeTermsAndDividendsSchemaStatus.js");
        const etb = await loadClientEmployeeTermsBundle(supabase, tenantKeyInfo?.client_id || employees?.[0]?.client_id || "").catch(() => ({ terms: [] }));
        const liveEmployeeTerms = Array.isArray(etb?.terms) ? etb.terms : [];
        const salRes = computeSalariesRollups({
          employees: sysEmpRows.length === (employees || []).length ? employees : employees,
          employeeTerms: liveEmployeeTerms,
          tenantKeyInfo: tenantKeyInfo || {},
          fyCalendar,
          eaActualsByYm,
          eaOpeningBalance,
          salaryIncreaseRules,
          employeeAdjustments: liveEmployeeAdjustments,
          statutoryRecoveryActualsByYm,
        });

        const useGpNo = String(tenantKeyInfo?.use_gross_profit_method || "").trim().toLowerCase() === "no";
        for (const mr of salRes?.monthlyRollups || []) {
          const ym = String(mr?.ym || "").trim();
          if (!ISO_YM_RE.test(ym)) continue;
          const delNet = round2(
            useGpNo ? toNum(mr.empCommDeliveryGrossStaffCost, 0) : toNum(mr.empCommNetDeliveryStaffCost, 0)
          );
          const nonDelNet = round2(
            useGpNo ? toNum(mr.empCommNonDeliveryGrossStaffCost, 0) : toNum(mr.empCommNetNonDeliveryStaffCost, 0)
          );
          const delGross = round2(toNum(mr.empCommDeliveryGrossStaffCost, 0));
          const nonDelGross = round2(toNum(mr.empCommNonDeliveryGrossStaffCost, 0));

          if (Math.abs(delNet) >= 0.005) {
            desiredByBucketYm.delivery.set(ym, {
              amount: delNet,
              grossAmount: delGross,
              eaShare: round2(delGross - delNet),
            });
          }
          if (Math.abs(nonDelNet) >= 0.005) {
            desiredByBucketYm.non_delivery.set(ym, {
              amount: nonDelNet,
              grossAmount: nonDelGross,
              eaShare: round2(nonDelGross - nonDelNet),
            });
          }
        }
      }
    }
  }

  const outLookup = ymLookups?.Outgoings || { ymToCol: new Map(), colToYm: new Map() };
  const ymToCol = outLookup?.ymToCol instanceof Map ? outLookup.ymToCol : new Map();
  let empExpenseChanged = false;

  for (const bucketKey of ["delivery", "non_delivery"]) {
    const desiredMap = desiredByBucketYm[bucketKey];
    let expRow = existingByBucket[bucketKey];

    if (desiredMap.size === 0) {
      if (expRow?.id) {
        const { error: delErr } = await supabase
          .from("pulse_outgoing_items")
          .delete()
          .eq("client_id", clientId)
          .eq("id", expRow.id);
        if (delErr) throw new Error(`Failed deleting unused employee commissions expense row: ${delErr.message}`);
        if (Array.isArray(outgoingItems)) {
          const idx = outgoingItems.findIndex((o) => o?.id === expRow.id);
          if (idx !== -1) outgoingItems.splice(idx, 1);
        }
        empExpenseChanged = true;
      }
      continue;
    }

    const rowName =
      bucketKey === "delivery" ? SYSTEM_EMP_COMM_EXPENSE_DELIVERY_NAME : SYSTEM_EMP_COMM_EXPENSE_NONDELIVERY_NAME;
    const delPctVal = bucketKey === "delivery" ? 1 : 0;
    const pctStr = bucketKey === "delivery" ? "100%" : "0%";

    if (!expRow) {
      const sbCtx = { clientId, clientName };
      const newRow = await allocateFreeRowNumForSupabase_({
        supabase,
        sbCtx,
        clientId,
        tabType: "outgoings",
        tableName: "pulse_outgoing_items",
        minRow: 126,
        maxRow: 223,
        existingRows: outgoingItems,
        preferBottom: true,
      });
      const claimedBlank = newRow === null ? findClaimableBlankExpenseRow_(outgoingItems) : null;
      if (claimedBlank) {
        expRow = claimedBlank;
      } else {
        const rawScalars = {
          _isEmployeeCommissionExpenseRow: true,
          _employeeCommissionBucket: bucketKey,
          _commissionExclusiveRow: true,
        };
        const customFormulas = {};
        const r0 = newRow !== null ? newRow - 1 : 125;
        applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0, 0, sanitizeFormulaInput(rowName));
        applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0, 1, "No");
        applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0, 2, "");
        applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0, 3, "");
        applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0, 4, pctStr);

        const maxSort = (outgoingItems || [])
          .filter((r) => r?.section === "expense" || (Number(r?.sheet_row_num) >= 126 && Number(r?.sheet_row_num) <= 223))
          .reduce((m, r) => Math.max(m, Number(r?.sort_order) || 125), 125);
        const { data: insertedRow, error: insErr } = await supabase
          .from("pulse_outgoing_items")
          .insert({
            client_id: clientId,
            client_name: clientName || tenantKeyInfo?.client_name || "",
            section: "expense",
            row_type: "item",
            sort_order: newRow !== null ? newRow : maxSort + 1,
            sheet_row_num: newRow,
            name: rowName,
            vat_applicable: "No",
            invoice_timing: "",
            payment_timing: "",
            delivery_pct: delPctVal,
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
          })
          .select("*")
          .single();
        if (insErr) throw new Error(`Failed creating employee commissions expense row: ${insErr.message}`);
        expRow = insertedRow;
        if (Array.isArray(outgoingItems)) outgoingItems.push(expRow);
        empExpenseChanged = true;
      }
    }

    const rawScalars =
      expRow.raw_scalars && typeof expRow.raw_scalars === "object" ? { ...expRow.raw_scalars } : {};
    rawScalars._isEmployeeCommissionExpenseRow = true;
    rawScalars._employeeCommissionBucket = bucketKey;
    rawScalars._commissionExclusiveRow = true;
    const prevProjectedMap = readCommissionProjectedByYmMap(rawScalars);
    const monthlyYmAmounts =
      expRow.monthly_ym_amounts && typeof expRow.monthly_ym_amounts === "object"
        ? { ...expRow.monthly_ym_amounts }
        : {};
    const colMap = convertYmMapToColMap(monthlyYmAmounts, ymToCol);
    const monthlyAmounts = {
      ...(expRow.monthly_amounts && typeof expRow.monthly_amounts === "object" ? expRow.monthly_amounts : {}),
      ...colMap,
    };
    const fieldNotes = expRow.field_notes && typeof expRow.field_notes === "object" ? { ...expRow.field_notes } : {};
    const cellNotes = expRow.cell_notes && typeof expRow.cell_notes === "object" ? { ...expRow.cell_notes } : {};
    const customFormulas =
      expRow.custom_formulas && typeof expRow.custom_formulas === "object" && !Array.isArray(expRow.custom_formulas)
        ? { ...expRow.custom_formulas }
        : {};
    const fieldFormulas =
      expRow.field_formulas && typeof expRow.field_formulas === "object" && !Array.isArray(expRow.field_formulas)
        ? { ...expRow.field_formulas }
        : {};

    let rowChanged = false;
    const expRowNum = toPositiveRowNum(expRow.sheet_row_num);
    const r0Exp = expRowNum !== null ? expRowNum - 1 : 125;
    const rawDelScalar = rawScalars["4"];
    const delScalarNeedsWrite =
      typeof rawDelScalar !== "number" ||
      !Number.isFinite(rawDelScalar) ||
      Math.abs(rawDelScalar - delPctVal) > 1e-6;
    const delColNeedsWrite = Math.abs(toNum(expRow.delivery_pct, -1) - delPctVal) > 1e-6;
    if (
      String(expRow.name || "").trim() !== rowName ||
      rawScalars["0"] !== sanitizeFormulaInput(rowName) ||
      rawScalars["1"] !== "No" ||
      String(rawScalars["2"] ?? "") !== "" ||
      String(rawScalars["3"] ?? "") !== "" ||
      delScalarNeedsWrite ||
      delColNeedsWrite ||
      !expRow.raw_scalars?._isEmployeeCommissionExpenseRow ||
      expRow.raw_scalars?._employeeCommissionBucket !== bucketKey ||
      !expRow.raw_scalars?._commissionExclusiveRow
    ) {
      applyNormalizedCellWrite_(rawScalars, customFormulas, "0", "Outgoings", r0Exp, 0, sanitizeFormulaInput(rowName));
      applyNormalizedCellWrite_(rawScalars, customFormulas, "1", "Outgoings", r0Exp, 1, "No");
      applyNormalizedCellWrite_(rawScalars, customFormulas, "2", "Outgoings", r0Exp, 2, "");
      applyNormalizedCellWrite_(rawScalars, customFormulas, "3", "Outgoings", r0Exp, 3, "");
      applyNormalizedCellWrite_(rawScalars, customFormulas, "4", "Outgoings", r0Exp, 4, pctStr);
      rowChanged = true;
    }

    const touchedYms = new Set([
      ...desiredMap.keys(),
      ...Object.keys(prevProjectedMap),
      ...Object.keys(monthlyYmAmounts).filter((k) => ISO_YM_RE.test(k)),
    ]);

    for (const ym of [...touchedYms].sort()) {
      const colIdx = ymToCol.get(ym);
      const target = desiredMap.get(ym) || null;
      const nextAmt = target ? round2(target.amount) : 0;
      const curRaw = Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)
        ? monthlyYmAmounts[ym]
        : Number.isInteger(colIdx)
          ? monthlyAmounts[String(colIdx)]
          : undefined;
      const curVal = curRaw !== undefined && curRaw !== null && curRaw !== "" ? round2(toNum(curRaw, 0)) : null;

      let nextNote = "";
      if (target && Math.abs(nextAmt) >= 0.005) {
        nextNote = `[Auto Employee Commissions] Net employer cost £${nextAmt.toFixed(2)} (commissions + employer NIC & pension, net of Employment Allowance)`;
      }
      const prevNote = String(
        fieldNotes[`ym:${ym}`] || (Number.isInteger(colIdx) ? cellNotes[String(colIdx)] : "") || ""
      ).trim();

      if (Number.isInteger(colIdx) && Object.prototype.hasOwnProperty.call(customFormulas, String(colIdx))) {
        delete customFormulas[String(colIdx)];
        rowChanged = true;
      }
      if (Object.prototype.hasOwnProperty.call(fieldFormulas, `ym:${ym}`)) {
        delete fieldFormulas[`ym:${ym}`];
        rowChanged = true;
      }
      if (Object.prototype.hasOwnProperty.call(fieldFormulas, ym)) {
        delete fieldFormulas[ym];
        rowChanged = true;
      }

      const expectedVal = Math.abs(nextAmt) >= 0.005 ? nextAmt : null;
      const amtSame =
        expectedVal === null
          ? curVal === null
          : curVal !== null && round2(curVal) === round2(expectedVal);
      const prevMapVal = Object.prototype.hasOwnProperty.call(prevProjectedMap, ym) ? round2(prevProjectedMap[ym]) : null;
      const mapSame =
        expectedVal === null
          ? prevMapVal === null
          : prevMapVal !== null && round2(prevMapVal) === round2(expectedVal);

      if (amtSame && mapSame && prevNote === nextNote.trim()) continue;

      if (expectedVal !== null) {
        monthlyYmAmounts[ym] = expectedVal;
        if (Number.isInteger(colIdx)) monthlyAmounts[String(colIdx)] = expectedVal;
        prevProjectedMap[ym] = expectedVal;
      } else {
        delete monthlyYmAmounts[ym];
        if (Number.isInteger(colIdx)) delete monthlyAmounts[String(colIdx)];
        delete prevProjectedMap[ym];
      }

      if (nextNote) {
        fieldNotes[`ym:${ym}`] = nextNote;
        if (Number.isInteger(colIdx)) cellNotes[String(colIdx)] = nextNote;
      } else {
        delete fieldNotes[`ym:${ym}`];
        if (Number.isInteger(colIdx)) delete cellNotes[String(colIdx)];
      }
      rowChanged = true;
    }

    if (
      String(expRow.vat_applicable || "").trim() !== "No" ||
      String(expRow.invoice_timing || "").trim() !== "" ||
      String(expRow.payment_timing || "").trim() !== ""
    ) {
      rowChanged = true;
    }

    if (!rowChanged) continue;

    if (Object.keys(prevProjectedMap).length > 0) rawScalars._commissionProjectedByYm = prevProjectedMap;
    else delete rawScalars._commissionProjectedByYm;

    const mergedYmAmounts = { ...convertColMapToYmMap(monthlyAmounts, outLookup?.colToYm), ...monthlyYmAmounts };
    for (const ym of touchedYms) {
      if (!Object.prototype.hasOwnProperty.call(monthlyYmAmounts, ym)) {
        delete mergedYmAmounts[ym];
      }
    }
    const nextMonthlyAmounts = {
      ...monthlyAmounts,
      ...convertYmMapToColMap(mergedYmAmounts, ymToCol),
    };
    for (const ym of touchedYms) {
      const c = ymToCol.get(ym);
      if (Number.isInteger(c) && !Object.prototype.hasOwnProperty.call(mergedYmAmounts, ym)) {
        delete nextMonthlyAmounts[String(c)];
      }
    }
    const nextFyTotals = computeOutgoingFyTotals_(nextMonthlyAmounts, expRow.fy_totals, expRow.sheet_row_num);

    const updPatch = {
      section: "expense",
      row_type: "item",
      is_hidden: false,
      name: rowName,
      vat_applicable: "No",
      invoice_timing: "",
      payment_timing: "",
      delivery_pct: delPctVal,
      monthly_ym_amounts: mergedYmAmounts,
      monthly_amounts: nextMonthlyAmounts,
      fy_totals: nextFyTotals,
      raw_scalars: rawScalars,
      field_notes: fieldNotes,
      cell_notes: cellNotes,
      custom_formulas: customFormulas,
      field_formulas: fieldFormulas,
    };
    const { error: updErr } = await supabase
      .from("pulse_outgoing_items")
      .update(updPatch)
      .eq("client_id", clientId)
      .eq("id", expRow.id);
    if (updErr) throw new Error(`Failed updating employee commissions expense row: ${updErr.message}`);
    Object.assign(expRow, updPatch);
    empExpenseChanged = true;
  }

  return { empExpenseChanged };
}

function parseAutoCommissionCashNote_(noteStr) {
  const raw = String(noteStr || "");
  const m = raw.match(AUTO_COMM_CASH_NOTE_RE);
  const prevOffset = m ? round2(toNum(m[1], 0)) : 0;
  const manualNote = raw.replace(AUTO_COMM_CASH_NOTE_STRIP_RE, "").trim();
  return { hasMarker: Boolean(m), prevOffset, manualNote };
}

function stripCommissionFormulaOffset_(formulaStr) {
  const f = String(formulaStr || "").trim();
  if (!f || !f.startsWith("=")) return f;
  const m = f.match(/^=(.+?)([+-])\(([0-9]+(?:\.[0-9]+)?)\)$/);
  if (!m) return f;
  const body = String(m[1] || "").trim();
  if (!body || body === "0") return "";
  return `=${body}`;
}

function formatCommissionFormulaNumber_(offset) {
  const rounded = round2(Math.abs(toNum(offset, 0)));
  return String(Number(rounded.toFixed(2)));
}

function compileCommissionCashSemanticFormula_(formulaStr, { rowNum = undefined, colIdx = undefined, fyCalendar = undefined } = {}) {
  const f = String(formulaStr || "").trim();
  if (!f.startsWith("=") || isCanonicalCashBlueprintFormula(f, rowNum) || !fyCalendar) {
    return "";
  }
  const comp = compileA1FormulaToSemantic(f, {
    contextTab: "Cash",
    fyCalendar,
    rowIndex1: Number.isInteger(rowNum) && rowNum > 0 ? rowNum : null,
    colIndex0: Number.isInteger(colIdx) && colIdx > 0 ? colIdx : null,
  });
  if (
    comp.ok &&
    comp.semanticFormula &&
    comp.semanticFormula.startsWith("=") &&
    comp.kind !== "literal" &&
    comp.kind !== "standard_template" &&
    comp.kind !== "importrange" &&
    Array.isArray(comp.unresolvedRefs) &&
    comp.unresolvedRefs.length === 0
  ) {
    return comp.semanticFormula;
  }
  return "";
}

function composeCommissionCashFormula_(manualFormula, offset) {
  const cleanFormula = String(manualFormula || "").trim();
  if (!cleanFormula) return "";
  const expr = cleanFormula.startsWith("=") ? cleanFormula.slice(1).trim() : cleanFormula;
  if (!expr) return "";
  const signStr = offset >= 0 ? "+" : "-";
  const absStr = formatCommissionFormulaNumber_(offset);
  return `=${expr}${signStr}(${absStr})`;
}

/**
 * Synchronizes idempotent `[Auto Commission Cash: +X.XX]` adjustments onto
 * `pulse_cash_adjustments` Row 9 (`Salaries adjustment`) and Row 17
 * (`Other expenses adjustment`) so cashflow stays anchored strictly to
 * expected/actual payout dates when `pnlRecognitionMode === "job_duration"`,
 * preserving any manual user cash edits cleanly.
 */
async function syncCommissionCashAdjustments_({
  supabase,
  clientId,
  clientName = "",
  clientConfig,
  tenantKeyInfo,
  nbToFindMeta = null,
  employees = [],
  phasedSysRowsByBucket = null,
  payoutSysRowsByBucket = null,
  externalPhasingByBucketYm = { delivery: new Map(), non_delivery: new Map() },
}) {
  const isJobDurationMode = String(clientConfig?.pnlRecognitionMode || "job_duration") === "job_duration";

  let hasSemanticCols = false;
  let hasSemanticFormula = false;
  try {
    const p1 = await supabase
      .from("pulse_cash_adjustments")
      .select("section_key, semantic_line_key")
      .eq("client_id", clientId)
      .limit(1);
    if (!p1.error) hasSemanticCols = true;
    const p2 = await supabase
      .from("pulse_cash_adjustments")
      .select("semantic_formula")
      .eq("client_id", clientId)
      .limit(1);
    if (!p2.error) hasSemanticFormula = true;
  } catch {
    // Optional columns absent on older schemas or stubs
  }

  let existingRows = [];
  try {
    const selectCols = hasSemanticFormula
      ? "id, client_id, client_name, sheet_row_num, sheet_col_idx, period_ym, line_key, raw_value, numeric_value, formula, semantic_formula, cell_note"
      : "id, client_id, client_name, sheet_row_num, sheet_col_idx, period_ym, line_key, raw_value, numeric_value, formula, cell_note";
    const cashRes = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_cash_adjustments")
        .select(selectCols)
        .eq("client_id", clientId)
        .in("sheet_row_num", [8, 9, 16, 17]).order("id", { ascending: true })
    );
    if (cashRes.error) {
      const msg = String(cashRes.error.message || "").toLowerCase();
      if (cashRes.error.code === "42P01" || msg.includes("does not exist")) {
        return { cashChanged: false };
      }
      throw new Error(`Failed loading cash adjustments for commissions: ${cashRes.error.message}`);
    }
    existingRows = cashRes.data || [];
  } catch (err) {
    const msg = String(err?.message || "").toLowerCase();
    if (msg.includes("42p01") || msg.includes("does not exist")) {
      return { cashChanged: false };
    }
    throw err;
  }

  const existingByRowYm = new Map();
  for (const r of existingRows) {
    const rNum = Number(r?.sheet_row_num);
    const ym = String(r?.period_ym || "").trim();
    if (!Number.isInteger(rNum) || !ISO_YM_RE.test(ym)) continue;
    existingByRowYm.set(`${rNum}\0${ym}`, r);
  }

  const fyCount = Math.max(3, Number(tenantKeyInfo?.fy_count) || 3);
  const dualCal = tenantKeyInfo?.fy_start_date ? computeDualFyCalendars(tenantKeyInfo) : null;
  const fyCalendar =
    dualCal?.pulseFyCalendar ||
    (tenantKeyInfo?.fy_start_date ? computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount }) : null);
  const bridgeFyCalendar = dualCal?.bridgeFyCalendar || fyCalendar;
  const m0Ym = fyCalendar?.months?.[0]?.ym || "";

  const isCoreCashRowFormulaDriven_ = (coreRowNum, ym) => {
    const row = existingByRowYm.get(`${coreRowNum}\0${ym}`) || null;
    if (m0Ym && ym === m0Ym) {
      return Boolean(row?.formula && isCanonicalCashBlueprintFormula(row.formula, coreRowNum));
    }
    if (!row) return true;
    const f = String(row.formula || "").trim();
    if (f) return isCanonicalCashBlueprintFormula(f, coreRowNum);
    return row.raw_value === "" || row.raw_value === null || row.raw_value === undefined;
  };

  const desiredByRowYm = {
    9: new Map(),
    17: new Map(),
  };

  if (isJobDurationMode) {
    // Row 9: Employee Salaries cash delta = +(phasedTotalSalariesCash - payoutTotalSalariesCash)
    if (fyCalendar?.months?.length > 0 && (phasedSysRowsByBucket || payoutSysRowsByBucket)) {
      const regularEmployees = (employees || []).filter((e) => e && !isSystemCommissionEmployeeRow(e));
      const phasedEmployees = [
        ...regularEmployees,
        phasedSysRowsByBucket?.delivery,
        phasedSysRowsByBucket?.non_delivery,
      ].filter(Boolean);
      const payoutEmployees = [
        ...regularEmployees,
        payoutSysRowsByBucket?.delivery,
        payoutSysRowsByBucket?.non_delivery,
      ].filter(Boolean);

      const salMeta = nbToFindMeta && typeof nbToFindMeta === "object" ? nbToFindMeta : {};
      const eaActualsByYm =
        salMeta?.eaActualsByYm && typeof salMeta.eaActualsByYm === "object" ? salMeta.eaActualsByYm : {};
      const eaOpeningBalance =
        salMeta?.eaOpeningBalance !== undefined && salMeta.eaOpeningBalance !== null
          ? salMeta.eaOpeningBalance
          : null;
      const salaryIncreaseRules = Array.isArray(salMeta?.salaryIncreaseRules) ? salMeta.salaryIncreaseRules : [];
      const statutoryRecoveryActualsByYm =
        salMeta?.statutoryRecoveryActualsByYm && typeof salMeta.statutoryRecoveryActualsByYm === "object"
          ? salMeta.statutoryRecoveryActualsByYm
          : {};
      const adjStatus = await checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }));
      const liveEmployeeAdjustments = adjStatus.schemaReady
        ? await Promise.resolve(
            supabase
              .from("pulse_employee_adjustments")
              .select("id, client_id, scope, employee_id, sheet_row_num, adjustment_type, label, start_date, end_date, enabled, config")
              .eq("client_id", clientId)
              .eq("scope", "live")
              .eq("enabled", true)
              .limit(500)
          ).then((r) => (Array.isArray(r?.data) ? r.data : []), () => [])
        : [];

      try {
        const { loadClientEmployeeTermsBundle } = await import("./employeeTermsAndDividendsSchemaStatus.js");
        const etb = await loadClientEmployeeTermsBundle(supabase, clientId).catch(() => ({ terms: [] }));
        const liveEmployeeTerms = Array.isArray(etb?.terms) ? etb.terms : [];
        const phasedRollup = computeSalariesRollups({
          employees: phasedEmployees,
          employeeTerms: liveEmployeeTerms,
          tenantKeyInfo: tenantKeyInfo || {},
          fyCalendar,
          eaActualsByYm,
          eaOpeningBalance,
          salaryIncreaseRules,
          employeeAdjustments: liveEmployeeAdjustments,
          statutoryRecoveryActualsByYm,
        });
        const payoutRollup = computeSalariesRollups({
          employees: payoutEmployees,
          employeeTerms: liveEmployeeTerms,
          tenantKeyInfo: tenantKeyInfo || {},
          fyCalendar,
          eaActualsByYm,
          eaOpeningBalance,
          salaryIncreaseRules,
          employeeAdjustments: liveEmployeeAdjustments,
          statutoryRecoveryActualsByYm,
        });

        for (let m = 0; m < fyCalendar.months.length; m++) {
          const ym = fyCalendar.months[m]?.ym;
          if (!ISO_YM_RE.test(ym) || !isCoreCashRowFormulaDriven_(8, ym)) continue;
          const phasedCash = round2(toNum(phasedRollup?.monthlyRollups?.[m]?.totalSalariesCash, 0));
          const payoutCash = round2(toNum(payoutRollup?.monthlyRollups?.[m]?.totalSalariesCash, 0));
          const delta9 = round2(phasedCash - payoutCash);
          if (Math.abs(delta9) >= 0.005) {
            desiredByRowYm[9].set(ym, delta9);
          }
        }
      } catch {
        // Safe fallback if payroll rollup tables incomplete
      }
    }

    // Row 17: External expenses phasing offset = +(Commission phasing total for month `ym`)
    const allExtYms = new Set([
      ...externalPhasingByBucketYm.delivery.keys(),
      ...externalPhasingByBucketYm.non_delivery.keys(),
    ]);
    for (const ym of allExtYms) {
      if (!ISO_YM_RE.test(ym) || !isCoreCashRowFormulaDriven_(16, ym)) continue;
      const totalExtPhasing = round2(
        toNum(externalPhasingByBucketYm.delivery.get(ym), 0) +
          toNum(externalPhasingByBucketYm.non_delivery.get(ym), 0)
      );
      if (Math.abs(totalExtPhasing) >= 0.005) {
        desiredByRowYm[17].set(ym, totalExtPhasing);
      }
    }
  }

  const rowLineDefaults = {
    9: "Salaries adjustment",
    17: "Other expenses adjustment",
  };

  // Composable-first path (Migration 0056+): once a client stores cashflow
  // adjustments in `pulse_cash_adjustment_items`, manage `commission_auto`
  // items directly there and recompile `pulse_cash_adjustments` via
  // `recompileClientCashCells` so formatted bullet notes never cause
  // double-counting on subsequent sync runs.
  try {
    const { checkCashAdjustmentsSchemaStatus } = await import("./cashAdjustmentsSchemaStatus.js");
    const adjSchema = await checkCashAdjustmentsSchemaStatus(supabase);
    if (adjSchema.schemaReady) {
      const { data: probeItems, error: probeErr } = await supabase
        .from("pulse_cash_adjustment_items")
        .select("id")
        .eq("client_id", clientId)
        .neq("created_by", "commission_auto")
        .limit(1);
      const hasComposableCommissionBulletNote = existingRows.some((r) => {
        const rNum = Number(r?.sheet_row_num);
        if (rNum !== 9 && rNum !== 17) return false;
        const note = String(r?.cell_note || "");
        return (
          /[•*]\s*Commission payout timing adjustment/i.test(note) &&
          !/\[Auto Commission Cash:/i.test(note)
        );
      });
      const clientHasComposableItems =
        (!probeErr && Array.isArray(probeItems) && probeItems.length > 0) ||
        hasComposableCommissionBulletNote;
      if (clientHasComposableItems) {
        const { recompileClientCashCells } = await import("./cashAdjustmentsService.js");
        const { parseLegacyCashAdjustmentRowToVirtualItem } = await import(
          "./cashAdjustmentsCompiler.js"
        );
        const { decomposeAutoCommissionItem } = await import("./cashAdjustmentsDecomposer.js");
        const commSourceKind = adjSchema.itemsMetadataReady ? "commission_auto" : "legacy_backfill";
        const targetPairs = [
          { rNum: 9, targetRowKey: "salaries_adjustment" },
          { rNum: 17, targetRowKey: "other_expenses_adjustment" },
        ];
        const changedPairs = [];

        for (const { rNum, targetRowKey } of targetPairs) {
          const desiredMap = desiredByRowYm[rNum];
          const commSelectCols = adjSchema.itemsMetadataReady
            ? "id, period_ym, amount, source_kind, effect_mode, title, client_note, formula_expr, semantic_formula, is_active, metadata"
            : "id, period_ym, amount, source_kind, effect_mode, title, client_note, formula_expr, semantic_formula, is_active";
          const { data: existingTargetItems, error: exItemsErr } = await fetchAllPagedRows((from, to) =>
            supabase
              .from("pulse_cash_adjustment_items")
              .select(commSelectCols)
              .eq("client_id", clientId)
              .eq("target_row_key", targetRowKey)
              .order("id", { ascending: true })
              .range(from, to)
          );
          if (exItemsErr) {
            throw new Error(`Failed loading composable commission items: ${exItemsErr.message}`);
          }
          const itemsByYm = new Map();
          const commItemByYm = new Map();
          for (const ex of existingTargetItems || []) {
            if (!ex?.period_ym) continue;
            if (!itemsByYm.has(ex.period_ym)) itemsByYm.set(ex.period_ym, []);
            itemsByYm.get(ex.period_ym).push(ex);
            if (
              ex.source_kind === "commission_auto" ||
              /^commission payout timing adjustment$/i.test(String(ex.title || "").trim()) ||
              /\[Auto Commission Cash:/i.test(String(ex.client_note || ""))
            ) {
              commItemByYm.set(ex.period_ym, ex);
            }
          }

          const allYms = new Set([...desiredMap.keys(), ...commItemByYm.keys()]);
          for (const ym of allYms) {
            if (!ISO_YM_RE.test(ym)) continue;
            const amt = desiredMap.has(ym) ? round2(desiredMap.get(ym)) : 0;
            const exComm = commItemByYm.get(ym) || null;
            const rawCell = existingByRowYm.get(`${rNum}\0${ym}`) || null;
            const rawHasMarker = Boolean(rawCell && parseAutoCommissionCashNote_(rawCell.cell_note).hasMarker);
            const allForYm = itemsByYm.get(ym) || [];

            if (Math.abs(amt) < 0.005) {
              if (exComm?.id) {
                if (exComm.source_kind === "commission_auto" || /^commission payout timing adjustment$/i.test(String(exComm.title || "").trim())) {
                  const { error: delAdjErr } = await supabase
                    .from("pulse_cash_adjustment_items")
                    .delete()
                    .eq("client_id", clientId)
                    .eq("id", exComm.id);
                  if (delAdjErr) throw new Error(`Failed deleting commission cash adjustment item: ${delAdjErr.message}`);
                  changedPairs.push({ targetRowKey, periodYm: ym });
                } else {
                  const decomposed = decomposeAutoCommissionItem({
                    item: exComm,
                    rawFormula: rawCell?.formula || exComm.formula_expr || "",
                    rawSemFormula: rawCell?.semantic_formula || exComm.semantic_formula || "",
                    noteText: exComm.client_note || rawCell?.cell_note || "",
                  });
                  if (decomposed?.action === "replace") {
                    const keepItems = decomposed.items.filter((x) => x.source_kind !== "commission_auto");
                    if (keepItems.length > 0) {
                      const { error: insKeepErr } = await supabase.from("pulse_cash_adjustment_items").insert(keepItems);
                      if (insKeepErr) throw new Error(`Failed inserting retained cash adjustment items: ${insKeepErr.message}`);
                    }
                    const { error: delOldErr } = await supabase
                      .from("pulse_cash_adjustment_items")
                      .delete()
                      .eq("client_id", clientId)
                      .eq("id", exComm.id);
                    if (delOldErr) throw new Error(`Failed deleting decomposed commission cash adjustment item: ${delOldErr.message}`);
                    changedPairs.push({ targetRowKey, periodYm: ym });
                  } else if (decomposed?.action === "update_in_place") {
                    const { error: delUpdErr } = await supabase
                      .from("pulse_cash_adjustment_items")
                      .delete()
                      .eq("client_id", clientId)
                      .eq("id", exComm.id);
                    if (delUpdErr) throw new Error(`Failed deleting commission cash adjustment item: ${delUpdErr.message}`);
                    changedPairs.push({ targetRowKey, periodYm: ym });
                  }
                }
              } else if (rawHasMarker) {
                changedPairs.push({ targetRowKey, periodYm: ym });
              }
              continue;
            }

            if (exComm?.id) {
              const isDedicatedComm =
                exComm.source_kind === "commission_auto" ||
                /^commission payout timing adjustment$/i.test(String(exComm.title || "").trim());
              if (isDedicatedComm) {
                const needsUpdate =
                  round2(toNum(exComm.amount, 0)) !== amt ||
                  exComm.source_kind !== commSourceKind ||
                  exComm.is_active === false ||
                  String(exComm.client_note || "") !== "" ||
                  rawHasMarker;
                if (needsUpdate) {
                  const { error: updAdjErr } = await supabase
                    .from("pulse_cash_adjustment_items")
                    .update({
                      amount: amt,
                      source_kind: commSourceKind,
                      title: "Commission payout timing adjustment",
                      client_note: "",
                      is_active: true,
                      updated_by: "commission_auto",
                    })
                    .eq("client_id", clientId)
                    .eq("id", exComm.id);
                  if (updAdjErr) throw new Error(`Failed updating commission cash adjustment item: ${updAdjErr.message}`);
                  changedPairs.push({ targetRowKey, periodYm: ym });
                }
              } else {
                const decomposed = decomposeAutoCommissionItem({
                  item: exComm,
                  rawFormula: rawCell?.formula || exComm.formula_expr || "",
                  rawSemFormula: rawCell?.semantic_formula || exComm.semantic_formula || "",
                  noteText: exComm.client_note || rawCell?.cell_note || "",
                });
                if (decomposed?.action === "replace") {
                  const nextRows = decomposed.items.map((x) =>
                    x.source_kind === "commission_auto" ? { ...x, amount: amt, source_kind: commSourceKind } : x
                  );
                  const { error: insNextErr } = await supabase.from("pulse_cash_adjustment_items").insert(nextRows);
                  if (insNextErr) throw new Error(`Failed inserting decomposed commission cash adjustment items: ${insNextErr.message}`);
                  const { error: delOldErr } = await supabase
                    .from("pulse_cash_adjustment_items")
                    .delete()
                    .eq("client_id", clientId)
                    .eq("id", exComm.id);
                  if (delOldErr) throw new Error(`Failed deleting previous commission cash adjustment item: ${delOldErr.message}`);
                  changedPairs.push({ targetRowKey, periodYm: ym });
                } else {
                  const { error: updAdjErr } = await supabase
                    .from("pulse_cash_adjustment_items")
                    .update({
                      amount: amt,
                      source_kind: commSourceKind,
                      title: "Commission payout timing adjustment",
                      client_note: "",
                      is_active: true,
                      updated_by: "commission_auto",
                    })
                    .eq("client_id", clientId)
                    .eq("id", exComm.id);
                  if (updAdjErr) throw new Error(`Failed updating commission cash adjustment item: ${updAdjErr.message}`);
                  changedPairs.push({ targetRowKey, periodYm: ym });
                }
              }
            } else {
              // Preserve any unmigrated legacy base adjustment on `(rNum, ym)` before inserting commission item
              if (allForYm.length === 0 && rawCell && !rawHasMarker) {
                const legacyBase = parseLegacyCashAdjustmentRowToVirtualItem(rawCell, {
                  pipelineScope: "both",
                });
                if (legacyBase) {
                  const { error: insLegacyErr } = await supabase.from("pulse_cash_adjustment_items").insert({
                    client_id: clientId,
                    client_name: clientName || tenantKeyInfo?.client_name || "",
                    schedule_id: null,
                    target_row_key: targetRowKey,
                    period_ym: ym,
                    pipeline_scope: "both",
                    effect_mode: legacyBase.effectMode || "delta",
                    source_kind: "legacy_backfill",
                    leg_role: null,
                    amount: round2(legacyBase.amount || 0),
                    formula_expr: legacyBase.formulaExpr || "",
                    semantic_formula: legacyBase.semanticFormula || "",
                    title: legacyBase.title || "Existing forecast adjustment",
                    client_note: legacyBase.clientNote || "",
                    internal_note: "",
                    is_active: true,
                    sort_order: 0,
                    created_by: "commission_auto",
                    updated_by: "commission_auto",
                  });
                  if (insLegacyErr) throw new Error(`Failed inserting legacy backfill cash adjustment item: ${insLegacyErr.message}`);
                }
              }
              const { error: insCommErr } = await supabase.from("pulse_cash_adjustment_items").insert({
                client_id: clientId,
                client_name: clientName || tenantKeyInfo?.client_name || "",
                schedule_id: null,
                target_row_key: targetRowKey,
                period_ym: ym,
                pipeline_scope: "both",
                effect_mode: "delta",
                source_kind: commSourceKind,
                leg_role: null,
                amount: amt,
                formula_expr: "",
                semantic_formula: "",
                title: "Commission payout timing adjustment",
                client_note: "",
                internal_note: "",
                is_active: true,
                sort_order: 50,
                created_by: "commission_auto",
                updated_by: "commission_auto",
              });
              if (insCommErr) throw new Error(`Failed inserting commission cash adjustment item: ${insCommErr.message}`);
              changedPairs.push({ targetRowKey, periodYm: ym });
            }
          }
        }

        if (changedPairs.length > 0) {
          await recompileClientCashCells({
            supabase,
            sbCtx: { clientId, clientName: clientName || tenantKeyInfo?.client_name || "" },
            pairs: changedPairs,
            commitEngine: false,
          });
          return { cashChanged: true };
        }
        return { cashChanged: false };
      }
    }
  } catch (composableCommErr) {
    console.warn(
      "[syncCommissionCashAdjustments_] Falling back to legacy path:",
      composableCommErr?.message || composableCommErr
    );
  }

  const toInsert = [];
  const toUpdate = [];
  const toDeleteIds = [];

  for (const rNum of [9, 17]) {
    const desiredMap = desiredByRowYm[rNum];
    const touchedYms = new Set([...desiredMap.keys()]);
    for (const r of existingRows) {
      if (Number(r?.sheet_row_num) === rNum && ISO_YM_RE.test(String(r?.period_ym || "").trim())) {
        touchedYms.add(String(r.period_ym).trim());
      }
    }

    for (const ym of [...touchedYms].sort()) {
      const colIdx = bridgeFyCalendar ? monthYmToCashColIdx(ym, bridgeFyCalendar) : -1;
      const ex = existingByRowYm.get(`${rNum}\0${ym}`) || null;
      const desiredOffset = desiredMap.has(ym) ? round2(desiredMap.get(ym)) : 0;
      const { hasMarker, prevOffset, manualNote } = parseAutoCommissionCashNote_(ex?.cell_note);

      if (!ex && Math.abs(desiredOffset) < 0.005) continue;
      if (ex && !hasMarker && Math.abs(desiredOffset) < 0.005) continue;

      if (Math.abs(desiredOffset) >= 0.005 && (!Number.isInteger(colIdx) || colIdx < 0) && !ex) {
        continue;
      }

      const rawFormula = String(ex?.formula || "").trim();
      const baseFormula = hasMarker ? stripCommissionFormulaOffset_(rawFormula) : rawFormula;
      const curNum = toNum(ex?.numeric_value, toNum(ex?.raw_value, 0));
      const baseNumeric = ex
        ? hasMarker
          ? round2(curNum - prevOffset)
          : round2(curNum)
        : 0;

      const effectiveColIdx =
        Number.isInteger(colIdx) && colIdx > 0
          ? colIdx
          : Number.isInteger(Number(ex?.sheet_col_idx)) && Number(ex?.sheet_col_idx) > 0
            ? Number(ex.sheet_col_idx)
            : null;
      const semanticCal = bridgeFyCalendar || fyCalendar || null;

      if (Math.abs(desiredOffset) < 0.005) {
        // Reverting / clearing this cell's auto offset
        if (baseFormula) {
          const restoredNum = evalSafeArithmeticFormula_(baseFormula);
          const nextNum = Number.isFinite(restoredNum) ? round2(restoredNum) : baseNumeric;
          const nextSemFormula = hasSemanticFormula
            ? compileCommissionCashSemanticFormula_(baseFormula, {
                rowNum: rNum,
                colIdx: effectiveColIdx,
                fyCalendar: semanticCal,
              })
            : "";
          toUpdate.push({
            id: ex.id,
            patch: {
              formula: baseFormula,
              raw_value: nextNum,
              numeric_value: nextNum,
              cell_note: manualNote,
              ...(hasSemanticFormula ? { semantic_formula: nextSemFormula } : {}),
            },
          });
        } else if (Math.abs(baseNumeric) >= 0.005 || manualNote !== "") {
          toUpdate.push({
            id: ex.id,
            patch: {
              formula: "",
              raw_value: baseNumeric,
              numeric_value: baseNumeric,
              cell_note: manualNote,
              ...(hasSemanticFormula ? { semantic_formula: "" } : {}),
            },
          });
        } else {
          toDeleteIds.push(ex.id);
        }
        continue;
      }

      const signStr = desiredOffset >= 0 ? "+" : "-";
      const absStr = Math.abs(desiredOffset).toFixed(2);
      const autoTag = `[Auto Commission Cash: ${signStr}${absStr}]`;
      const nextNote = manualNote ? `${manualNote}\n${autoTag}` : autoTag;

      let nextFormula = "";
      let nextSemFormula = "";
      let nextNumVal = round2(baseNumeric + desiredOffset);
      let nextRawVal = nextNumVal;

      if (baseFormula) {
        nextFormula = composeCommissionCashFormula_(baseFormula, desiredOffset);
        const evalRes = evalSafeArithmeticFormula_(nextFormula);
        nextNumVal = Number.isFinite(evalRes) ? round2(evalRes) : round2(baseNumeric + desiredOffset);
        nextRawVal = nextNumVal;
        nextSemFormula = hasSemanticFormula
          ? compileCommissionCashSemanticFormula_(nextFormula, {
              rowNum: rNum,
              colIdx: effectiveColIdx,
              fyCalendar: semanticCal,
            })
          : "";
      }

      if (ex) {
        const exRawIsFormula = typeof ex.raw_value === "string" && ex.raw_value.trim().startsWith("=");
        const exSemMatches = !hasSemanticFormula || String(ex.semantic_formula || "").trim() === nextSemFormula;
        if (
          hasMarker &&
          round2(prevOffset) === round2(desiredOffset) &&
          String(ex.formula || "").trim() === nextFormula &&
          String(ex.cell_note || "").trim() === nextNote &&
          round2(toNum(ex.numeric_value, NaN)) === round2(nextNumVal) &&
          !exRawIsFormula &&
          exSemMatches
        ) {
          continue;
        }
        toUpdate.push({
          id: ex.id,
          patch: {
            formula: nextFormula,
            raw_value: nextRawVal,
            numeric_value: nextNumVal,
            cell_note: nextNote,
            ...(hasSemanticFormula ? { semantic_formula: nextSemFormula } : {}),
          },
        });
      } else {
        const semMeta = CASH_ROW_TO_SEMANTIC[rNum] || { section: "primary", lineKey: rowLineDefaults[rNum] };
        toInsert.push({
          client_id: clientId,
          client_name: clientName || tenantKeyInfo?.client_name || "",
          sheet_row_num: rNum,
          sheet_col_idx: colIdx,
          period_ym: ym,
          line_key: rowLineDefaults[rNum],
          ...(hasSemanticCols
            ? { section_key: semMeta.section, semantic_line_key: semMeta.lineKey }
            : {}),
          formula: nextFormula,
          raw_value: nextRawVal,
          numeric_value: nextNumVal,
          cell_note: nextNote,
          ...(hasSemanticFormula ? { semantic_formula: nextSemFormula } : {}),
        });
      }
    }
  }

  let cashChanged = false;
  if (toDeleteIds.length > 0) {
    for (let i = 0; i < toDeleteIds.length; i += 200) {
      const { error: delErr } = await supabase
        .from("pulse_cash_adjustments")
        .delete()
        .eq("client_id", clientId)
        .in("id", toDeleteIds.slice(i, i + 200));
      if (delErr) throw new Error(`Failed deleting commission cash adjustments: ${delErr.message}`);
    }
    cashChanged = true;
  }
  if (toUpdate.length > 0) {
    await runChunkedParallel_(toUpdate, 10, async (upd) => {
      const { error: updErr } = await supabase
        .from("pulse_cash_adjustments")
        .update(upd.patch)
        .eq("client_id", clientId)
        .eq("id", upd.id);
      if (updErr) throw new Error(`Failed updating commission cash adjustment: ${updErr.message}`);
    });
    cashChanged = true;
  }
  if (toInsert.length > 0) {
    for (let i = 0; i < toInsert.length; i += 200) {
      const { error: insErr } = await supabase
        .from("pulse_cash_adjustments")
        .insert(toInsert.slice(i, i + 200));
      if (insErr) throw new Error(`Failed inserting commission cash adjustments: ${insErr.message}`);
    }
    cashChanged = true;
  }

  // Keep composable `pulse_cash_adjustment_items` in sync when Migration 0056 is active
  if (cashChanged) {
    try {
      const { checkCashAdjustmentsSchemaStatus } = await import("./cashAdjustmentsSchemaStatus.js");
      const adjSchema = await checkCashAdjustmentsSchemaStatus(supabase);
      if (adjSchema.schemaReady) {
        const commSourceKind = adjSchema.itemsMetadataReady ? "commission_auto" : "legacy_backfill";
        const targetPairs = [
          { rNum: 9, targetRowKey: "salaries_adjustment" },
          { rNum: 17, targetRowKey: "other_expenses_adjustment" },
        ];
        for (const { rNum, targetRowKey } of targetPairs) {
          const desiredMap = desiredByRowYm[rNum];
          const { data: existingCommItems } = await supabase
            .from("pulse_cash_adjustment_items")
            .select("id, period_ym, amount, source_kind, title, client_note, is_active")
            .eq("client_id", clientId)
            .eq("target_row_key", targetRowKey)
            .limit(500);
          const byYm = new Map();
          for (const ex of existingCommItems || []) {
            if (
              ex.source_kind === "commission_auto" ||
              /commission payout timing adjustment|\[Auto Commission Cash:/i.test(String(ex.title || ""))
            ) {
              byYm.set(ex.period_ym, ex);
            }
          }
          const allYms = new Set([...desiredMap.keys(), ...byYm.keys()]);
          for (const ym of allYms) {
            if (!ISO_YM_RE.test(ym)) continue;
            const amt = desiredMap.has(ym) ? round2(desiredMap.get(ym)) : 0;
            const ex = byYm.get(ym) || null;
            if (Math.abs(amt) < 0.005) {
              if (ex?.id) {
                const { error: delAdjErr } = await supabase
                  .from("pulse_cash_adjustment_items")
                  .delete()
                  .eq("client_id", clientId)
                  .eq("id", ex.id);
                if (delAdjErr) throw new Error(`Failed deleting commission cash adjustment item: ${delAdjErr.message}`);
              }
              continue;
            }
            if (ex?.id) {
              const { error: updAdjErr } = await supabase
                .from("pulse_cash_adjustment_items")
                .update({
                  amount: amt,
                  source_kind: commSourceKind,
                  is_active: true,
                  updated_by: "commission_auto",
                })
                .eq("client_id", clientId)
                .eq("id", ex.id);
              if (updAdjErr) throw new Error(`Failed updating commission cash adjustment item: ${updAdjErr.message}`);
            } else {
              const { error: insAdjErr } = await supabase.from("pulse_cash_adjustment_items").insert({
                client_id: clientId,
                client_name: clientName || tenantKeyInfo?.client_name || "",
                schedule_id: null,
                target_row_key: targetRowKey,
                period_ym: ym,
                pipeline_scope: "both",
                effect_mode: "delta",
                source_kind: commSourceKind,
                leg_role: null,
                amount: amt,
                formula_expr: "",
                semantic_formula: "",
                title: "Commission payout timing adjustment",
                client_note: "",
                internal_note: "",
                is_active: true,
                sort_order: 50,
                created_by: "commission_auto",
                updated_by: "commission_auto",
              });
              if (insAdjErr) throw new Error(`Failed inserting commission cash adjustment item: ${insAdjErr.message}`);
            }
          }
        }
      }
    } catch (commSyncErr) {
      console.warn("[syncCommissionCashAdjustments_] Non-fatal composable sync warning:", commSyncErr?.message || commSyncErr);
    }
  }

  return { cashChanged };
}

// ============================================================================
// CORE SYNC ORCHESTRATOR (CALLED BEFORE CALC ENGINE PERSIST OR ON MUTATION)
// ============================================================================

/**
 * Rebuilds commission instalments for a client and projects them into
 * dedicated `pulse_employees` commission rows and `pulse_outgoing_items`
 * (`Other costs - delivery` / `Other costs - non-delivery`).
 * Never runs writes when Migration `0050` is not yet applied.
 */
export async function syncClientCommissionsBeforeRecalc(supabase, clientId, { clientName = "", todayYmd: todayYmdOpt = "" } = {}) {
  if (!supabase || !clientId) return { ok: true, skipped: true, reason: "missing_args", dirtyDomains: [] };
  const schema = await checkCommissionsSchemaStatus(supabase);
  if (!schema.schemaReady) {
    return { ok: true, skipped: true, reason: "schema_not_ready", dirtyDomains: [] };
  }

  // Lightweight fast-path check: skip full load if client has zero agreements and zero prior projections
  const [agrRes, empFastRes, outFastRes] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_commissions")
        .select("*")
        .eq("client_id", clientId)
        .order("sort_order", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    supabase.from("pulse_employees").select("id, raw_scalars").eq("client_id", clientId),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_outgoing_items")
        .select("id, name, section, raw_scalars")
        .eq("client_id", clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);
  if (agrRes.error) {
    if (isMissingCommissionsSchemaError(agrRes.error)) {
      return { ok: true, skipped: true, reason: "schema_not_ready", dirtyDomains: [] };
    }
    throw new Error(`Failed loading job commissions: ${agrRes.error.message}`);
  }

  const agreements = agrRes.data || [];
  const hasPrevSalProj = (empFastRes.data || []).some(
    (e) =>
      isSystemCommissionEmployeeRow(e) ||
      (e?.raw_scalars?._commissionForecastByYm && Object.keys(e.raw_scalars._commissionForecastByYm).length > 0)
  );
  const hasPrevOutProj = (outFastRes.data || []).some(
    (o) =>
      isAnySystemCommissionExpenseRow_(o) ||
      (o?.raw_scalars?._commissionProjectedByYm && Object.keys(o.raw_scalars._commissionProjectedByYm).length > 0)
  );

  let hasPrevCashAdj = false;
  if (agreements.length === 0 && !hasPrevSalProj && !hasPrevOutProj) {
    try {
      const cashFastRes = await fetchAllPagedRows(() =>
        supabase
          .from("pulse_cash_adjustments")
          .select("id, sheet_row_num, cell_note")
          .eq("client_id", clientId)
          .in("sheet_row_num", [9, 17]).order("id", { ascending: true })
      );
      if (cashFastRes?.error) {
        hasPrevCashAdj = false;
      } else {
        hasPrevCashAdj = (cashFastRes?.data || []).some((r) => AUTO_COMM_CASH_NOTE_RE.test(String(r?.cell_note || "")));
      }
    } catch {
      hasPrevCashAdj = false;
    }
  }

  if (agreements.length === 0 && !hasPrevSalProj && !hasPrevOutProj && !hasPrevCashAdj) {
    return { ok: true, skipped: true, reason: "no_commissions", dirtyDomains: [] };
  }

  const [
    tenantKeyInfo,
    ymLookups,
    jobsRes,
    invoicesRes,
    seriesRes,
    periodsRes,
    accInvRes,
    accCostsRes,
    instRes,
    empFullRes,
    outgFullRes,
    contrEntriesRes,
    vatActRes,
    outPeriodTxnsRes,
    nbToFindRes,
  ] = await Promise.all([
    loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
    loadClientYmLookups_({ clientId, clientName }, supabase).catch(() => null),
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
    (async () => {
      try {
        return await fetchAllPagedRows((from, to) =>
          supabase.from("accounting_direct_costs").select("id, txn_date").eq("client_id", clientId).order("id", { ascending: true }).range(from, to)
        );
      } catch {
        return { data: [] };
      }
    })(),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_commission_instalments")
        .select("*")
        .eq("client_id", clientId)
        .order("instalment_index", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    supabase.from("pulse_employees").select("*").eq("client_id", clientId),
    fetchAllPagedRows((from, to) =>
      supabase.from("pulse_outgoing_items").select("*").eq("client_id", clientId).order("id", { ascending: true }).range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase.from("pulse_contractor_entries").select("*").eq("client_id", clientId).order("id", { ascending: true }).range(from, to)
    ),
    (async () => {
      try {
        return await supabase.from("pulse_vat_period_actuals").select("period_ym, is_reconciled").eq("client_id", clientId);
      } catch {
        return { data: [] };
      }
    })(),
    (async () => {
      try {
        return await fetchAllPagedRows(() =>
          supabase.from("pulse_outgoing_period_transactions").select("period_ym").eq("client_id", clientId).order("id", { ascending: true })
        );
      } catch {
        return { data: [] };
      }
    })(),
    (async () => {
      try {
        return await supabase.from("pulse_nb_to_find").select("salaries_rollups").eq("client_id", clientId).maybeSingle();
      } catch {
        return { data: null };
      }
    })(),
  ]);

  if (jobsRes.error) throw new Error(`Failed loading jobs for commissions: ${jobsRes.error.message}`);
  if (instRes.error) throw new Error(`Failed loading commission instalments: ${instRes.error.message}`);

  const jobs = jobsRes.data || [];
  const invoices = invoicesRes.data || [];
  const retainerSeries = seriesRes.data || [];
  const retainerPeriods = periodsRes.data || [];
  const accountingInvoices = accInvRes.data || [];
  const existingInstalments = instRes.data || [];
  const employees = empFullRes.data || [];
  const outgoingItems = outgFullRes.data || [];
  const contractorEntries = contrEntriesRes.data || [];
  const closedActualYms = buildClosedActualMonthsSet(vatActRes?.data || [], outPeriodTxnsRes?.data || []);

  await autoPromoteCopiedPipelineCommissions_({
    supabase,
    clientId,
    agreements,
    jobs,
    retainerSeries,
  });

  const clientConfig = normalizeClientCommissionsConfig(tenantKeyInfo?.key_info_extra?.commissions);
  const jobsById = new Map(jobs.map((j) => [j.id, j]));
  const seriesById = new Map(retainerSeries.map((s) => [s.id, s]));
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

  const todayYmd = /^\d{4}-\d{2}-\d{2}$/.test(todayYmdOpt) ? todayYmdOpt : getTodayLondonYmd();
  const nextAllInstalments = [];
  const instIdsToDelete = [];
  const instRowsToUpdate = [];
  const instRowsToInsert = [];

  for (const agr of agreements) {
    const job = agr.job_id ? jobsById.get(agr.job_id) || null : null;
    const series = agr.retainer_series_id
      ? seriesById.get(agr.retainer_series_id) || null
      : job?.retainer_series_id
        ? seriesById.get(job.retainer_series_id) || null
        : null;
    const seriesPeriods = series ? periodsBySeriesId.get(series.id) || [] : [];
    const seriesJobs = series ? jobsBySeriesId.get(series.id) || [] : [];
    const jobInvs = job ? invoicesByJobId.get(job.id) || [] : [];
    const contractorItem = agr.outgoing_item_id ? outgoingById.get(agr.outgoing_item_id) || null : null;
    const prevInsts = existingInstByCommId.get(agr.id) || [];

    const computed = generateCommissionInstalments({
      agreement: agr,
      job,
      retainerSeries: series,
      retainerPeriods: seriesPeriods,
      seriesJobs,
      invoices: jobInvs,
      invoicesByJobId,
      accountingInvoicesById: accInvById,
      existingInstalments: prevInsts,
      clientConfig,
      contractorItem,
      tenantKeyInfo: tenantKeyInfo || {},
      todayYmd,
    });

    const prevById = new Map(prevInsts.map((i) => [i.id, i]));
    const keptIds = new Set();

    for (const c of computed) {
      if (c.id && prevById.has(c.id)) {
        keptIds.add(c.id);
        const old = prevById.get(c.id);
        const changed =
          old.job_id !== c.job_id ||
          old.retainer_period_id !== c.retainer_period_id ||
          old.job_invoice_id !== c.job_invoice_id ||
          Number(old.instalment_index) !== Number(c.instalment_index) ||
          old.status !== c.status ||
          old.trigger_date !== c.trigger_date ||
          old.scheduled_ym !== c.scheduled_ym ||
          old.payment_date !== c.payment_date ||
          round2(old.unweighted_amount) !== round2(c.unweighted_amount) ||
          Number(old.likelihood_pct) !== Number(c.likelihood_pct) ||
          round2(old.effective_amount) !== round2(c.effective_amount) ||
          old.description !== c.description;
        if (changed && !c.is_locked) {
          instRowsToUpdate.push({
            id: c.id,
            patch: {
              job_id: c.job_id,
              retainer_period_id: c.retainer_period_id,
              job_invoice_id: c.job_invoice_id,
              instalment_index: c.instalment_index,
              status: c.status,
              trigger_date: c.trigger_date,
              scheduled_ym: c.scheduled_ym,
              payment_date: c.payment_date,
              unweighted_amount: c.unweighted_amount,
              likelihood_pct: c.likelihood_pct,
              effective_amount: c.effective_amount,
              description: c.description,
            },
          });
        }
        nextAllInstalments.push(c);
      } else {
        instRowsToInsert.push({
          client_id: clientId,
          client_name: clientName || agr.client_name || "",
          commission_id: agr.id,
          job_id: c.job_id,
          retainer_period_id: c.retainer_period_id,
          job_invoice_id: c.job_invoice_id,
          accounting_direct_cost_id: c.accounting_direct_cost_id || null,
          instalment_index: c.instalment_index,
          status: c.status,
          trigger_date: c.trigger_date,
          scheduled_ym: c.scheduled_ym,
          payment_date: c.payment_date,
          unweighted_amount: c.unweighted_amount,
          likelihood_pct: c.likelihood_pct,
          effective_amount: c.effective_amount,
          is_manual_override: Boolean(c.is_manual_override),
          override_ym: c.override_ym || "",
          override_payment_date: c.override_payment_date || "",
          override_amount: c.override_amount ?? null,
          paid_month_ym: c.paid_month_ym || "",
          paid_date: c.paid_date || "",
          external_bill_id: c.external_bill_id || "",
          description: c.description || "",
        });
      }
    }

    for (const old of prevInsts) {
      if (!keptIds.has(old.id)) instIdsToDelete.push(old.id);
    }
  }

  // Delete orphan instalments whose commission agreement no longer exists
  const activeCommIds = new Set(agreements.map((a) => a.id));
  for (const old of existingInstalments) {
    if (!activeCommIds.has(old.commission_id)) instIdsToDelete.push(old.id);
  }

  if (instIdsToDelete.length > 0) {
    for (let i = 0; i < instIdsToDelete.length; i += 200) {
      const chunk = instIdsToDelete.slice(i, i + 200);
      const { error: delEntErr } = await supabase
        .from("pulse_contractor_entries")
        .delete()
        .eq("client_id", clientId)
        .in("commission_instalment_id", chunk);
      if (delEntErr) throw new Error(`Failed deleting obsolete commission contractor entries: ${delEntErr.message}`);
      const { error: delInstErr } = await supabase
        .from("pulse_job_commission_instalments")
        .delete()
        .eq("client_id", clientId)
        .in("id", chunk);
      if (delInstErr) throw new Error(`Failed deleting obsolete commission instalments: ${delInstErr.message}`);
    }
  }

  await runChunkedParallel_(instRowsToUpdate, 10, async (upd) => {
    const { error: updErr } = await supabase
      .from("pulse_job_commission_instalments")
      .update(upd.patch)
      .eq("client_id", clientId)
      .eq("id", upd.id);
    if (updErr) throw new Error(`Failed updating commission instalment ${upd.id}: ${updErr.message}`);
  });

  if (instRowsToInsert.length > 0) {
    for (let i = 0; i < instRowsToInsert.length; i += 200) {
      const chunk = instRowsToInsert.slice(i, i + 200);
      const { data: insertedRows, error: insErr } = await supabase
        .from("pulse_job_commission_instalments")
        .insert(chunk)
        .select("*");
      if (insErr) throw new Error(`Failed inserting commission instalments: ${insErr.message}`);
      if (Array.isArray(insertedRows)) nextAllInstalments.push(...insertedRows);
    }
  }

  const agreementsById = new Map(agreements.map((a) => [a.id, a]));
  const accCostsById = new Map(
    (accCostsRes?.data || []).filter((c) => c?.id).map((c) => [String(c.id), c])
  );
  const resolvedClientName = clientName || tenantKeyInfo?.client_name || "";

  const [salProjRes, extProjRes] = await Promise.all([
    projectEmployeeCommissionsToSalaries_({
      supabase,
      clientId,
      clientName: resolvedClientName,
      employees,
      instalments: nextAllInstalments,
      agreements,
      agreementsById,
      jobsById,
      seriesById,
      periodsBySeriesId,
      jobsBySeriesId,
      tenantKeyInfo,
      ymLookups,
      clientConfig,
      todayYmd,
    }),
    projectExternalCommissionsToExpenses_({
      supabase,
      clientId,
      clientName: resolvedClientName,
      outgoingItems,
      contractorEntries,
      instalments: nextAllInstalments,
      agreementsById,
      jobsById,
      ymLookups,
      closedActualYms,
      todayYmd,
    }),
  ]);

  const { phasingChanged, externalPhasingByBucketYm } = await syncExternalCommissionPhasingRows_({
    supabase,
    clientId,
    clientName: resolvedClientName,
    clientConfig,
    tenantKeyInfo,
    ymLookups,
    agreements,
    instalments: nextAllInstalments,
    outgoingItems,
    jobsById,
    seriesById,
    periodsBySeriesId,
    jobsBySeriesId,
    closedActualYms,
    openProjectedByItemId: extProjRes.openProjectedByItemId,
    accCostsById,
    todayYmd,
  });

  const adjStatus = await checkEmployeeAdjustmentsSchemaStatus(supabase).catch(() => ({ schemaReady: false }));
  const liveEmployeeAdjustments = adjStatus.schemaReady
    ? await Promise.resolve(
        supabase
          .from("pulse_employee_adjustments")
          .select("id, client_id, scope, employee_id, sheet_row_num, adjustment_type, label, start_date, end_date, enabled, config")
          .eq("client_id", clientId)
          .eq("scope", "live")
          .eq("enabled", true)
          .limit(500)
      ).then((r) => (Array.isArray(r?.data) ? r.data : []), () => [])
    : [];

  const { empExpenseChanged } = await syncEmployeeCommissionExpenseRows_({
    supabase,
    clientId,
    clientName: resolvedClientName,
    tenantKeyInfo,
    ymLookups,
    employees,
    outgoingItems,
    nbToFindMeta: nbToFindRes?.data?.salaries_rollups || null,
    liveEmployeeAdjustments,
  });

  const { cashChanged } = await syncCommissionCashAdjustments_({
    supabase,
    clientId,
    clientName: resolvedClientName,
    clientConfig,
    tenantKeyInfo,
    nbToFindMeta: nbToFindRes?.data?.salaries_rollups || null,
    employees,
    phasedSysRowsByBucket: salProjRes.phasedSysRowsByBucket,
    payoutSysRowsByBucket: salProjRes.payoutSysRowsByBucket,
    externalPhasingByBucketYm,
  });

  const dirtyDomains = [];
  if (salProjRes.employeesChanged) dirtyDomains.push("salaries");
  if (extProjRes.contractorsChanged || phasingChanged || empExpenseChanged) dirtyDomains.push("outgoings");
  if (cashChanged) dirtyDomains.push("cash");

  return {
    ok: true,
    skipped: false,
    employeesChanged: salProjRes.employeesChanged,
    contractorsChanged: extProjRes.contractorsChanged,
    phasingChanged,
    empExpenseChanged,
    cashChanged,
    dirtyDomains,
  };
}

export {
  isSystemCommissionPhasingExpenseRow,
  isSystemEmployeeCommissionExpenseRow,
} from "./commissionsSharedHelpers.js";

export {
  deleteClientCommissionPayeeAlias,
  deleteClientJobCommission,
  loadClientCommissionsPayload,
  loadClientJobCommissionTotalsMap,
  loadClientPayrollCommissionsPromptForMonth,
  loadEomPayableCommissionsSummaryByClient,
  overrideClientCommissionInstalments,
  reconcileClientContractorCommissionBills,
  reconcileClientCrmCommissions,
  reconcileClientInvoiceCommissionTriggers,
  redactCommissionsPayloadForUser,
  saveClientCommissionsSettings,
  upsertClientCommissionPayeeAlias,
  upsertClientJobCommission,
} from "./commissionsCrudAndReconcileService.js";

export {
  buildPortalCommissionExpenseBreakdown,
  buildPortalScenarioCommissionsModel,
} from "./commissionsPortalModelsService.js";
