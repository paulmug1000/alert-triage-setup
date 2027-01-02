/**
 * ============================================================================
 * FLEET-WIDE CLIENT SETTINGS MATRIX SERVICE
 * ============================================================================
 * Server-only service powering the Admin-only Client settings matrix view:
 *   - `getFleetClientSettingsMatrix`: loads every non-archived client's current
 *     settings and read-only summaries via 5 parallel paginated SQL queries
 *     (zero Google Sheets API calls).
 *   - `applyFleetClientSettingsUpdates`: validates, applies cross-field guards,
 *     commits individual and bulk edits in bounded batches of 3, runs targeted
 *     recalculations / cache invalidation / live Sheet Bridge syncs, and logs
 *     an audit entry.
 * ============================================================================
 */

import { fetchAllPagedRows, getSupabaseAdmin } from "./supabaseClient.js";
import { getGlobalSettings, saveGlobalSettings } from "./globalSettingsService.js";
import {
  cloneNewClientDefaultsProfile,
  deriveWave10NbDualDirectCostsPcts,
  normalizeNewClientDefaults,
} from "../utils/newClientDefaultsConfig.js";
import {
  invalidateClientSettingsCaches_,
  saveClientSettings,
} from "./clientSettingsService.js";
import { invalidateTenantKeyInfoCache } from "./tenantKeyInfoService.js";
import { checkDirectCostsV2SchemaStatus } from "./directCostsV2SchemaStatus.js";
import {
  formatJobCostingPctDisplay,
  normalizeJobCostingPct,
  parseJobCostingPctInput,
  resolveDirectCostsSettings,
} from "./calcEngine/wave10DirectCostsVersion.js";
import { patchTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { saveNBToFindSettingsDirect } from "./relationalWorkspaceCashService.js";
import { recalculateClientPureRelational } from "./calcEngine/pureRelationalCalcEngine.js";
import { invalidateClientRelationalFinancialsCache } from "./relationalFinancialsService.js";
import { invalidateClientRelationalMasterCache } from "./relationalMasterService.js";
import { invalidateMasterEngineCache } from "./masterEngineService.js";
import { logPmaActivity } from "./pmaLogger.js";
import {
  FLEET_EDITABLE_SETTINGS_BY_ID,
  FLEET_SETTINGS_CATALOG,
  buildFleetTemplateMatrixEntries,
  isFleetTemplateEditableField,
  normalizeFleetSettingValue,
  normalizeFleetSettingValueForColumn,
} from "../utils/fleetClientSettingsCatalog.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/fleetClientSettingsService.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const TKI_SELECT_COLUMNS = [
  "client_id",
  "client_name",
  "normalized_key",
  "fy_start_date",
  "fy_count",
  "primary_currency",
  "currency_symbol",
  "thousands_separator",
  "vat_quarters",
  "vat_payment_scheme",
  "vat_rate",
  "tax_payment_method",
  "paye_cycle",
  "employment_allowance_eligible",
  "employment_allowance_amount",
  "cashflow_contractors_method",
  "use_gross_profit_method",
  "revenue_spread_method",
  "uneven_split",
  "hours_per_workday",
  "personal_income_tax_managed",
  "external_sheet_linking",
  "revenue_or_income_mode",
  "direct_costs_mode",
  "profit_share_pct",
  "profit_share_accrual",
  "profit_share_payment",
  "making_up_cos_pct",
  "job_costing_style",
  "standard_charge_out_rate",
  "contractor_day_rate",
  "accounting_tool",
  "crm_tool",
  "crm_drives",
  "recharged_expenses_delivery_pct",
  "no_end_date_retainer_months",
  "date_adjustment_rules",
  "kpi_colour_rules",
  "automation_config",
  "portal_feature_flags",
  "key_info_extra",
  "tracked_bank_accounts",
  "tracked_non_cash_accounts",
  "contractor_categories",
  "passthrough_categories",
  "accounting_category_mappings",
  "crm_field_mappings",
  "crm_status_mappings",
  "product_lines",
  "product_line_mappings",
  "lead_source_mappings",
  "expected_payment_date_mode",
  "connector_state",
].join(", ");

const CLIENT_SELECT_COLUMNS =
  "id, client_name, normalized_key, status, master_sheet_id, client_sheet_id, metadata";

const SCHED_SELECT_COLUMNS =
  "client_id, client_name, automation_enabled, inv_freq, crm_freq, exp_freq";

const NB_SELECT_COLUMNS =
  "client_id, client_name, use_targets, use_budget_for_targets, direct_costs_pct, budget_rollups, field_notes";

const OUTGOING_112_SELECT_COLUMNS =
  "client_id, client_name, sheet_row_num, name, raw_scalars";

/**
 * @param {string} msg
 * @param {number} statusCode
 */
function createHttpError_(msg, statusCode = 400) {
  return Object.assign(new Error(msg), { statusCode });
}

/**
 * @param {any} raw
 * @returns {number}
 */
function parseRatioFromPercentStr_(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return 0;
  const cleaned = s.replace(/%/g, "").trim();
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return 0;
  const ratio = s.endsWith("%") || n > 1 ? n / 100 : n;
  return Math.max(0, Math.min(1, Math.round(ratio * 1e6) / 1e6));
}

/**
 * @param {any} raw
 * @param {string} fallback
 * @returns {string}
 */
function fmtPct_(raw, fallback = "0%") {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  return normalizeFleetSettingValue(
    FLEET_EDITABLE_SETTINGS_BY_ID["main.vatRate"],
    raw,
    fallback
  );
}

/**
 * @param {any} val
 * @param {string} [fallback="No"]
 * @returns {"Yes" | "No"}
 */
function toYesNo_(val, fallback = "No") {
  if (val === true) return "Yes";
  if (val === false) return "No";
  if (val === undefined || val === null || String(val).trim() === "") {
    return fallback === "Yes" ? "Yes" : "No";
  }
  return String(val).trim().toLowerCase() === "yes" ||
    String(val).trim().toLowerCase() === "true" ||
    String(val).trim() === "1"
    ? "Yes"
    : "No";
}

/**
 * @param {any} mappings
 * @returns {number}
 */
function countAccountingMappings_(mappings) {
  if (!mappings || typeof mappings !== "object") return 0;
  let total = 0;
  for (const val of Object.values(mappings)) {
    if (Array.isArray(val)) total += val.length;
  }
  return total;
}

/**
 * @param {any} tki
 * @returns {string}
 */
function resolveDefaultDealType_(tki) {
  const crmListRow1 = tki?.connector_state?.crm_list_config?.headerRows?.[1];
  if (Array.isArray(crmListRow1) && String(crmListRow1[9] ?? "").trim()) {
    return String(crmListRow1[9]).trim();
  }
  const fmRule = tki?.crm_field_mappings?.projectRetainer?.formatRule;
  if (fmRule && String(fmRule).trim()) {
    return String(fmRule).trim();
  }
  return "From CRM";
}

/**
 * @param {any} clientRow
 * @param {any} tki
 * @param {any} sched
 * @param {any} nb
 * @param {any} out112
 * @param {any} defaultKpiColourRules
 */
function buildClientMatrixEntry_(clientRow, tki, sched, nb, out112, defaultKpiColourRules) {
  const meta =
    clientRow?.metadata && typeof clientRow.metadata === "object"
      ? clientRow.metadata
      : {};
  const extra =
    tki?.key_info_extra && typeof tki.key_info_extra === "object"
      ? tki.key_info_extra
      : {};
  const da =
    tki?.date_adjustment_rules && typeof tki.date_adjustment_rules === "object"
      ? tki.date_adjustment_rules
      : {};
  const auto =
    tki?.automation_config && typeof tki.automation_config === "object"
      ? tki.automation_config
      : {};
  const inv = auto.invoices && typeof auto.invoices === "object" ? auto.invoices : {};
  const invDisc =
    inv.discrepancies && typeof inv.discrepancies === "object" ? inv.discrepancies : {};
  const exp = auto.expenses && typeof auto.expenses === "object" ? auto.expenses : {};
  const expDisc =
    exp.discrepancies && typeof exp.discrepancies === "object" ? exp.discrepancies : {};
  const crmAuto = auto.crm && typeof auto.crm === "object" ? auto.crm : {};
  const freqs =
    auto.frequencies && typeof auto.frequencies === "object" ? auto.frequencies : {};
  const pFlags =
    tki?.portal_feature_flags && typeof tki.portal_feature_flags === "object"
      ? tki.portal_feature_flags
      : {};
  const kpi =
    tki?.kpi_colour_rules && typeof tki.kpi_colour_rules === "object" && !Array.isArray(tki.kpi_colour_rules)
      ? tki.kpi_colour_rules
      : defaultKpiColourRules || {};

  const out112Raw = out112?.raw_scalars?.["0"] ?? out112?.name;
  const makingUpCosRaw =
    out112Raw !== undefined && out112Raw !== null && String(out112Raw).trim() !== ""
      ? out112Raw
      : tki?.making_up_cos_pct;

  const revFocus = String(tki?.revenue_or_income_mode || "Revenue").trim() || "Revenue";
  const dcCfgV10 = resolveDirectCostsSettings(tki || {});
  const dcMode =
    revFocus === "Income"
      ? "Pass-through"
      : String(tki?.direct_costs_mode || "Contractors").trim() === "Pass-through"
        ? "Pass-through"
        : "Contractors";

  const isSelfServe =
    meta.selfServeEdition === true || meta.onboardingSource === "self_serve";
  const isSetupMode =
    meta.setupMode === true || (meta.pulseLive !== true && meta.setupMode !== false && meta.setupMode === true);
  const isSandboxTest = meta.isSandboxTest === true;
  const sheetBridgeMode = String(meta.sheet_bridge_mode || "off").trim().toLowerCase();

  /** @type {Record<string, any>} */
  const rawValues = {
    "main.pulseStartDate": String(tki?.fy_start_date || "").trim() || "Not set",
    "main.fyCount": tki?.fy_count ?? 3,
    "main.primaryCurrency": tki?.primary_currency || "GBP",
    "main.vatQuarters": tki?.vat_quarters || "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    "main.vatPaymentScheme": tki?.vat_payment_scheme || "Accrual",
    "main.vatRate": tki?.vat_rate ?? 0.2,
    "main.payeCycle": tki?.paye_cycle || "Monthly",
    "main.employmentAllowanceEligible": tki?.employment_allowance_eligible || "No",
    "main.employmentAllowanceAmount": tki?.employment_allowance_amount ?? 0,
    "main.employmentAllowanceOpeningBalance": extra.employmentAllowanceOpeningBalance ?? "",
    "main.smallEmployersReliefEligible": extra.smallEmployersReliefEligible || "No",
    "main.defaultMaternityPolicy":
      extra.defaultMaternityPolicy?.enabled === true ? "Enhanced" : "Statutory",
    "main.contractorsHandling": tki?.cashflow_contractors_method || "Notes metadata",
    "main.useGrossProfitMethod": tki?.use_gross_profit_method || "Yes",
    "main.revenueSpreadMethod": tki?.revenue_spread_method || "EvenByMonth",
    "main.unevenSplit": tki?.uneven_split || "Yes",
    "main.hoursPerWorkday": tki?.hours_per_workday ?? 7.5,
    "main.personalIncomeTaxManaged": tki?.personal_income_tax_managed || "Yes",
    "main.externalSheetLinking": tki?.external_sheet_linking || "No",
    "customisation.revenueFocus": revFocus,
    "customisation.directCostsMode": dcMode,
    "customisation.useDirectContractorCosts": dcCfgV10.useDirectContractorCosts ? "Yes" : "No",
    "customisation.useDirectPassthroughCosts": dcCfgV10.useDirectPassthroughCosts ? "Yes" : "No",
    "jobs.jobCostingPct": dcCfgV10.jobCostingPct,
    "customisation.taxPaymentMethod": tki?.tax_payment_method || "Standard",
    "customisation.currencySymbol": tki?.currency_symbol || "£",
    "customisation.thousandsSeparator": tki?.thousands_separator || ",",
    "customisation.profitSharePercent": tki?.profit_share_pct ?? 0,
    "customisation.profitShareAccrual": tki?.profit_share_accrual || "Monthly",
    "customisation.profitSharePayment": tki?.profit_share_payment || "YearlyM13",
    "jobs.jobCostingStyle": tki?.job_costing_style || "Standard",
    "jobs.standardChargeOutRate": tki?.standard_charge_out_rate ?? 2750,
    "jobs.contractorDayRate": tki?.contractor_day_rate ?? 2000,
    "accounting.toolInUse": tki?.accounting_tool || meta.accountingTool || "None",
    "crm.toolInUse": tki?.crm_tool || meta.crmTool || "None",
    "crm.crmDrives": tki?.crm_drives || meta.crmDrives || "NA",
    "customisation.makingUpCostOfSalePercent": makingUpCosRaw ?? 0,
    "customisation.kpiModeSummary": extra.kpiParentFormula ? "Global default" : "Custom",
    "kpi.grossProfit.greenAbove": kpi.grossProfit?.greenAbove ?? defaultKpiColourRules?.grossProfit?.greenAbove ?? 0.495,
    "kpi.grossProfit.orangeAbove": kpi.grossProfit?.orangeAbove ?? defaultKpiColourRules?.grossProfit?.orangeAbove ?? 0.445,
    "kpi.overheads.redAbove": kpi.overheads?.redAbove ?? defaultKpiColourRules?.overheads?.redAbove ?? 0.309,
    "kpi.overheads.greenAbove": kpi.overheads?.greenAbove ?? defaultKpiColourRules?.overheads?.greenAbove ?? 0,
    "kpi.operatingProfit.greenAbove": kpi.operatingProfit?.greenAbove ?? defaultKpiColourRules?.operatingProfit?.greenAbove ?? 0.145,
    "kpi.operatingProfit.orangeAbove": kpi.operatingProfit?.orangeAbove ?? defaultKpiColourRules?.operatingProfit?.orangeAbove ?? 0.05,
    "kpi.staffCostsRatio.redAbove": kpi.staffCostsRatio?.redAbove ?? defaultKpiColourRules?.staffCostsRatio?.redAbove ?? 0.705,
    "kpi.staffCostsRatio.orangeAbove": kpi.staffCostsRatio?.orangeAbove ?? defaultKpiColourRules?.staffCostsRatio?.orangeAbove ?? 0.66,
    "kpi.staffCostsRatio.greenAbove": kpi.staffCostsRatio?.greenAbove ?? defaultKpiColourRules?.staffCostsRatio?.greenAbove ?? 0.54,
    "accounting.rechargedExpensesDeliveryPct":
      Number(tki?.recharged_expenses_delivery_pct ?? 1) === 0 ? "0%" : "100%",
    "accounting.invoiceNumberFormatting": auto.invoiceNumberFormatting || "StripPre",
    "accounting.cashBankAccountsSummary": `${Array.isArray(tki?.tracked_bank_accounts) ? tki.tracked_bank_accounts.length : 0} linked`,
    "accounting.taxReserveBankAccountsSummary": `${Array.isArray(extra.trackedTaxReserveAccounts) ? extra.trackedTaxReserveAccounts.length : 0} linked`,
    "accounting.nonCashBankAccountsSummary": `${Array.isArray(tki?.tracked_non_cash_accounts) ? tki.tracked_non_cash_accounts.length : 0} linked`,
    "accounting.manualCategoriesSummary": `${(Array.isArray(tki?.contractor_categories) ? tki.contractor_categories.length : 0) + (Array.isArray(tki?.passthrough_categories) ? tki.passthrough_categories.length : 0)} cats`,
    "accounting.plMappingsSummary": `${countAccountingMappings_(tki?.accounting_category_mappings)} mapped`,
    "crm.defaultDealType": resolveDefaultDealType_(tki),
    "crm.fieldMappingsSummary": `${tki?.crm_field_mappings && typeof tki.crm_field_mappings === "object" ? Object.values(tki.crm_field_mappings).filter((v) => v && v.crmField).length : 0} mapped`,
    "crm.jobDefinitionsSummary": auto.crmJobDefinitions?.confirmedOperator || "Or",
    "crm.statusMappingsSummary": `${Array.isArray(tki?.crm_status_mappings) ? tki.crm_status_mappings.length : 0} stages`,
    "jobs.noEndDateRetainerMonths": da.noEndDateRetainerMonths ?? tki?.no_end_date_retainer_months ?? 18,
    "jobs.projectStartDate": da.projectStartDate || "",
    "jobs.projectEndDate": da.projectEndDate || "",
    "jobs.retainerDates": da.retainerDates || "",
    "jobs.retainerDur": da.retainerDur || "",
    "jobs.moveCrmDatesIfPast": da.moveCrmDatesIfPast || "",
    "jobs.productLinesSummary": `${Array.isArray(tki?.product_lines) ? tki.product_lines.length : 0} lines / ${Array.isArray(tki?.product_line_mappings) ? tki.product_line_mappings.length : 0} map`,
    "jobs.leadSourcesSummary": `${Array.isArray(extra.clientLeadSources) ? extra.clientLeadSources.length : 0} custom / ${Array.isArray(tki?.lead_source_mappings) ? tki.lead_source_mappings.length : 0} map`,
    "automation.automationEnabled": sched ? toYesNo_(sched.automation_enabled, "No") : "No",
    "automation.frequencies.invoices": sched?.inv_freq ?? freqs.invoices ?? "",
    "automation.frequencies.crm": sched?.crm_freq ?? freqs.crm ?? "",
    "automation.frequencies.expenses": sched?.exp_freq ?? freqs.expenses ?? "",
    "automation.postMonthEndAlertDays": auto.postMonthEndAlertDays ?? "5",
    "automation.smartMatchingEnabled": toYesNo_(auto.smartMatchingEnabled, "Yes"),
    "automation.invoices.monthsToCompare": inv.monthsToCompare ?? "6",
    "automation.invoices.monthsForOthers": inv.monthsForOthers ?? inv.monthsToCompare ?? "6",
    "automation.invoices.handlingMethod": inv.handlingMethod ?? "Look for slot",
    "automation.invoices.monthTolerance": inv.monthTolerance ?? "0",
    "automation.invoices.includeHalfThird": inv.includeHalfThird ?? "Yes",
    "automation.invoices.defaultProjectInvoiceDetails": inv.defaultProjectInvoiceDetails ?? "50-50",
    "automation.invoices.defaultRetainerInvoiceDate": inv.defaultRetainerInvoiceDate ?? "28",
    "automation.invoices.defaultDaysToPay": inv.defaultDaysToPay ?? "30",
    "automation.invoices.expectedPaymentDateMode":
      tki?.expected_payment_date_mode === "terms" ||
      extra.expectedPaymentDateMode === "terms" ||
      inv.expectedPaymentDateMode === "terms"
        ? "terms"
        : "predicted",
    "automation.invoices.updateDaysToPayNewMonth": inv.updateDaysToPayNewMonth ?? "Yes",
    "automation.invoices.createInvoiceRowsRetainers": inv.createInvoiceRowsRetainers ?? "Yes",
    "automation.invoices.stalePushDays": inv.stalePushDays ?? "7",
    "automation.invoices.autoMatchDrafts": inv.autoMatchDrafts ?? "No",
    "automation.invoices.discrepancies.missingInvoice": invDisc.missingInvoice ?? "Include",
    "automation.invoices.discrepancies.clientMismatch": invDisc.clientMismatch ?? "Include",
    "automation.invoices.discrepancies.invAmtMismatch": invDisc.invAmtMismatch ?? "Include",
    "automation.invoices.discrepancies.sentDateMismatch": invDisc.sentDateMismatch ?? "Include",
    "automation.invoices.discrepancies.duplicateInvNo": invDisc.duplicateInvNo ?? "Ignore",
    "automation.invoices.discrepancies.fullyPaidMismatch": invDisc.fullyPaidMismatch ?? "Include",
    "automation.invoices.discrepancies.statusMismatch": invDisc.statusMismatch ?? "Include",
    "automation.invoices.discrepancies.selectDuplicateOverride": invDisc.selectDuplicateOverride ?? "Yes",
    "automation.expenses.monthsToCompare": exp.monthsToCompare ?? "6",
    "automation.expenses.monthsForOthers": exp.monthsForOthers ?? exp.monthsToCompare ?? "6",
    "automation.expenses.handlingMethod": exp.handlingMethod ?? "Look for slot",
    "automation.expenses.defaultDirectCostDetails": exp.defaultDirectCostDetails ?? "50-50",
    "automation.expenses.defaultDirectCostVat": exp.defaultDirectCostVat ?? "Yes",
    "automation.expenses.defaultRetainerExpenseDate": exp.defaultRetainerExpenseDate ?? "28",
    "automation.expenses.monthTolerance": exp.monthTolerance ?? "0",
    "automation.expenses.stalePushDays": exp.stalePushDays ?? "7",
    "automation.expenses.discrepancies.missingCost": expDisc.missingCost ?? "Include",
    "automation.expenses.discrepancies.duplicateAppId": expDisc.duplicateAppId ?? "Ignore",
    "automation.expenses.discrepancies.descrMismatch": expDisc.descrMismatch ?? "Include",
    "automation.expenses.discrepancies.amountMismatch": expDisc.amountMismatch ?? "Include",
    "automation.expenses.discrepancies.vatMismatch": expDisc.vatMismatch ?? "Include",
    "automation.expenses.discrepancies.recDateMismatch": expDisc.recDateMismatch ?? "Include",
    "automation.expenses.discrepancies.payDateMismatch": expDisc.payDateMismatch ?? "Include",
    "automation.expenses.discrepancies.statusMismatch": expDisc.statusMismatch ?? "Include",
    "automation.crm.monthsToCompare": crmAuto.monthsToCompare ?? "6",
    "automation.crm.pipelineAddJobsToConf": crmAuto.pipelineAddJobsToConf ?? "Yes",
    "automation.crm.rulesSummary": crmAuto.rules ? "Configured" : "Default",
    "nbToFind.useTargets": toYesNo_(nb?.use_targets, "No"),
    "nbToFind.useBudgetForTargets": toYesNo_(nb?.use_budget_for_targets, "Yes"),
    "nbToFind.directCostsPct": fmtPct_(nb?.direct_costs_pct, "0%"),
    "nbToFind.perFyListsEnabled": toYesNo_(
      nb?.budget_rollups?.perFyListsEnabled !== undefined ? nb.budget_rollups.perFyListsEnabled : true,
      "Yes"
    ),
    "pulse.showStaffCostsRatio": toYesNo_(pFlags.showStaffCostsRatio, "Yes"),
    "pulse.showCashMenu": toYesNo_(pFlags.showCashMenu, "Yes"),
    "pulse.showBudget": toYesNo_(pFlags.showBudget, "Yes"),
    "pulse.showTaxes": toYesNo_(pFlags.showTaxes, "No"),
    "pulse.showCashflowChart": toYesNo_(pFlags.showCashflowChart, "Yes"),
    "pulse.showLast12MonthsChart": toYesNo_(pFlags.showLast12MonthsChart, "Yes"),
    "pulse.showTrendlines": toYesNo_(pFlags.showTrendlines, "Yes"),
    "pulse.showLeadSourceAnalysis": toYesNo_(pFlags.showLeadSourceAnalysis, "No"),
    "pulse.showExpansionBreakdowns": toYesNo_(
      String(pFlags.showExpansionBreakdowns ?? "").trim().toLowerCase() === "no" ? "No" : "Yes",
      "Yes"
    ),
  };

  /** @type {Record<string, string>} */
  const values = {};
  /** @type {Record<string, string>} */
  const summaries = {};
  for (const field of FLEET_SETTINGS_CATALOG) {
    const normalized =
      field.id === "jobs.jobCostingPct"
        ? formatJobCostingPctDisplay(rawValues[field.id])
        : field.id === "main.fyCount"
          ? normalizeFleetSettingValue({ ...field, max: 12 }, rawValues[field.id], undefined, { allowLegacyRead: true })
          : normalizeFleetSettingValue(field, rawValues[field.id], undefined, { allowLegacyRead: true });
    values[field.id] = normalized;
    if (field.kind === "readonly_link") {
      summaries[field.id] = normalized;
    }
  }

  return {
    clientId: clientRow.id,
    clientName: clientRow.client_name,
    status: clientRow.status || "live",
    isSelfServe,
    isSetupMode,
    isSandboxTest,
    sheetBridgeMode,
    values,
    summaries,
  };
}

/**
 * Loads every non-archived client's current settings for the Fleet Client Settings Matrix.
 * Never returns raw spreadsheet IDs (`master_sheet_id` / `client_sheet_id`).
 * @param {{ supabase?: any }} [opts]
 */
export async function getFleetClientSettingsMatrix({ supabase = null } = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is not configured.");

  const v10SchemaSt = await checkDirectCostsV2SchemaStatus({ supabase: sb }).catch(() => ({ tenantKeyInfoReady: false }));
  const effectiveTkiSelect = v10SchemaSt.tenantKeyInfoReady
    ? `${TKI_SELECT_COLUMNS}, use_direct_contractor_costs, use_direct_passthrough_costs, job_costing_pct`
    : TKI_SELECT_COLUMNS;

  const [clientsRes, tkiRes, schedRes, nbRes, out112Res, globalRes] = await Promise.all([
    fetchAllPagedRows((from, to) =>
      sb
        .from("clients")
        .select(CLIENT_SELECT_COLUMNS)
        .order("client_name", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("tenant_key_info")
        .select(effectiveTkiSelect)
        .order("client_id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("sync_schedules")
        .select(SCHED_SELECT_COLUMNS)
        .order("client_id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_nb_to_find")
        .select(NB_SELECT_COLUMNS)
        .order("client_id", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_outgoing_items")
        .select(OUTGOING_112_SELECT_COLUMNS)
        .eq("sheet_row_num", 112)
        .order("client_id", { ascending: true })
        .range(from, to)
    ),
    getGlobalSettings({ supabase: sb }),
  ]);

  if (clientsRes.error) throw new Error(`Failed loading clients: ${clientsRes.error.message}`);
  if (tkiRes.error) throw new Error(`Failed loading tenant_key_info: ${tkiRes.error.message}`);
  if (schedRes.error) throw new Error(`Failed loading sync_schedules: ${schedRes.error.message}`);
  if (nbRes.error) throw new Error(`Failed loading pulse_nb_to_find: ${nbRes.error.message}`);
  if (out112Res.error) throw new Error(`Failed loading Outgoings row 112: ${out112Res.error.message}`);

  const activeClients = (clientsRes.data || [])
    .filter((c) => c && String(c.status || "").toLowerCase() !== "archived")
    .sort((a, b) =>
      String(a.client_name || "").localeCompare(String(b.client_name || ""), undefined, {
        sensitivity: "base",
      })
    );

  const tkiByClientId = new Map((tkiRes.data || []).map((r) => [r.client_id, r]));
  const schedByClientId = new Map((schedRes.data || []).map((r) => [r.client_id, r]));
  const nbByClientId = new Map((nbRes.data || []).map((r) => [r.client_id, r]));
  const out112ByClientId = new Map((out112Res.data || []).map((r) => [r.client_id, r]));

  const defaultKpiColourRules = globalRes?.settings?.defaultKpiColourRules || null;
  const newClientDefaults = normalizeNewClientDefaults(globalRes?.settings?.newClientDefaults);
  const templates = buildFleetTemplateMatrixEntries(newClientDefaults, defaultKpiColourRules);

  const clients = activeClients.map((clientRow) =>
    buildClientMatrixEntry_(
      clientRow,
      tkiByClientId.get(clientRow.id) || null,
      schedByClientId.get(clientRow.id) || null,
      nbByClientId.get(clientRow.id) || null,
      out112ByClientId.get(clientRow.id) || null,
      defaultKpiColourRules
    )
  );

  return {
    clients,
    templates,
    newClientDefaults,
    defaultKpiColourRules,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Sets a value inside a nested plain object safely.
 * @param {Record<string, any>} obj
 * @param {string} dotPath
 * @param {any} val
 */
function setNested_(obj, dotPath, val) {
  const parts = dotPath.split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (PROTOTYPE_KEYS.has(key)) return;
    if (!cur[key] || typeof cur[key] !== "object") {
      cur[key] = {};
    }
    cur = cur[key];
  }
  const leaf = parts[parts.length - 1];
  if (!PROTOTYPE_KEYS.has(leaf)) {
    cur[leaf] = val;
  }
}

/**
 * @param {Record<string, string>} changes
 * @param {any} tki
 * @param {any} defaultKpiColourRules
 */
export function buildSaveClientSettingsPatch_(changes, tki, defaultKpiColourRules) {
  /** @type {Record<string, any>} */
  const patch = {};
  const extra = tki?.key_info_extra && typeof tki.key_info_extra === "object" ? tki.key_info_extra : {};
  const da =
    tki?.date_adjustment_rules && typeof tki.date_adjustment_rules === "object"
      ? tki.date_adjustment_rules
      : {};

  let hasKpiEdit = false;
  let hasDateAdjustEdit = false;

  for (const [settingId, val] of Object.entries(changes)) {
    if (
      settingId === "main.personalIncomeTaxManaged" ||
      settingId === "crm.defaultDealType" ||
      settingId === "automation.automationEnabled" ||
      settingId.startsWith("nbToFind.")
    ) {
      continue;
    }

    if (settingId.startsWith("kpi.")) {
      hasKpiEdit = true;
      continue;
    }

    if (
      settingId === "jobs.noEndDateRetainerMonths" ||
      settingId === "jobs.projectStartDate" ||
      settingId === "jobs.projectEndDate" ||
      settingId === "jobs.retainerDates" ||
      settingId === "jobs.retainerDur" ||
      settingId === "jobs.moveCrmDatesIfPast"
    ) {
      hasDateAdjustEdit = true;
      continue;
    }

    if (settingId === "accounting.toolInUse") {
      setNested_(patch, "accounting.toolInUse", val);
    } else if (settingId === "crm.toolInUse") {
      setNested_(patch, "crm.toolInUse", val);
    } else if (settingId === "crm.crmDrives") {
      setNested_(patch, "crm.crmDrives", val);
    } else if (settingId === "accounting.invoiceNumberFormatting") {
      setNested_(patch, "accounting.invoiceNumberFormatting", val);
    } else if (settingId === "accounting.rechargedExpensesDeliveryPct") {
      setNested_(patch, "accounting.rechargedExpensesDeliveryPct", val);
    } else if (settingId.startsWith("main.")) {
      setNested_(patch, settingId, val);
    } else if (settingId.startsWith("customisation.")) {
      setNested_(patch, settingId, val);
    } else if (settingId.startsWith("jobs.")) {
      setNested_(patch, settingId, val);
    } else if (settingId === "automation.smartMatchingEnabled") {
      setNested_(patch, "automation.smartMatchingEnabled", val === "Yes");
    } else if (settingId.startsWith("automation.")) {
      setNested_(patch, settingId, val);
    } else if (settingId.startsWith("pulse.")) {
      setNested_(patch, settingId, val);
    }
  }

  if (
    changes["customisation.revenueFocus"] !== undefined &&
    patch.customisation?.directCostsMode === undefined &&
    changes["customisation.useDirectContractorCosts"] === undefined
  ) {
    setNested_(
      patch,
      "customisation.directCostsMode",
      changes["customisation.revenueFocus"] === "Income"
        ? "Pass-through"
        : String(tki?.direct_costs_mode || "Contractors").trim()
    );
  }
  if (changes["customisation.directCostsMode"] !== undefined && patch.customisation?.revenueFocus === undefined) {
    setNested_(
      patch,
      "customisation.revenueFocus",
      String(tki?.revenue_or_income_mode || "Revenue").trim()
    );
  }

  if (hasKpiEdit) {
    const existingKpi =
      tki?.kpi_colour_rules && typeof tki.kpi_colour_rules === "object" && !Array.isArray(tki.kpi_colour_rules)
        ? tki.kpi_colour_rules
        : defaultKpiColourRules || {};
    const mergeKpiVal = (id, curVal, fb) =>
      changes[id] !== undefined ? changes[id] : fmtPct_(curVal ?? fb, fmtPct_(fb, "0%"));
    setNested_(patch, "customisation.kpiColouring", {
      grossProfit: {
        greenAbove: mergeKpiVal("kpi.grossProfit.greenAbove", existingKpi.grossProfit?.greenAbove, 0.495),
        orangeAbove: mergeKpiVal("kpi.grossProfit.orangeAbove", existingKpi.grossProfit?.orangeAbove, 0.445),
      },
      overheads: {
        redAbove: mergeKpiVal("kpi.overheads.redAbove", existingKpi.overheads?.redAbove, 0.309),
        greenAbove: mergeKpiVal("kpi.overheads.greenAbove", existingKpi.overheads?.greenAbove, 0),
      },
      operatingProfit: {
        greenAbove: mergeKpiVal("kpi.operatingProfit.greenAbove", existingKpi.operatingProfit?.greenAbove, 0.145),
        orangeAbove: mergeKpiVal("kpi.operatingProfit.orangeAbove", existingKpi.operatingProfit?.orangeAbove, 0.05),
      },
      staffCostsRatio: {
        redAbove: mergeKpiVal("kpi.staffCostsRatio.redAbove", existingKpi.staffCostsRatio?.redAbove, 0.705),
        orangeAbove: mergeKpiVal("kpi.staffCostsRatio.orangeAbove", existingKpi.staffCostsRatio?.orangeAbove, 0.66),
        greenAbove: mergeKpiVal("kpi.staffCostsRatio.greenAbove", existingKpi.staffCostsRatio?.greenAbove, 0.54),
      },
    });
  }

  if (hasDateAdjustEdit) {
    setNested_(patch, "jobs.dateAdjustment", {
      noEndDateRetainerMonths:
        changes["jobs.noEndDateRetainerMonths"] !== undefined
          ? changes["jobs.noEndDateRetainerMonths"]
          : String(da.noEndDateRetainerMonths ?? tki?.no_end_date_retainer_months ?? 18),
      projectStartDate:
        changes["jobs.projectStartDate"] !== undefined
          ? changes["jobs.projectStartDate"]
          : String(da.projectStartDate || ""),
      projectEndDate:
        changes["jobs.projectEndDate"] !== undefined
          ? changes["jobs.projectEndDate"]
          : String(da.projectEndDate || ""),
      retainerDates:
        changes["jobs.retainerDates"] !== undefined
          ? changes["jobs.retainerDates"]
          : String(da.retainerDates || ""),
      retainerDur:
        changes["jobs.retainerDur"] !== undefined
          ? changes["jobs.retainerDur"]
          : String(da.retainerDur || ""),
      moveCrmDatesIfPast:
        changes["jobs.moveCrmDatesIfPast"] !== undefined
          ? changes["jobs.moveCrmDatesIfPast"]
          : String(da.moveCrmDatesIfPast || ""),
    });
  }

  if (patch.customisation && typeof patch.customisation === "object") {
    if (patch.customisation.revenueFocus === undefined) {
      patch.customisation.revenueFocus = String(tki?.revenue_or_income_mode || "Revenue").trim() || "Revenue";
    }
    if (patch.customisation.directCostsMode === undefined) {
      patch.customisation.directCostsMode =
        patch.customisation.revenueFocus === "Income"
          ? "Pass-through"
          : String(tki?.direct_costs_mode || "Contractors").trim() === "Pass-through"
            ? "Pass-through"
            : "Contractors";
    }
  }
  if (changes["automation.invoices.monthsToCompare"] !== undefined && changes["automation.invoices.monthsForOthers"] === undefined) {
    setNested_(patch, "automation.invoices.monthsForOthers", String(tki?.automation_config?.invoices?.monthsForOthers ?? tki?.automation_config?.invoices?.monthsToCompare ?? "6"));
  }
  if (changes["automation.expenses.monthsToCompare"] !== undefined && changes["automation.expenses.monthsForOthers"] === undefined) {
    setNested_(patch, "automation.expenses.monthsForOthers", String(tki?.automation_config?.expenses?.monthsForOthers ?? tki?.automation_config?.expenses?.monthsToCompare ?? "6"));
  }

  if (extra && changes["main.employmentAllowanceOpeningBalance"] !== undefined && !patch.main) {
    patch.main = {};
  }
  if (Object.keys(patch).length > 0) patch._partialPatch = true;

  return patch;
}

const ALLOWED_TEMPLATE_KEYS = new Set(["standard", "selfServe"]);

const TEMPLATE_BOOL_PATHS = new Set([
  "automation.automationEnabled",
  "nbToFind.perFyListsEnabled",
]);

const TEMPLATE_RATIO_PCT_PATHS = new Set([
  "main.vatRate",
  "main.profitSharePct",
  "main.makingUpCosPct",
]);

const TEMPLATE_NUMBER_PATHS = new Set([
  "main.fyCount",
  "main.employmentAllowanceAmount",
  "main.hoursPerWorkday",
  "main.noEndDateRetainerMonths",
]);

/**
 * Applies normalized matrix setting changes to a cloned `newClientDefaults` profile
 * while preserving exact storage types and untouched fields.
 * @param {any} baseProfile
 * @param {Record<string, string>} changes
 */
function applyFleetTemplateChangesToProfile_(baseProfile, changes) {
  const next = cloneNewClientDefaultsProfile(baseProfile);
  for (const [settingId, val] of Object.entries(changes || {})) {
    const field = FLEET_EDITABLE_SETTINGS_BY_ID[settingId];
    const targetPath = field?.newClientDefaultPath;
    if (!field || !targetPath) continue;

    if (TEMPLATE_BOOL_PATHS.has(targetPath)) {
      setNested_(next, targetPath, val === "Yes");
    } else if (targetPath === "main.jobCostingPct") {
      setNested_(next, targetPath, parseJobCostingPctInput(val, 0));
    } else if (TEMPLATE_RATIO_PCT_PATHS.has(targetPath)) {
      setNested_(next, targetPath, parseRatioFromPercentStr_(val));
    } else if (targetPath === "main.rechargedExpensesDeliveryPct") {
      setNested_(next, targetPath, val === "0%" ? 0 : 1);
    } else if (TEMPLATE_NUMBER_PATHS.has(targetPath)) {
      setNested_(next, targetPath, Number(val));
    } else {
      setNested_(next, targetPath, val);
    }
  }

  if (changes["customisation.revenueFocus"] === "Income") {
    setNested_(next, "main.directCostsMode", "Pass-through");
    setNested_(next, "main.useDirectPassthroughCosts", "Yes");
  }
  if (
    changes["jobs.jobCostingPct"] !== undefined &&
    parseJobCostingPctInput(changes["jobs.jobCostingPct"], 0) > 0
  ) {
    setNested_(next, "main.useDirectContractorCosts", "Yes");
  }
  if (
    changes["nbToFind.directCostsPct"] !== undefined ||
    changes["customisation.useDirectContractorCosts"] !== undefined ||
    changes["customisation.useDirectPassthroughCosts"] !== undefined ||
    changes["customisation.revenueFocus"] !== undefined
  ) {
    const dual = deriveWave10NbDualDirectCostsPcts({
      directCostsPct: next.nbToFind?.directCostsPct ?? "0%",
      useDirectContractorCosts: next.main?.useDirectContractorCosts,
      useDirectPassthroughCosts: next.main?.useDirectPassthroughCosts,
      revenueOrIncomeMode: next.main?.revenueOrIncomeMode,
      existingContractorPct: next.nbToFind?.directContractorCostsPct,
      existingPassthroughPct: next.nbToFind?.directPassthroughCostsPct,
    });
    setNested_(next, "nbToFind.directContractorCostsPct", dual.directContractorCostsPct);
    setNested_(next, "nbToFind.directPassthroughCostsPct", dual.directPassthroughCostsPct);
  }
  return next;
}

/**
 * Validates and applies individual or bulk setting edits across one or more clients
 * and/or the global new-client default templates (`standard` / `selfServe`).
 * @param {{ updatesByClient?: Array<{ clientId: string, clientName?: string, changes: Record<string, any> }>, templateUpdates?: Record<string, Record<string, any>> | null, updatedBy?: string, supabase?: any }} [opts]
 */
export async function applyFleetClientSettingsUpdates({
  updatesByClient = [],
  templateUpdates = null,
  updatedBy = "Admin",
  supabase = null,
} = {}) {
  const safeClientUpdates =
    updatesByClient === undefined || updatesByClient === null ? [] : updatesByClient;
  if (!Array.isArray(safeClientUpdates)) {
    throw createHttpError_("Invalid updatesByClient payload.", 400);
  }
  if (safeClientUpdates.length > 200) {
    throw createHttpError_("Too many clients in a single batch (maximum 200).", 400);
  }

  /** @type {Array<{ templateKey: "standard" | "selfServe", changes: Record<string, string> }>} */
  const validatedTemplates = [];
  if (templateUpdates !== undefined && templateUpdates !== null) {
    if (typeof templateUpdates !== "object" || Array.isArray(templateUpdates)) {
      throw createHttpError_("Invalid templateUpdates payload.", 400);
    }
    for (const templateKey of Object.keys(templateUpdates)) {
      if (PROTOTYPE_KEYS.has(templateKey) || !ALLOWED_TEMPLATE_KEYS.has(templateKey)) {
        throw createHttpError_(`Invalid template key "${templateKey}".`, 400);
      }
      const rawChanges = templateUpdates[templateKey];
      if (!rawChanges || typeof rawChanges !== "object" || Array.isArray(rawChanges)) {
        throw createHttpError_(`Invalid changes object for template "${templateKey}".`, 400);
      }
      const keys = Object.keys(rawChanges);
      if (keys.length === 0) continue;
      if (keys.length > 150) {
        throw createHttpError_(`Too many field changes for template "${templateKey}" (maximum 150).`, 400);
      }
      /** @type {Record<string, string>} */
      const cleanChanges = {};
      for (const key of keys) {
        if (PROTOTYPE_KEYS.has(key)) {
          throw createHttpError_(`Invalid setting key "${key}".`, 400);
        }
        const field = FLEET_EDITABLE_SETTINGS_BY_ID[key];
        if (!isFleetTemplateEditableField(field)) {
          throw createHttpError_(`Setting "${key}" cannot be edited on new-client templates.`, 400);
        }
        cleanChanges[key] = normalizeFleetSettingValueForColumn(
          field,
          rawChanges[key],
          undefined,
          { isTemplate: true }
        );
      }
      if (Object.keys(cleanChanges).length > 0) {
        validatedTemplates.push({
          templateKey: /** @type {"standard" | "selfServe"} */ (templateKey),
          changes: cleanChanges,
        });
      }
    }
  }

  // Validate all client payloads up front before mutating anything
  /** @type {Array<{ clientId: string, clientName: string, changes: Record<string, string> }>} */
  const validatedBatch = [];
  for (const item of safeClientUpdates) {
    if (!item || typeof item !== "object") {
      throw createHttpError_("Invalid update entry.", 400);
    }
    const clientId = String(item.clientId || "").trim();
    const clientName = String(item.clientName || "").trim();
    if (!clientId) {
      throw createHttpError_("Every update entry must include a valid clientId.", 400);
    }
    const rawChanges = item.changes;
    if (!rawChanges || typeof rawChanges !== "object" || Array.isArray(rawChanges)) {
      throw createHttpError_(`Invalid changes object for client ${clientName || clientId}.`, 400);
    }
    const keys = Object.keys(rawChanges);
    if (keys.length === 0) continue;
    if (keys.length > 150) {
      throw createHttpError_(`Too many field changes for client ${clientName || clientId} (maximum 150).`, 400);
    }
    /** @type {Record<string, string>} */
    const cleanChanges = {};
    for (const key of keys) {
      if (PROTOTYPE_KEYS.has(key)) {
        throw createHttpError_(`Invalid setting key "${key}".`, 400);
      }
      const field = FLEET_EDITABLE_SETTINGS_BY_ID[key];
      if (!field) {
        throw createHttpError_(`Setting "${key}" is unknown or read-only.`, 400);
      }
      cleanChanges[key] = normalizeFleetSettingValueForColumn(
        field,
        rawChanges[key],
        undefined,
        { isTemplate: false }
      );
    }
    validatedBatch.push({ clientId, clientName, changes: cleanChanges });
  }

  if (validatedBatch.length === 0 && validatedTemplates.length === 0) {
    throw createHttpError_("No client or template setting updates supplied.", 400);
  }

  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client is not configured.");

  const hasClientUpdates = validatedBatch.length > 0;
  const targetIds = validatedBatch.map((u) => u.clientId);
  const dcV2FleetStatus = hasClientUpdates
    ? await checkDirectCostsV2SchemaStatus({ supabase: sb }).catch(() => ({ nbToFindReady: false, tenantKeyInfoReady: false }))
    : { nbToFindReady: false, tenantKeyInfoReady: false };
  const effectiveTkiSelect = dcV2FleetStatus?.tenantKeyInfoReady
    ? `${TKI_SELECT_COLUMNS}, use_direct_contractor_costs, use_direct_passthrough_costs, job_costing_pct`
    : TKI_SELECT_COLUMNS;
  const nbSelectCols = dcV2FleetStatus?.nbToFindReady
    ? `${NB_SELECT_COLUMNS}, direct_contractor_costs_pct, direct_passthrough_costs_pct`
    : NB_SELECT_COLUMNS;

  const [clientsRes, tkiRes, nbRes, schedRes, globalRes] = await Promise.all([
    hasClientUpdates
      ? sb.from("clients").select(CLIENT_SELECT_COLUMNS).in("id", targetIds)
      : Promise.resolve({ data: [], error: null }),
    hasClientUpdates
      ? sb.from("tenant_key_info").select(effectiveTkiSelect).in("client_id", targetIds)
      : Promise.resolve({ data: [], error: null }),
    hasClientUpdates
      ? sb.from("pulse_nb_to_find").select(nbSelectCols).in("client_id", targetIds)
      : Promise.resolve({ data: [], error: null }),
    hasClientUpdates
      ? sb.from("sync_schedules").select(SCHED_SELECT_COLUMNS).in("client_id", targetIds)
      : Promise.resolve({ data: [], error: null }),
    getGlobalSettings({ supabase: sb }),
  ]);

  if (clientsRes.error) throw new Error(`Failed loading target clients: ${clientsRes.error.message}`);
  if (tkiRes.error) throw new Error(`Failed loading target tenant_key_info: ${tkiRes.error.message}`);
  if (nbRes.error) throw new Error(`Failed loading target pulse_nb_to_find: ${nbRes.error.message}`);
  if (schedRes.error) throw new Error(`Failed loading target sync_schedules: ${schedRes.error.message}`);

  const clientById = new Map((clientsRes.data || []).map((c) => [c.id, c]));
  const tkiById = new Map((tkiRes.data || []).map((r) => [r.client_id, r]));
  const nbById = new Map((nbRes.data || []).map((r) => [r.client_id, r]));
  const schedById = new Map((schedRes.data || []).map((r) => [r.client_id, r]));
  const defaultKpiColourRules = globalRes?.settings?.defaultKpiColourRules || null;
  const existingNewClientDefaults = normalizeNewClientDefaults(globalRes?.settings?.newClientDefaults);

  // Pre-validate cross-field invariants on templates before mutating anything
  for (const tplEntry of validatedTemplates) {
    const label =
      tplEntry.templateKey === "selfServe" ? "Self-serve new client" : "Standard new client";
    /** @type {Record<string, any>} */
    const baseMain = existingNewClientDefaults[tplEntry.templateKey]?.main || {};
    const effRevFocus =
      tplEntry.changes["customisation.revenueFocus"] !== undefined
        ? tplEntry.changes["customisation.revenueFocus"]
        : String(baseMain.revenueOrIncomeMode || "Revenue").trim();
    const effUsePt =
      tplEntry.changes["customisation.useDirectPassthroughCosts"] !== undefined
        ? tplEntry.changes["customisation.useDirectPassthroughCosts"]
        : String(baseMain.useDirectPassthroughCosts || "No").trim();
    if (effRevFocus === "Income" && effUsePt === "No") {
      throw createHttpError_(
        `Direct pass-through costs must be enabled when Revenue or income focus is set to Income (${label}).`,
        400
      );
    }
    const effJobPct =
      tplEntry.changes["jobs.jobCostingPct"] !== undefined
        ? parseJobCostingPctInput(tplEntry.changes["jobs.jobCostingPct"], 0)
        : normalizeJobCostingPct(baseMain.jobCostingPct ?? 0, 0);
    if (effJobPct > 0 && tplEntry.changes["customisation.useDirectContractorCosts"] === "No") {
      throw createHttpError_(
        `Direct contractor costs must be enabled when Job costing % is above 0% (${label}).`,
        400
      );
    }
  }

  /** @type {Array<{ clientId: string, clientName: string, error: string }>} */
  const failedClients = [];
  // Pre-validate cross-field invariants across the entire client batch before mutating any client
  const runnableBatch = [];
  for (const entry of validatedBatch) {
    const preClient = clientById.get(entry.clientId);
    if (!preClient || String(preClient.status || "").toLowerCase() === "archived") {
      runnableBatch.push(entry);
      continue;
    }
    const preTki = tkiById.get(preClient.id) || {};
    const preRevFocus =
      entry.changes["customisation.revenueFocus"] !== undefined
        ? entry.changes["customisation.revenueFocus"]
        : String(preTki.revenue_or_income_mode || "Revenue").trim();
    if (preRevFocus === "Income" && entry.changes["customisation.useDirectPassthroughCosts"] === "No") {
      throw createHttpError_(
        `Direct pass-through costs must be enabled when Revenue or income focus is set to Income (${preClient.client_name}).`,
        400
      );
    }
    const effJobCostingPct =
      entry.changes["jobs.jobCostingPct"] !== undefined
        ? parseJobCostingPctInput(entry.changes["jobs.jobCostingPct"], 0)
        : Number(resolveDirectCostsSettings(preTki).jobCostingPct || 0);
    if (effJobCostingPct > 0 && entry.changes["customisation.useDirectContractorCosts"] === "No") {
      failedClients.push({
        clientId: preClient.id,
        clientName: preClient.client_name,
        error: "Direct contractor costs must remain enabled when job costing % is above 0%.",
      });
      continue;
    }
    if (entry.changes["jobs.jobCostingPct"] !== undefined && effJobCostingPct > 0) {
      entry.changes["customisation.useDirectContractorCosts"] = "Yes";
    }
    runnableBatch.push(entry);
  }

  // Apply template updates first (never propagates to existing clients)
  let updatedTemplates = 0;
  let totalTemplateFieldChanges = 0;
  /** @type {Array<{ templateKey: string, changes: Record<string, string> }>} */
  const templateAuditItems = [];
  if (validatedTemplates.length > 0) {
    const nextDefaults = {
      standard: cloneNewClientDefaultsProfile(existingNewClientDefaults.standard),
      selfServe: cloneNewClientDefaultsProfile(existingNewClientDefaults.selfServe),
    };
    for (const tplEntry of validatedTemplates) {
      nextDefaults[tplEntry.templateKey] = applyFleetTemplateChangesToProfile_(
        nextDefaults[tplEntry.templateKey],
        tplEntry.changes
      );
      updatedTemplates++;
      totalTemplateFieldChanges += Object.keys(tplEntry.changes).length;
      templateAuditItems.push({
        templateKey: tplEntry.templateKey,
        changes: tplEntry.changes,
      });
    }
    await saveGlobalSettings({
      newClientDefaults: normalizeNewClientDefaults(nextDefaults),
      propagateToClients: false,
      updatedBy,
      supabase: sb,
    });
  }

  /** @type {Array<{ clientName: string, settingId: string, reason: string }>} */
  const skipped = [];
  let updatedClients = 0;
  let totalFieldChanges = 0;
  /** @type {Array<{ clientName: string, changes: Record<string, string> }>} */
  const auditItems = [];

  for (let i = 0; i < runnableBatch.length; i += 3) {
    const chunk = runnableBatch.slice(i, i + 3);
    await Promise.all(
      chunk.map(async (entry) => {
        const clientRow = clientById.get(entry.clientId);
        if (!clientRow || String(clientRow.status || "").toLowerCase() === "archived") {
          skipped.push({
            clientName: entry.clientName || entry.clientId,
            settingId: "*",
            reason: "Client not found or archived.",
          });
          return;
        }
        if (
          entry.clientName &&
          String(clientRow.client_name || "").trim().toLowerCase() !== entry.clientName.toLowerCase()
        ) {
          failedClients.push({
            clientId: clientRow.id || entry.clientId,
            clientName: entry.clientName,
            error: "Client identifier mismatch.",
          });
          return;
        }

        const resolvedName = clientRow.client_name;
        const resolvedMasterId =
          clientRow.master_sheet_id || `sb-master-${clientRow.normalized_key}`;
        const resolvedClientSheetId = clientRow.client_sheet_id || "";
        const tki = tkiById.get(clientRow.id) || {};
        const nb = nbById.get(clientRow.id) || null;
        const sched = schedById.get(clientRow.id) || null;
        const changes = { ...entry.changes };
        const nowIso = new Date().toISOString();

        // Cross-field invariants: Income focus requires direct pass-through costs (direct contractor costs remain optional)
        const effectiveRevFocus =
          changes["customisation.revenueFocus"] !== undefined
            ? changes["customisation.revenueFocus"]
            : String(tki.revenue_or_income_mode || "Revenue").trim();
        if (
          effectiveRevFocus === "Income" &&
          changes["customisation.useDirectPassthroughCosts"] === "No"
        ) {
          throw createHttpError_(
            "Direct pass-through costs must be enabled when Revenue or income focus is set to Income.",
            400
          );
        }
        if (changes["customisation.revenueFocus"] === "Income") {
          changes["customisation.directCostsMode"] = "Pass-through";
          if (changes["customisation.useDirectPassthroughCosts"] === undefined) {
            changes["customisation.useDirectPassthroughCosts"] = "Yes";
          }
        } else if (
          effectiveRevFocus === "Income" &&
          changes["customisation.directCostsMode"] === "Contractors"
        ) {
          delete changes["customisation.directCostsMode"];
          skipped.push({
            clientName: resolvedName,
            settingId: "customisation.directCostsMode",
            reason: "Client uses Income focus, which requires Pass-through direct costs.",
          });
        }

        const activeKeys = Object.keys(changes);
        if (activeKeys.length === 0) return;

        try {
          let needsKeyInfoBridgeOnly = false;
          let needsCalcRecalc = false;
          let didRecalcInSaveClientSettings = false;
          let didWriteAfterStep1Recalc = false;

          const hasNbEdit =
            changes["nbToFind.useTargets"] !== undefined ||
            changes["nbToFind.useBudgetForTargets"] !== undefined ||
            changes["nbToFind.directCostsPct"] !== undefined ||
            changes["nbToFind.perFyListsEnabled"] !== undefined;
          const deferStep1Recalc = Boolean(hasNbEdit && changes["main.fyStartDate"] === undefined);

          // 1. Standard ClientSettingsView fields via saveClientSettings
          const settingsPatch = buildSaveClientSettingsPatch_(changes, tki, defaultKpiColourRules);
          if (Object.keys(settingsPatch).length > 0) {
            await saveClientSettings({
              clientName: resolvedName,
              masterSheetId: resolvedMasterId,
              clientSheetId: resolvedClientSheetId,
              settings: settingsPatch,
              deferMasterRecompute: true,
              deferCalcRecompute: deferStep1Recalc,
            });
            didRecalcInSaveClientSettings = !deferStep1Recalc;
          }

          // 2. Direct tenant_key_info: personal_income_tax_managed
          if (changes["main.personalIncomeTaxManaged"] !== undefined) {
            const { error } = await sb
              .from("tenant_key_info")
              .update({
                personal_income_tax_managed: changes["main.personalIncomeTaxManaged"],
                updated_at: nowIso,
              })
              .eq("client_id", clientRow.id);
            if (error) {
              throw new Error(`Failed updating personal_income_tax_managed: ${error.message}`);
            }
            needsKeyInfoBridgeOnly = true;
            didWriteAfterStep1Recalc = true;
          }

          // 3. Direct connector_state.crm_list_config + crm_field_mappings.projectRetainer.formatRule
          if (changes["crm.defaultDealType"] !== undefined) {
            const nextDealType = changes["crm.defaultDealType"];
            const existingCfg = tki?.connector_state?.crm_list_config || {};
            const headerRows = Array.isArray(existingCfg.headerRows)
              ? existingCfg.headerRows.map((r) => (Array.isArray(r) ? [...r] : []))
              : [[], []];
            while (headerRows.length < 2) headerRows.push([]);
            while (headerRows[1].length < 10) headerRows[1].push("");
            headerRows[1][9] = nextDealType;
            await patchTenantConnectorConfig(
              { clientId: clientRow.id, clientName: resolvedName },
              { crm_list_config: { ...existingCfg, headerRows } },
              { supabase: sb, clientName: resolvedName }
            );
            const nextFm =
              tki?.crm_field_mappings && typeof tki.crm_field_mappings === "object" && !Array.isArray(tki.crm_field_mappings)
                ? { ...tki.crm_field_mappings }
                : {};
            nextFm.projectRetainer = {
              ...(nextFm.projectRetainer && typeof nextFm.projectRetainer === "object"
                ? nextFm.projectRetainer
                : {}),
              formatRule: nextDealType,
            };
            const { error: fmErr } = await sb
              .from("tenant_key_info")
              .update({ crm_field_mappings: nextFm, updated_at: nowIso })
              .eq("client_id", clientRow.id);
            if (fmErr) {
              throw new Error(`Failed updating CRM deal type mapping: ${fmErr.message}`);
            }
            needsKeyInfoBridgeOnly = true;
            didWriteAfterStep1Recalc = true;
          }

          // 4. Direct sync_schedules: automation_enabled
          if (changes["automation.automationEnabled"] !== undefined) {
            const enabledBool = changes["automation.automationEnabled"] === "Yes";
            if (sched) {
              const { error } = await sb
                .from("sync_schedules")
                .update({ automation_enabled: enabledBool, updated_at: nowIso })
                .eq("client_id", clientRow.id);
              if (error) {
                throw new Error(`Failed updating sync_schedules.automation_enabled: ${error.message}`);
              }
            } else {
              const { error } = await sb.from("sync_schedules").upsert(
                {
                  client_id: clientRow.id,
                  client_name: resolvedName,
                  automation_enabled: enabledBool,
                  inv_freq: changes["automation.frequencies.invoices"] ?? tki?.automation_config?.frequencies?.invoices ?? "",
                  crm_freq: changes["automation.frequencies.crm"] ?? tki?.automation_config?.frequencies?.crm ?? "",
                  exp_freq: changes["automation.frequencies.expenses"] ?? tki?.automation_config?.frequencies?.expenses ?? "",
                  flags: {},
                  updated_at: nowIso,
                },
                { onConflict: "client_name" }
              );
              if (error) {
                throw new Error(`Failed upserting sync_schedules: ${error.message}`);
              }
            }
          }

          // 5. NB to find target settings
          const hasNbTargets = changes["nbToFind.useTargets"] !== undefined;
          const hasNbUseBud = changes["nbToFind.useBudgetForTargets"] !== undefined;
          const hasNbDc = changes["nbToFind.directCostsPct"] !== undefined;
          const hasNbPerFy = changes["nbToFind.perFyListsEnabled"] !== undefined;
          if (hasNbTargets || hasNbUseBud || hasNbDc || hasNbPerFy) {
            const effNbDcCfg = resolveDirectCostsSettings({
              ...tki,
              ...(changes["customisation.revenueFocus"] !== undefined ? { revenue_or_income_mode: changes["customisation.revenueFocus"] } : {}),
              ...(changes["customisation.useDirectContractorCosts"] !== undefined ? { use_direct_contractor_costs: changes["customisation.useDirectContractorCosts"] } : {}),
              ...(changes["customisation.useDirectPassthroughCosts"] !== undefined ? { use_direct_passthrough_costs: changes["customisation.useDirectPassthroughCosts"] } : {}),
              ...(changes["jobs.jobCostingPct"] !== undefined ? { job_costing_pct: parseJobCostingPctInput(changes["jobs.jobCostingPct"], 0) } : {}),
            });
            const effNbRevMode = String(changes["customisation.revenueFocus"] ?? tki?.revenue_or_income_mode ?? "Revenue").trim();
            const isLegacyPt = effNbRevMode.toLowerCase() === "income" || String(tki?.direct_costs_mode || "").toLowerCase() === "pass-through";
            const initFn = nb?.field_notes && typeof nb.field_notes === "object" ? nb.field_notes : {};
            const initDual = hasNbDc
              ? deriveWave10NbDualDirectCostsPcts({
                  directCostsPct: changes["nbToFind.directCostsPct"],
                  useDirectContractorCosts: effNbDcCfg.wave10Active ? effNbDcCfg.useDirectContractorCosts : !isLegacyPt,
                  useDirectPassthroughCosts: effNbDcCfg.wave10Active ? effNbDcCfg.useDirectPassthroughCosts : isLegacyPt,
                  revenueOrIncomeMode: effNbRevMode,
                  existingContractorPct: nb?.direct_contractor_costs_pct ?? initFn.direct_contractor_costs_pct ?? initFn._directContractorCostsPct,
                  existingPassthroughPct: nb?.direct_passthrough_costs_pct ?? initFn.direct_passthrough_costs_pct ?? initFn._directPassthroughCostsPct,
                })
              : null;
            let directHandled = false;
            if (hasNbTargets || hasNbUseBud || hasNbDc) {
              try {
                const nbRes = await saveNBToFindSettingsDirect({
                  clientName: resolvedName,
                  clientSheetId: resolvedClientSheetId,
                  ...(hasNbTargets ? { useTargets: changes["nbToFind.useTargets"] } : {}),
                  ...(hasNbUseBud ? { useBudgetForIncomeTargets: changes["nbToFind.useBudgetForTargets"] } : {}),
                  ...(hasNbDc ? { directCostsPercentage: changes["nbToFind.directCostsPct"], directContractorCostsPct: initDual.directContractorCostsPct, directPassthroughCostsPct: initDual.directPassthroughCostsPct } : {}),
                  skipCommit: true,
                });
                directHandled = Boolean(nbRes?.handled);
              } catch { directHandled = false; }
            }

            if (!directHandled || hasNbPerFy) {
              let effectiveNb = nb;
              if (didRecalcInSaveClientSettings || directHandled) {
                const { data: freshNb, error: freshNbErr } = await sb.from("pulse_nb_to_find").select(nbSelectCols).eq("client_id", clientRow.id).maybeSingle();
                if (freshNbErr) throw new Error(`Failed re-reading pulse_nb_to_find: ${freshNbErr.message}`);
                if (freshNb) effectiveNb = freshNb;
              }
              const nextRollups = effectiveNb?.budget_rollups && typeof effectiveNb.budget_rollups === "object"
                ? { ...effectiveNb.budget_rollups }
                : { perFyListsEnabled: true, targetsConfig: { defaultUseBudget: (hasNbUseBud ? changes["nbToFind.useBudgetForTargets"] : toYesNo_(effectiveNb?.use_budget_for_targets, "Yes")) === "Yes", useBudgetByFy: {}, customTargetsByYm: {} } };
              if (hasNbPerFy) nextRollups.perFyListsEnabled = changes["nbToFind.perFyListsEnabled"] === "Yes";
              if (hasNbUseBud) nextRollups.targetsConfig = { ...(nextRollups.targetsConfig && typeof nextRollups.targetsConfig === "object" ? nextRollups.targetsConfig : {}), defaultUseBudget: changes["nbToFind.useBudgetForTargets"] === "Yes" };
              const nextDcPctStr = hasNbDc ? `${Math.round(parseRatioFromPercentStr_(changes["nbToFind.directCostsPct"]) * 10000) / 100}%` : fmtPct_(effectiveNb?.direct_costs_pct, "0%");
              const prevFn = effectiveNb?.field_notes && typeof effectiveNb.field_notes === "object" ? effectiveNb.field_notes : {};
              const nextFn = { ...prevFn };
              const nextContrPct = hasNbDc ? initDual.directContractorCostsPct : fmtPct_(effectiveNb?.direct_contractor_costs_pct ?? prevFn.direct_contractor_costs_pct ?? prevFn._directContractorCostsPct, "0%");
              const nextPtPct = hasNbDc ? initDual.directPassthroughCostsPct : fmtPct_(effectiveNb?.direct_passthrough_costs_pct ?? prevFn.direct_passthrough_costs_pct ?? prevFn._directPassthroughCostsPct, "0%");
              if (hasNbDc) {
                nextFn.direct_contractor_costs_pct = nextContrPct;
                nextFn.direct_passthrough_costs_pct = nextPtPct;
                nextFn._directContractorCostsPct = nextContrPct;
                nextFn._directPassthroughCostsPct = nextPtPct;
              }
              const nbPayload = {
                client_id: clientRow.id, client_name: resolvedName,
                use_targets: hasNbTargets ? changes["nbToFind.useTargets"] : toYesNo_(effectiveNb?.use_targets, "No"),
                use_budget_for_targets: hasNbUseBud ? changes["nbToFind.useBudgetForTargets"] : toYesNo_(effectiveNb?.use_budget_for_targets, "Yes"),
                direct_costs_pct: nextDcPctStr, budget_rollups: nextRollups, field_notes: nextFn,
                ...(dcV2FleetStatus?.nbToFindReady ? { direct_contractor_costs_pct: nextContrPct, direct_passthrough_costs_pct: nextPtPct } : {}),
                updated_at: nowIso,
              };
              const { error: nbErr } = await sb.from("pulse_nb_to_find").upsert(nbPayload, { onConflict: "client_id" });
              if (nbErr) throw new Error(`Failed updating pulse_nb_to_find: ${nbErr.message}`);
            }
            needsCalcRecalc = true;
            didWriteAfterStep1Recalc = true;
          }

          if (needsCalcRecalc && (!didRecalcInSaveClientSettings || didWriteAfterStep1Recalc)) {
            // multi-tenant-recalc-loop-ok: fleet batch settings update across distinct clients
            await recalculateClientPureRelational({
              clientId: clientRow.id,
              clientName: resolvedName,
              persist: true,
            });
          }

          if (needsKeyInfoBridgeOnly || needsCalcRecalc) {
            invalidateTenantKeyInfoCache(resolvedName, clientRow.id);
            invalidateClientRelationalFinancialsCache(resolvedName);
            invalidateClientRelationalMasterCache(resolvedName);
            invalidateMasterEngineCache(resolvedName, "master");
            invalidateMasterEngineCache(resolvedName, "client");
            await invalidateClientSettingsCaches_({
              clientName: resolvedName,
              clientId: clientRow.id,
              masterSheetId: resolvedMasterId,
              clientSheetId: resolvedClientSheetId,
              settings: settingsPatch,
              savedAt: nowIso,
            });
            const bridgeMode = String(clientRow.metadata?.sheet_bridge_mode || "off")
              .trim()
              .toLowerCase();
            if (bridgeMode === "live") {
              const { scheduleOutboundSheetBridgeSync } = await import(
                "./clientSheetBridgeService.js"
              );
              scheduleOutboundSheetBridgeSync(
                resolvedName,
                needsCalcRecalc ? ["KeyInfo", "NBtoFind", "Dashboard"] : ["KeyInfo"]
              );
            }
          }

          updatedClients++;
          totalFieldChanges += activeKeys.length;
          auditItems.push({ clientName: resolvedName, changes });
        } catch (err) {
          failedClients.push({
            clientId: clientRow.id || entry.clientId,
            clientName: resolvedName,
            error: err?.message || "Failed updating client settings.",
          });
        }
      })
    );
  }

  try {
    const summaryParts = [];
    if (updatedTemplates > 0) {
      summaryParts.push(`${totalTemplateFieldChanges} template setting(s) across ${updatedTemplates} template(s)`);
    }
    if (updatedClients > 0) {
      summaryParts.push(`${totalFieldChanges} setting(s) across ${updatedClients} client(s)`);
    }
    logPmaActivity({
      action: "fleet_client_settings_updated",
      details: `Updated ${summaryParts.join(" and ") || "0 settings"} via Client settings matrix.`,
      userEmail: updatedBy,
      metadata: {
        updatedClients,
        totalFieldChanges,
        updatedTemplates,
        totalTemplateFieldChanges,
        skippedCount: skipped.length,
        failedCount: failedClients.length,
        templates: templateAuditItems,
        clients: auditItems.slice(0, 50),
      },
    });
  } catch {
    // Non-fatal audit logging
  }

  const matrix = await getFleetClientSettingsMatrix({ supabase: sb });
  return {
    success: failedClients.length === 0,
    updatedClients,
    totalFieldChanges,
    updatedTemplates,
    totalTemplateFieldChanges,
    skipped,
    failedClients,
    matrix,
  };
}
