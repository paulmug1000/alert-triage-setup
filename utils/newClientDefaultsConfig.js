/**
 * ============================================================================
 * NEW CLIENT DEFAULTS SCHEMA & NORMALIZER (STANDARD & SELF-SERVE)
 * ============================================================================
 * Pure isomorphic configuration module shared between:
 *   - Admin UI (`components/globalSettings/NewClientDefaultsSection.jsx`)
 *   - Global Settings API/service (`services/globalSettingsService.js`)
 *   - Provisioning (`services/masterEngineAdminService.js`)
 *   - Self-serve onboarding (`services/selfServeOnboardingService.js`)
 *
 * Strictly zero Node-only or `services/*` imports.
 * ============================================================================
 */

import {
  AUTOMATION_FREQUENCY_OPTIONS,
  DEFAULT_DIRECT_COST_VAT,
  DEFAULT_DIRECT_COST_VAT_OPTIONS,
  INVOICE_NUMBER_FORMATTING_OPTIONS,
  parseAccountingFloat,
  parseAutoMatchDrafts,
  sanitizeFormulaInput,
} from "./helpers.js";
import {
  EXPENSE_SYNC_RULE_CATALOG,
  INVOICE_SYNC_RULE_CATALOG,
  getAccountingRuleModeOptions,
} from "./crmSyncPermissions.js";
import { normalizeJobCostingPct } from "../services/calcEngine/wave10DirectCostsVersion.js";

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const NEW_CLIENT_DEFAULTS_OPTIONS = Object.freeze({
  revenueFocus: Object.freeze(["Revenue", "Income"]),
  directCostsMode: Object.freeze(["Contractors", "Pass-through"]),
  contractorsHandling: Object.freeze([
    Object.freeze({ value: "Notes metadata", label: "Metadata notes (default)" }),
    Object.freeze({ value: "Cell values", label: "Cell values" }),
  ]),
  yesNo: Object.freeze(["Yes", "No"]),
  primaryCurrency: Object.freeze(["GBP", "EUR", "USD"]),
  currencySymbol: Object.freeze(["£", "$", "€"]),
  thousandsSeparator: Object.freeze([
    Object.freeze({ value: ",", label: "Comma ( , )" }),
    Object.freeze({ value: ".", label: "Dot ( . )" }),
  ]),
  invoiceMethod: Object.freeze(["Whole"]),
  vatQuarters: Object.freeze([
    "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    "Feb-Apr, May-Jul, Aug-Oct, Nov-Jan",
    "Mar-May, Jun-Aug, Sep-Nov, Dec-Feb",
  ]),
  vatPaymentScheme: Object.freeze(["Accrual", "Cash"]),
  taxPaymentMethod: Object.freeze(["Standard", "Transfers"]),
  payeCycle: Object.freeze(["Monthly", "Quarterly"]),
  hoursPerWorkday: Object.freeze(["7", "7.5", "8"]),
  jobCostingStyle: Object.freeze([
    Object.freeze({ value: "Standard", label: "Standard" }),
    Object.freeze({ value: "JobCosting", label: "Job costing (day rates & success fees)" }),
  ]),
  revenueSpreadMethod: Object.freeze(["EvenByMonth", "EvenByDay", "EvenByDayFlatMonths"]),
  profitShareAccrual: Object.freeze(["None", "Monthly"]),
  profitSharePayment: Object.freeze([
    "None",
    "YearlyM12",
    "YearlyM13",
    "YearlyM14",
    "YearlyM15",
    "YearlyM16",
  ]),
  rechargedExpensesDeliveryPct: Object.freeze([
    Object.freeze({ value: 1, label: "100% (Cost of sales)" }),
    Object.freeze({ value: 0, label: "0% (Overheads)" }),
  ]),
  frequencies: Object.freeze(["", "Daily", ...AUTOMATION_FREQUENCY_OPTIONS]),
  invoiceNumberFormatting: INVOICE_NUMBER_FORMATTING_OPTIONS,
  crmDefaultDealType: Object.freeze([
    "From CRM",
    "All project",
    "All retainer",
    "FromCRMOrAllProject",
    "FromCRMOrAllRetainer",
    "FromCRMConvertOrAllProject",
    "FromCRMConvertOrAllRetainer",
  ]),
  monthsCompare: Object.freeze(["1", "3", "6", "7", "12", "13"]),
  invoiceHandlingMethod: Object.freeze(["None", "Look for slot", "Create new job", "Look then create"]),
  expenseHandlingMethod: Object.freeze(["None", "Look for slot", "Look then create"]),
  defaultProjectSplit: Object.freeze([
    "None",
    "100 at end",
    "50-50",
    "50-25-25",
    "25-25-50",
    "25-75",
    "33-33-33",
    "Even-Split",
  ]),
  defaultDirectCostVat: DEFAULT_DIRECT_COST_VAT_OPTIONS,
  autoMatchDrafts: Object.freeze(["Yes", "Exact match only", "No"]),
});

export {
  EXPENSE_SYNC_RULE_CATALOG,
  INVOICE_SYNC_RULE_CATALOG,
  getAccountingRuleModeOptions,
};

const BUILTIN_COMMON_MAIN = Object.freeze({
  fyCount: 3,
  revenueOrIncomeMode: "Revenue",
  directCostsMode: "Contractors",
  useDirectContractorCosts: "No",
  useDirectPassthroughCosts: "No",
  jobCostingPct: 0,
  cashflowContractorsMethod: "Notes metadata",
  useGrossProfitMethod: "Yes",
  primaryCurrency: "GBP",
  currencySymbol: "£",
  thousandsSeparator: ",",
  invoiceMethod: "Whole",
  vatQuarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
  vatPaymentScheme: "Accrual",
  vatRate: 0.2,
  taxPaymentMethod: "Standard",
  payeCycle: "Monthly",
  employmentAllowanceEligible: "No",
  employmentAllowanceAmount: 0,
  personalIncomeTaxManaged: "Yes",
  hoursPerWorkday: 7.5,
  jobCostingStyle: "Standard",
  standardChargeOutRate: 2750,
  contractorDayRate: 2000,
  revenueSpreadMethod: "EvenByMonth",
  unevenSplit: "Yes",
  noEndDateRetainerMonths: 18,
  rechargedExpensesDeliveryPct: 1,
  profitSharePct: 0,
  profitShareAccrual: "Monthly",
  profitSharePayment: "None",
  makingUpCosPct: 0,
  externalSheetLinking: "No",
});

const BUILTIN_COMMON_INVOICES = Object.freeze({
  monthsToCompare: "6",
  monthsForOthers: "6",
  handlingMethod: "Look for slot",
  monthTolerance: "0",
  includeHalfThird: "Yes",
  defaultProjectInvoiceDetails: "50-50",
  defaultRetainerInvoiceDate: "28",
  defaultDaysToPay: "30",
  updateDaysToPayNewMonth: "Yes",
  createInvoiceRowsRetainers: "Yes",
  stalePushDays: "7",
  autoMatchDrafts: "No",
  discrepancies: Object.freeze({
    missingInvoice: "Include",
    clientMismatch: "Include",
    invAmtMismatch: "Include",
    sentDateMismatch: "Include",
    duplicateInvNo: "Ignore",
    fullyPaidMismatch: "Include",
    statusMismatch: "Include",
    selectDuplicateOverride: "Yes",
  }),
});

const BUILTIN_COMMON_EXPENSES = Object.freeze({
  monthsToCompare: "6",
  monthsForOthers: "6",
  defaultDirectCostDetails: "50-50",
  defaultDirectCostVat: DEFAULT_DIRECT_COST_VAT,
  defaultRetainerExpenseDate: "28",
  handlingMethod: "Look for slot",
  monthTolerance: "0",
  stalePushDays: "7",
  discrepancies: Object.freeze({
    missingCost: "Include",
    duplicateAppId: "Ignore",
    descrMismatch: "Include",
    amountMismatch: "Include",
    vatMismatch: "Include",
    recDateMismatch: "Include",
    payDateMismatch: "Include",
    statusMismatch: "Include",
  }),
});

const BUILTIN_COMMON_CRM = Object.freeze({
  monthsToCompare: "6",
  monthsForOthers: "6",
  pipelineAddJobsToConf: "Yes",
});

const BUILTIN_COMMON_NB_TO_FIND = Object.freeze({
  useTargets: "No",
  useBudgetForTargets: "Yes",
  directCostsPct: "0%",
  directContractorCostsPct: "0%",
  directPassthroughCostsPct: "0%",
  perFyListsEnabled: true,
});

export const BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS = Object.freeze({
  main: BUILTIN_COMMON_MAIN,
  portalFeatureFlags: Object.freeze({
    showStaffCostsRatio: "Yes",
    showCashMenu: "Yes",
    showTaxes: "No",
    showBudget: "Yes",
    showCashflowChart: "Yes",
    showLast12MonthsChart: "Yes",
    showTrendlines: "Yes",
    showLeadSourceAnalysis: "No",
    showExpansionBreakdowns: "Yes",
  }),
  automation: Object.freeze({
    automationEnabled: true,
    invoiceNumberFormatting: "StripPre",
    crmDefaultDealType: "From CRM",
    frequencies: Object.freeze({
      invoices: "Daily",
      crm: "Daily",
      expenses: "Daily",
    }),
    invoices: BUILTIN_COMMON_INVOICES,
    expenses: BUILTIN_COMMON_EXPENSES,
    crm: BUILTIN_COMMON_CRM,
  }),
  nbToFind: BUILTIN_COMMON_NB_TO_FIND,
});

export const BUILTIN_SELF_SERVE_NEW_CLIENT_DEFAULTS = Object.freeze({
  main: BUILTIN_COMMON_MAIN,
  portalFeatureFlags: Object.freeze({
    showStaffCostsRatio: "Yes",
    showCashMenu: "No",
    showTaxes: "No",
    showBudget: "No",
    showCashflowChart: "No",
    showLast12MonthsChart: "Yes",
    showTrendlines: "Yes",
    showLeadSourceAnalysis: "No",
    showExpansionBreakdowns: "Yes",
  }),
  automation: Object.freeze({
    automationEnabled: false,
    invoiceNumberFormatting: "StripPre",
    crmDefaultDealType: "All project",
    frequencies: Object.freeze({
      invoices: "2 hrs",
      crm: "1 hr",
      expenses: "2 hrs",
    }),
    invoices: BUILTIN_COMMON_INVOICES,
    expenses: BUILTIN_COMMON_EXPENSES,
    crm: BUILTIN_COMMON_CRM,
  }),
  nbToFind: BUILTIN_COMMON_NB_TO_FIND,
});

export const DEFAULT_NEW_CLIENT_DEFAULTS = Object.freeze({
  standard: BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS,
  selfServe: BUILTIN_SELF_SERVE_NEW_CLIENT_DEFAULTS,
});

const INVOICE_FORMATTING_VALUES = NEW_CLIENT_DEFAULTS_OPTIONS.invoiceNumberFormatting.map((o) => o.value);
const CONTRACTORS_HANDLING_VALUES = NEW_CLIENT_DEFAULTS_OPTIONS.contractorsHandling.map((o) => o.value);
const THOUSANDS_SEP_VALUES = NEW_CLIENT_DEFAULTS_OPTIONS.thousandsSeparator.map((o) => o.value);
const JOB_COSTING_VALUES = NEW_CLIENT_DEFAULTS_OPTIONS.jobCostingStyle.map((o) => o.value);
const RULE_ACTION_VALUES = Object.freeze(["Include", "Exclude", "Ignore"]);
const YES_NO_VALUES = NEW_CLIENT_DEFAULTS_OPTIONS.yesNo;

function safeObj_(val) {
  return val && typeof val === "object" && !Array.isArray(val) ? val : {};
}

function getOwn_(obj, key) {
  if (!obj || typeof obj !== "object" || PROTOTYPE_KEYS.has(key)) return undefined;
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function pickEnum_(raw, allowed, fallback) {
  if (raw === undefined || raw === null) return fallback;
  const cleaned = String(sanitizeFormulaInput(String(raw))).trim();
  if (allowed.includes(cleaned)) return cleaned;
  const lower = cleaned.toLowerCase();
  const matched = allowed.find((opt) => String(opt).toLowerCase() === lower);
  return matched !== undefined ? matched : fallback;
}

function pickYesNo_(raw, fallback = "Yes") {
  if (raw === true) return "Yes";
  if (raw === false) return "No";
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const lower = String(raw).trim().toLowerCase();
  if (lower === "yes" || lower === "true" || lower === "1") return "Yes";
  if (lower === "no" || lower === "false" || lower === "0") return "No";
  return fallback;
}

function parseDecimalRatio_(raw, fallback = 0) {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return fallback;
    const val = raw > 1 ? raw / 100 : raw;
    return Math.max(0, Math.min(1, Math.round(val * 1e6) / 1e6));
  }
  if (raw === undefined || raw === null) return fallback;
  const str = String(sanitizeFormulaInput(String(raw))).trim();
  if (!str) return fallback;
  const parsed = parseAccountingFloat(str, { stripPercent: true, strict: true });
  if (parsed === null || !Number.isFinite(parsed)) return fallback;
  const ratio = !str.endsWith("%") && parsed > 1 ? parsed / 100 : parsed;
  return Math.max(0, Math.min(1, Math.round(ratio * 1e6) / 1e6));
}

function parsePercentString_(raw, fallback = "0%") {
  const ratio = parseDecimalRatio_(raw, parseDecimalRatio_(fallback, 0));
  const pct = Math.round(ratio * 10000) / 100;
  return `${pct}%`;
}

function parseClampedNumber_(raw, { min = 0, max = 1e9, fallback = 0, integer = false } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const cleaned =
    typeof raw === "number"
      ? raw
      : parseAccountingFloat(raw, { stripPercent: false, strict: true });
  if (cleaned === null || !Number.isFinite(cleaned)) return fallback;
  const clamped = Math.max(min, Math.min(max, cleaned));
  return integer ? Math.trunc(clamped) : Math.round(clamped * 100) / 100;
}

function pickStringInt_(raw, { min = 0, max = 365, fallback = "0" } = {}) {
  const fb = parseInt(String(fallback), 10) || 0;
  return String(parseClampedNumber_(raw, { min, max, fallback: fb, integer: true }));
}

function normalizeContractorsHandling_(raw, fallback = "Notes metadata") {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const lower = String(sanitizeFormulaInput(String(raw))).trim().toLowerCase();
  if (lower.includes("cell")) return "Cell values";
  if (lower.includes("notes")) return "Notes metadata";
  return pickEnum_(raw, CONTRACTORS_HANDLING_VALUES, fallback);
}

function normalizeRechargedDeliveryPct_(raw, fallback = 1) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const ratio = parseDecimalRatio_(raw, fallback);
  return ratio >= 0.5 ? 1 : 0;
}

/**
 * @param {any} profile
 */
export function cloneNewClientDefaultsProfile(profile) {
  return JSON.parse(JSON.stringify(profile || BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS));
}

/**
 * Derives Wave 10 dual direct-cost percentages (`directContractorCostsPct`,
 * `directPassthroughCostsPct`) from the total `directCostsPct`, mode flags, and
 * any existing split (preserving ratios when both buckets are enabled).
 * @param {{ directCostsPct?: any, useDirectContractorCosts?: any, useDirectPassthroughCosts?: any, revenueOrIncomeMode?: any, existingContractorPct?: any, existingPassthroughPct?: any }} [opts]
 * @returns {{ directContractorCostsPct: string, directPassthroughCostsPct: string }}
 */
export function deriveWave10NbDualDirectCostsPcts({
  directCostsPct = "0%",
  useDirectContractorCosts = "No",
  useDirectPassthroughCosts = "No",
  revenueOrIncomeMode = "Revenue",
  existingContractorPct = undefined,
  existingPassthroughPct = undefined,
} = {}) {
  const totalRatio = parseDecimalRatio_(directCostsPct, 0);
  const totalPct100 = Math.round(totalRatio * 10000) / 100;
  const totalStr = `${totalPct100}%`;
  const isIncome = String(revenueOrIncomeMode || "Revenue").trim().toLowerCase() === "income";
  const useContr =
    useDirectContractorCosts === true ||
    String(useDirectContractorCosts || "").trim().toLowerCase() === "yes";
  const usePt =
    isIncome ||
    useDirectPassthroughCosts === true ||
    String(useDirectPassthroughCosts || "").trim().toLowerCase() === "yes";

  if (totalPct100 <= 0) {
    return { directContractorCostsPct: "0%", directPassthroughCostsPct: "0%" };
  }
  if (isIncome || (!useContr && usePt)) {
    return { directContractorCostsPct: "0%", directPassthroughCostsPct: totalStr };
  }
  if (useContr && !usePt) {
    return { directContractorCostsPct: totalStr, directPassthroughCostsPct: "0%" };
  }
  if (useContr && usePt) {
    const prevC = parseDecimalRatio_(existingContractorPct, 0);
    const prevP = parseDecimalRatio_(existingPassthroughPct, 0);
    if (prevC + prevP > 0) {
      const cPct100 = Math.round(totalPct100 * (prevC / (prevC + prevP)) * 100) / 100;
      const pPct100 = Math.round((totalPct100 - cPct100) * 100) / 100;
      return { directContractorCostsPct: `${cPct100}%`, directPassthroughCostsPct: `${pPct100}%` };
    }
    return { directContractorCostsPct: totalStr, directPassthroughCostsPct: "0%" };
  }
  return { directContractorCostsPct: "0%", directPassthroughCostsPct: "0%" };
}

/**
 * @param {any} rawProfile
 * @param {any} [fallbackProfile]
 */
export function normalizeNewClientDefaultsProfile(
  rawProfile,
  fallbackProfile = BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS
) {
  const src = safeObj_(rawProfile);
  const fb = safeObj_(fallbackProfile);

  const srcMain = safeObj_(getOwn_(src, "main"));
  const fbMain = safeObj_(getOwn_(fb, "main"));
  const revenueOrIncomeMode = pickEnum_(
    getOwn_(srcMain, "revenueOrIncomeMode"),
    NEW_CLIENT_DEFAULTS_OPTIONS.revenueFocus,
    fbMain.revenueOrIncomeMode || "Revenue"
  );
  const rawDirectCostsMode = pickEnum_(
    getOwn_(srcMain, "directCostsMode"),
    NEW_CLIENT_DEFAULTS_OPTIONS.directCostsMode,
    fbMain.directCostsMode || "Contractors"
  );
  const directCostsMode =
    revenueOrIncomeMode === "Income" ? "Pass-through" : rawDirectCostsMode;
  const rawJobCostingPct = getOwn_(srcMain, "jobCostingPct");
  const fbJobCostingPct = normalizeJobCostingPct(fbMain.jobCostingPct ?? 0, 0);
  const parsedJobCostingPct =
    rawJobCostingPct !== undefined && rawJobCostingPct !== null && String(rawJobCostingPct).trim() !== ""
      ? normalizeJobCostingPct(rawJobCostingPct, fbJobCostingPct)
      : fbJobCostingPct;
  const jobCostingPct = Math.max(0, Math.min(10, Math.round(parsedJobCostingPct * 1e8) / 1e8));
  const rawUseContr = pickYesNo_(
    getOwn_(srcMain, "useDirectContractorCosts"),
    fbMain.useDirectContractorCosts || "No"
  );
  const useDirectContractorCosts = Number(jobCostingPct) > 0 ? "Yes" : rawUseContr;
  const rawUsePt = pickYesNo_(
    getOwn_(srcMain, "useDirectPassthroughCosts"),
    fbMain.useDirectPassthroughCosts || "No"
  );
  const useDirectPassthroughCosts = revenueOrIncomeMode === "Income" ? "Yes" : rawUsePt;

  const main = {
    fyCount: parseClampedNumber_(getOwn_(srcMain, "fyCount"), {
      min: 3,
      max: 10,
      fallback: fbMain.fyCount ?? 3,
      integer: true,
    }),
    revenueOrIncomeMode,
    directCostsMode,
    useDirectContractorCosts,
    useDirectPassthroughCosts,
    jobCostingPct,
    cashflowContractorsMethod: normalizeContractorsHandling_(
      getOwn_(srcMain, "cashflowContractorsMethod"),
      fbMain.cashflowContractorsMethod || "Notes metadata"
    ),
    useGrossProfitMethod: pickYesNo_(
      getOwn_(srcMain, "useGrossProfitMethod"),
      fbMain.useGrossProfitMethod || "Yes"
    ),
    primaryCurrency: pickEnum_(
      getOwn_(srcMain, "primaryCurrency"),
      NEW_CLIENT_DEFAULTS_OPTIONS.primaryCurrency,
      fbMain.primaryCurrency || "GBP"
    ),
    currencySymbol: pickEnum_(
      getOwn_(srcMain, "currencySymbol"),
      NEW_CLIENT_DEFAULTS_OPTIONS.currencySymbol,
      fbMain.currencySymbol || "£"
    ),
    thousandsSeparator: pickEnum_(
      getOwn_(srcMain, "thousandsSeparator"),
      THOUSANDS_SEP_VALUES,
      fbMain.thousandsSeparator || ","
    ),
    invoiceMethod: pickEnum_(
      getOwn_(srcMain, "invoiceMethod"),
      NEW_CLIENT_DEFAULTS_OPTIONS.invoiceMethod,
      fbMain.invoiceMethod || "Whole"
    ),
    vatQuarters: pickEnum_(
      getOwn_(srcMain, "vatQuarters"),
      NEW_CLIENT_DEFAULTS_OPTIONS.vatQuarters,
      fbMain.vatQuarters || "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec"
    ),
    vatPaymentScheme: pickEnum_(
      getOwn_(srcMain, "vatPaymentScheme"),
      NEW_CLIENT_DEFAULTS_OPTIONS.vatPaymentScheme,
      fbMain.vatPaymentScheme || "Accrual"
    ),
    vatRate: parseDecimalRatio_(getOwn_(srcMain, "vatRate"), fbMain.vatRate ?? 0.2),
    taxPaymentMethod: pickEnum_(
      getOwn_(srcMain, "taxPaymentMethod"),
      NEW_CLIENT_DEFAULTS_OPTIONS.taxPaymentMethod,
      fbMain.taxPaymentMethod || "Standard"
    ),
    payeCycle: pickEnum_(
      getOwn_(srcMain, "payeCycle"),
      NEW_CLIENT_DEFAULTS_OPTIONS.payeCycle,
      fbMain.payeCycle || "Monthly"
    ),
    employmentAllowanceEligible: pickYesNo_(
      getOwn_(srcMain, "employmentAllowanceEligible"),
      fbMain.employmentAllowanceEligible || "No"
    ),
    employmentAllowanceAmount: parseClampedNumber_(
      getOwn_(srcMain, "employmentAllowanceAmount"),
      { min: 0, max: 1000000, fallback: fbMain.employmentAllowanceAmount ?? 0 }
    ),
    personalIncomeTaxManaged: pickYesNo_(
      getOwn_(srcMain, "personalIncomeTaxManaged"),
      fbMain.personalIncomeTaxManaged || "Yes"
    ),
    hoursPerWorkday: parseClampedNumber_(getOwn_(srcMain, "hoursPerWorkday"), {
      min: 1,
      max: 24,
      fallback: fbMain.hoursPerWorkday ?? 7.5,
    }),
    jobCostingStyle: pickEnum_(
      getOwn_(srcMain, "jobCostingStyle"),
      JOB_COSTING_VALUES,
      fbMain.jobCostingStyle || "Standard"
    ),
    standardChargeOutRate: parseClampedNumber_(
      getOwn_(srcMain, "standardChargeOutRate"),
      { min: 0, max: 1000000, fallback: fbMain.standardChargeOutRate ?? 2750 }
    ),
    contractorDayRate: parseClampedNumber_(
      getOwn_(srcMain, "contractorDayRate"),
      { min: 0, max: 1000000, fallback: fbMain.contractorDayRate ?? 2000 }
    ),
    revenueSpreadMethod: pickEnum_(
      getOwn_(srcMain, "revenueSpreadMethod"),
      NEW_CLIENT_DEFAULTS_OPTIONS.revenueSpreadMethod,
      fbMain.revenueSpreadMethod || "EvenByMonth"
    ),
    unevenSplit: pickYesNo_(getOwn_(srcMain, "unevenSplit"), fbMain.unevenSplit || "Yes"),
    noEndDateRetainerMonths: parseClampedNumber_(
      getOwn_(srcMain, "noEndDateRetainerMonths"),
      { min: 1, max: 120, fallback: fbMain.noEndDateRetainerMonths ?? 18, integer: true }
    ),
    rechargedExpensesDeliveryPct: normalizeRechargedDeliveryPct_(
      getOwn_(srcMain, "rechargedExpensesDeliveryPct"),
      fbMain.rechargedExpensesDeliveryPct ?? 1
    ),
    profitSharePct: parseDecimalRatio_(
      getOwn_(srcMain, "profitSharePct"),
      fbMain.profitSharePct ?? 0
    ),
    profitShareAccrual: pickEnum_(
      getOwn_(srcMain, "profitShareAccrual"),
      NEW_CLIENT_DEFAULTS_OPTIONS.profitShareAccrual,
      fbMain.profitShareAccrual || "Monthly"
    ),
    profitSharePayment: pickEnum_(
      getOwn_(srcMain, "profitSharePayment"),
      NEW_CLIENT_DEFAULTS_OPTIONS.profitSharePayment,
      fbMain.profitSharePayment || "None"
    ),
    makingUpCosPct: parseDecimalRatio_(
      getOwn_(srcMain, "makingUpCosPct"),
      fbMain.makingUpCosPct ?? 0
    ),
    externalSheetLinking: pickYesNo_(
      getOwn_(srcMain, "externalSheetLinking"),
      fbMain.externalSheetLinking || "No"
    ),
  };

  const srcFlags = safeObj_(getOwn_(src, "portalFeatureFlags"));
  const fbFlags = safeObj_(getOwn_(fb, "portalFeatureFlags"));
  const portalFeatureFlags = {
    showStaffCostsRatio: pickYesNo_(
      getOwn_(srcFlags, "showStaffCostsRatio"),
      fbFlags.showStaffCostsRatio || "Yes"
    ),
    showCashMenu: pickYesNo_(getOwn_(srcFlags, "showCashMenu"), fbFlags.showCashMenu || "Yes"),
    showTaxes: pickYesNo_(getOwn_(srcFlags, "showTaxes"), fbFlags.showTaxes || "No"),
    showBudget: pickYesNo_(getOwn_(srcFlags, "showBudget"), fbFlags.showBudget || "Yes"),
    showCashflowChart: pickYesNo_(
      getOwn_(srcFlags, "showCashflowChart"),
      fbFlags.showCashflowChart || "Yes"
    ),
    showLast12MonthsChart: pickYesNo_(
      getOwn_(srcFlags, "showLast12MonthsChart"),
      fbFlags.showLast12MonthsChart || "Yes"
    ),
    showTrendlines: pickYesNo_(
      getOwn_(srcFlags, "showTrendlines"),
      fbFlags.showTrendlines || "Yes"
    ),
    showLeadSourceAnalysis: pickYesNo_(
      getOwn_(srcFlags, "showLeadSourceAnalysis"),
      fbFlags.showLeadSourceAnalysis || "No"
    ),
    showExpansionBreakdowns: pickYesNo_(
      getOwn_(srcFlags, "showExpansionBreakdowns"),
      fbFlags.showExpansionBreakdowns || "Yes"
    ),
  };

  const srcAuto = safeObj_(getOwn_(src, "automation"));
  const fbAuto = safeObj_(getOwn_(fb, "automation"));
  const srcFreq = safeObj_(getOwn_(srcAuto, "frequencies"));
  const fbFreq = safeObj_(getOwn_(fbAuto, "frequencies"));
  const srcInv = safeObj_(getOwn_(srcAuto, "invoices"));
  const fbInv = safeObj_(getOwn_(fbAuto, "invoices"));
  const srcInvDisc = safeObj_(getOwn_(srcInv, "discrepancies"));
  const fbInvDisc = safeObj_(getOwn_(fbInv, "discrepancies"));
  const srcExp = safeObj_(getOwn_(srcAuto, "expenses"));
  const fbExp = safeObj_(getOwn_(fbAuto, "expenses"));
  const srcExpDisc = safeObj_(getOwn_(srcExp, "discrepancies"));
  const fbExpDisc = safeObj_(getOwn_(fbExp, "discrepancies"));
  const srcCrm = safeObj_(getOwn_(srcAuto, "crm"));
  const fbCrm = safeObj_(getOwn_(fbAuto, "crm"));

  const automation = {
    automationEnabled:
      typeof getOwn_(srcAuto, "automationEnabled") === "boolean"
        ? getOwn_(srcAuto, "automationEnabled")
        : Boolean(fbAuto.automationEnabled),
    invoiceNumberFormatting: pickEnum_(
      getOwn_(srcAuto, "invoiceNumberFormatting"),
      INVOICE_FORMATTING_VALUES,
      fbAuto.invoiceNumberFormatting || "StripPre"
    ),
    crmDefaultDealType: pickEnum_(
      getOwn_(srcAuto, "crmDefaultDealType"),
      NEW_CLIENT_DEFAULTS_OPTIONS.crmDefaultDealType,
      fbAuto.crmDefaultDealType || "From CRM"
    ),
    frequencies: {
      invoices: pickEnum_(
        getOwn_(srcFreq, "invoices"),
        NEW_CLIENT_DEFAULTS_OPTIONS.frequencies,
        fbFreq.invoices ?? "Daily"
      ),
      crm: pickEnum_(
        getOwn_(srcFreq, "crm"),
        NEW_CLIENT_DEFAULTS_OPTIONS.frequencies,
        fbFreq.crm ?? "Daily"
      ),
      expenses: pickEnum_(
        getOwn_(srcFreq, "expenses"),
        NEW_CLIENT_DEFAULTS_OPTIONS.frequencies,
        fbFreq.expenses ?? "Daily"
      ),
    },
    invoices: {
      monthsToCompare: pickEnum_(
        getOwn_(srcInv, "monthsToCompare"),
        NEW_CLIENT_DEFAULTS_OPTIONS.monthsCompare,
        fbInv.monthsToCompare || "6"
      ),
      monthsForOthers: pickEnum_(
        getOwn_(srcInv, "monthsForOthers"),
        NEW_CLIENT_DEFAULTS_OPTIONS.monthsCompare,
        fbInv.monthsForOthers || "6"
      ),
      handlingMethod: pickEnum_(
        getOwn_(srcInv, "handlingMethod"),
        NEW_CLIENT_DEFAULTS_OPTIONS.invoiceHandlingMethod,
        fbInv.handlingMethod || "Look for slot"
      ),
      monthTolerance: pickStringInt_(getOwn_(srcInv, "monthTolerance"), {
        min: 0,
        max: 12,
        fallback: fbInv.monthTolerance || "0",
      }),
      includeHalfThird: pickYesNo_(
        getOwn_(srcInv, "includeHalfThird"),
        fbInv.includeHalfThird || "Yes"
      ),
      defaultProjectInvoiceDetails: pickEnum_(
        getOwn_(srcInv, "defaultProjectInvoiceDetails"),
        NEW_CLIENT_DEFAULTS_OPTIONS.defaultProjectSplit,
        fbInv.defaultProjectInvoiceDetails || "50-50"
      ),
      defaultRetainerInvoiceDate: pickStringInt_(getOwn_(srcInv, "defaultRetainerInvoiceDate"), {
        min: 1,
        max: 31,
        fallback: fbInv.defaultRetainerInvoiceDate || "28",
      }),
      defaultDaysToPay: pickStringInt_(getOwn_(srcInv, "defaultDaysToPay"), {
        min: 0,
        max: 365,
        fallback: fbInv.defaultDaysToPay || "30",
      }),
      updateDaysToPayNewMonth: pickYesNo_(
        getOwn_(srcInv, "updateDaysToPayNewMonth"),
        fbInv.updateDaysToPayNewMonth || "Yes"
      ),
      createInvoiceRowsRetainers: pickYesNo_(
        getOwn_(srcInv, "createInvoiceRowsRetainers"),
        fbInv.createInvoiceRowsRetainers || "Yes"
      ),
      stalePushDays: pickStringInt_(getOwn_(srcInv, "stalePushDays"), {
        min: 0,
        max: 365,
        fallback: fbInv.stalePushDays || "7",
      }),
      autoMatchDrafts: parseAutoMatchDrafts(
        getOwn_(srcInv, "autoMatchDrafts"),
        fbInv.autoMatchDrafts || "No"
      ),
      discrepancies: {
        missingInvoice: pickEnum_(
          getOwn_(srcInvDisc, "missingInvoice"),
          RULE_ACTION_VALUES,
          fbInvDisc.missingInvoice || "Include"
        ),
        clientMismatch: pickEnum_(
          getOwn_(srcInvDisc, "clientMismatch"),
          RULE_ACTION_VALUES,
          fbInvDisc.clientMismatch || "Include"
        ),
        invAmtMismatch: pickEnum_(
          getOwn_(srcInvDisc, "invAmtMismatch"),
          RULE_ACTION_VALUES,
          fbInvDisc.invAmtMismatch || "Include"
        ),
        sentDateMismatch: pickEnum_(
          getOwn_(srcInvDisc, "sentDateMismatch"),
          RULE_ACTION_VALUES,
          fbInvDisc.sentDateMismatch || "Include"
        ),
        duplicateInvNo: pickEnum_(
          getOwn_(srcInvDisc, "duplicateInvNo"),
          RULE_ACTION_VALUES,
          fbInvDisc.duplicateInvNo || "Ignore"
        ),
        fullyPaidMismatch: pickEnum_(
          getOwn_(srcInvDisc, "fullyPaidMismatch"),
          RULE_ACTION_VALUES,
          fbInvDisc.fullyPaidMismatch || "Include"
        ),
        statusMismatch: pickEnum_(
          getOwn_(srcInvDisc, "statusMismatch"),
          RULE_ACTION_VALUES,
          fbInvDisc.statusMismatch || "Include"
        ),
        selectDuplicateOverride: pickEnum_(
          getOwn_(srcInvDisc, "selectDuplicateOverride"),
          YES_NO_VALUES,
          fbInvDisc.selectDuplicateOverride || "Yes"
        ),
      },
    },
    expenses: {
      monthsToCompare: pickEnum_(
        getOwn_(srcExp, "monthsToCompare"),
        NEW_CLIENT_DEFAULTS_OPTIONS.monthsCompare,
        fbExp.monthsToCompare || "6"
      ),
      monthsForOthers: pickEnum_(
        getOwn_(srcExp, "monthsForOthers"),
        NEW_CLIENT_DEFAULTS_OPTIONS.monthsCompare,
        fbExp.monthsForOthers || "6"
      ),
      defaultDirectCostDetails: pickEnum_(
        getOwn_(srcExp, "defaultDirectCostDetails"),
        NEW_CLIENT_DEFAULTS_OPTIONS.defaultProjectSplit,
        fbExp.defaultDirectCostDetails || "50-50"
      ),
      defaultDirectCostVat: pickEnum_(
        getOwn_(srcExp, "defaultDirectCostVat"),
        DEFAULT_DIRECT_COST_VAT_OPTIONS,
        fbExp.defaultDirectCostVat || DEFAULT_DIRECT_COST_VAT
      ),
      defaultRetainerExpenseDate: pickStringInt_(getOwn_(srcExp, "defaultRetainerExpenseDate"), {
        min: 1,
        max: 31,
        fallback: fbExp.defaultRetainerExpenseDate || "28",
      }),
      handlingMethod: pickEnum_(
        getOwn_(srcExp, "handlingMethod"),
        NEW_CLIENT_DEFAULTS_OPTIONS.expenseHandlingMethod,
        fbExp.handlingMethod || "Look for slot"
      ),
      monthTolerance: pickStringInt_(getOwn_(srcExp, "monthTolerance"), {
        min: 0,
        max: 12,
        fallback: fbExp.monthTolerance || "0",
      }),
      stalePushDays: pickStringInt_(getOwn_(srcExp, "stalePushDays"), {
        min: 0,
        max: 365,
        fallback: fbExp.stalePushDays || "7",
      }),
      discrepancies: {
        missingCost: pickEnum_(
          getOwn_(srcExpDisc, "missingCost"),
          RULE_ACTION_VALUES,
          fbExpDisc.missingCost || "Include"
        ),
        duplicateAppId: pickEnum_(
          getOwn_(srcExpDisc, "duplicateAppId"),
          RULE_ACTION_VALUES,
          fbExpDisc.duplicateAppId || "Ignore"
        ),
        descrMismatch: pickEnum_(
          getOwn_(srcExpDisc, "descrMismatch"),
          RULE_ACTION_VALUES,
          fbExpDisc.descrMismatch || "Include"
        ),
        amountMismatch: pickEnum_(
          getOwn_(srcExpDisc, "amountMismatch"),
          RULE_ACTION_VALUES,
          fbExpDisc.amountMismatch || "Include"
        ),
        vatMismatch: pickEnum_(
          getOwn_(srcExpDisc, "vatMismatch"),
          RULE_ACTION_VALUES,
          fbExpDisc.vatMismatch || "Include"
        ),
        recDateMismatch: pickEnum_(
          getOwn_(srcExpDisc, "recDateMismatch"),
          RULE_ACTION_VALUES,
          fbExpDisc.recDateMismatch || "Include"
        ),
        payDateMismatch: pickEnum_(
          getOwn_(srcExpDisc, "payDateMismatch"),
          RULE_ACTION_VALUES,
          fbExpDisc.payDateMismatch || "Include"
        ),
        statusMismatch: pickEnum_(
          getOwn_(srcExpDisc, "statusMismatch"),
          RULE_ACTION_VALUES,
          fbExpDisc.statusMismatch || "Include"
        ),
      },
    },
    crm: {
      monthsToCompare: pickEnum_(
        getOwn_(srcCrm, "monthsToCompare"),
        NEW_CLIENT_DEFAULTS_OPTIONS.monthsCompare,
        fbCrm.monthsToCompare || "6"
      ),
      monthsForOthers: pickEnum_(
        getOwn_(srcCrm, "monthsForOthers"),
        NEW_CLIENT_DEFAULTS_OPTIONS.monthsCompare,
        fbCrm.monthsForOthers || "6"
      ),
      pipelineAddJobsToConf: pickYesNo_(
        getOwn_(srcCrm, "pipelineAddJobsToConf"),
        fbCrm.pipelineAddJobsToConf || "Yes"
      ),
    },
  };

  const srcNb = safeObj_(getOwn_(src, "nbToFind"));
  const fbNb = safeObj_(getOwn_(fb, "nbToFind"));
  const nbDirectCostsPct = parsePercentString_(
    getOwn_(srcNb, "directCostsPct"),
    fbNb.directCostsPct || "0%"
  );
  const rawNbContrPct = parsePercentString_(
    getOwn_(srcNb, "directContractorCostsPct"),
    fbNb.directContractorCostsPct || "0%"
  );
  const rawNbPtPct = parsePercentString_(
    getOwn_(srcNb, "directPassthroughCostsPct"),
    fbNb.directPassthroughCostsPct || "0%"
  );
  const shouldDeriveNbDual =
    parseDecimalRatio_(nbDirectCostsPct, 0) > 0 &&
    parseDecimalRatio_(rawNbContrPct, 0) === 0 &&
    parseDecimalRatio_(rawNbPtPct, 0) === 0;
  const derivedNbDual = shouldDeriveNbDual
    ? deriveWave10NbDualDirectCostsPcts({
        directCostsPct: nbDirectCostsPct,
        useDirectContractorCosts: main.useDirectContractorCosts,
        useDirectPassthroughCosts: main.useDirectPassthroughCosts,
        revenueOrIncomeMode: main.revenueOrIncomeMode,
        existingContractorPct: rawNbContrPct,
        existingPassthroughPct: rawNbPtPct,
      })
    : { directContractorCostsPct: rawNbContrPct, directPassthroughCostsPct: rawNbPtPct };

  const nbToFind = {
    useTargets: pickYesNo_(getOwn_(srcNb, "useTargets"), fbNb.useTargets || "No"),
    useBudgetForTargets: pickYesNo_(
      getOwn_(srcNb, "useBudgetForTargets"),
      fbNb.useBudgetForTargets || "Yes"
    ),
    directCostsPct: nbDirectCostsPct,
    directContractorCostsPct: derivedNbDual.directContractorCostsPct,
    directPassthroughCostsPct: derivedNbDual.directPassthroughCostsPct,
    perFyListsEnabled:
      typeof getOwn_(srcNb, "perFyListsEnabled") === "boolean"
        ? getOwn_(srcNb, "perFyListsEnabled")
        : Boolean(fbNb.perFyListsEnabled ?? true),
  };

  return {
    main,
    portalFeatureFlags,
    automation,
    nbToFind,
  };
}

export function normalizeNewClientDefaults(raw) {
  const src = safeObj_(raw);
  return {
    standard: normalizeNewClientDefaultsProfile(
      getOwn_(src, "standard"),
      BUILTIN_STANDARD_NEW_CLIENT_DEFAULTS
    ),
    selfServe: normalizeNewClientDefaultsProfile(
      getOwn_(src, "selfServe"),
      BUILTIN_SELF_SERVE_NEW_CLIENT_DEFAULTS
    ),
  };
}
