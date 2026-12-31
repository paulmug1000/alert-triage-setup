// Shared domain type blueprints for Pulse cross-service objects.
// Referenced via JSDoc `@param {import("../types/pulse-domain.js").Foo}` in `// @ts-check` modules.
// Zero runtime footprint — completely erased outside TypeScript / IDE checking.

export * from "./database.gen.js";

export type AccountingProviderKey = "xero" | "quickbooks" | "freeagent" | "sage";

import type {
  PulseJobCommissionsRow,
  PulseJobInvoicesRow,
  TenantKeyInfoRow,
} from "./database.gen.js";

export interface SupabaseSheetContext {
  clientId?: string | null;
  clientName?: string;
  normalizedKey?: string;
  masterSheetId?: string | null;
  clientSheetId?: string | null;
  reconSheetId?: string | null;
  spreadsheetId?: string | null;
  masterMode?: string;
  clientMode?: string;
  inputsMode?: string;
  sheetBridgeMode?: string;
  phase8Mode?: string;
  phase9CalcMode?: string;
  gridStorageRetired?: boolean;
  clientRow?: Record<string, any> | null;
  metadata?: Record<string, any> | null;
  [key: string]: any;
}

export interface FyMonthEntry {
  index?: number;
  ym: string;
  label?: string;
  shortLabel?: string;
  fyIndex?: number;
  monthInFy?: number;
  year?: number;
  month1?: number;
}

export interface FyCalendar {
  fyStartYear: number;
  fyStartMonth1: number;
  fyStartIso?: string;
  fyCount?: number;
  months: FyMonthEntry[];
  [key: string]: any;
}

export interface TenantKeyInfoHydrated extends Partial<TenantKeyInfoRow> {
  fyCalendar?: FyCalendar | null;
  bridgeFyCalendar?: FyCalendar | null;
  script_properties?: Record<string, any> | null;
  [key: string]: any;
}

export interface CompactInvoiceLineItem {
  id?: string;
  lineId?: string;
  LineItemID?: string;
  lineItemId?: string;
  Id?: string;
  d?: string;
  description?: string;
  a?: number | string;
  amountGbp?: number | string;
  amount?: number | string;
  LineAmount?: number | string;
  q?: number;
  u?: number;
  ac?: string;
  accountCode?: string;
  tx?: string;
}

export interface JobPlacementJobRef {
  id?: string;
  jobUuid?: string;
  parentRowNum?: number;
  sheet_row_num?: number | null;
  tabName?: string;
  tab_type?: string;
  client?: string;
  customer_name?: string | null;
  jobName?: string;
  job_name?: string | null;
  projectCode?: string;
  project_code?: string | null;
}

export interface InvoiceSlotPlacement {
  job?: JobPlacementJobRef;
  slotRow?: Partial<Omit<PulseJobInvoicesRow, "amount">> & { amount?: number | string | null };
  slot?: {
    id?: string;
    amount?: number | string | null;
    accounting_line_ids?: string[] | null;
    lineIds?: string[] | null;
  };
  rowOffset?: number;
  slotNum?: number;
  amount?: number | string | null;
  allocatedNetAmount?: number | string | null;
  accounting_line_ids?: string[] | null;
  lineIds?: string[] | null;
}

export interface StrictInvoicePlacement {
  job: JobPlacementJobRef;
  slotRow: Partial<Omit<PulseJobInvoicesRow, "amount">> & { amount?: number | string | null };
  rowOffset?: number;
  slotNum?: number;
}

export interface CommissionAgreementInput extends Partial<PulseJobCommissionsRow> {
  [key: string]: any;
}

export interface PaymentDayProfile {
  netPayDay?: number;
  payeNicDay?: number;
  pensionDay?: number;
  vatDdDay?: number;
  corpTaxDay?: number;
  dividendsDay?: number;
}

export interface TaxPaymentScheduleLeg {
  payment_ym?: string;
  amount?: number | string;
  paid_at?: string | null;
  reconciled_ym?: string | null;
  note?: string;
}

export interface ExistingTaxBillView {
  id?: string;
  status?: string;
  actualAmount?: number;
  defaultDueYm?: string;
  paidAt?: string | null;
  cashflowMode?: string;
  paymentSchedule?: TaxPaymentScheduleLeg[];
  rebalanceSchedule?: any[];
  [key: string]: any;
}

export interface TaxScheduleBillItem {
  periodKey?: string;
  periodLabel?: string;
  periodStartYm?: string;
  periodEndYm?: string;
  defaultDueYm?: string;
  defaultDueLabel?: string;
  modelledAmount?: number | null;
  monthlyAccrualsByYm?: Record<string, number> | null;
  isPlaceholder?: boolean;
  existingBill?: ExistingTaxBillView | null;
}

export interface TaxSchedulePayload {
  vatBills?: TaxScheduleBillItem[];
  corpTaxBills?: TaxScheduleBillItem[];
}

export interface ApPaymentRunConfig {
  mode?: "terms" | "weekly_weekday" | "monthly_days" | string;
  weekday?: number;
  monthDays?: number[];
}

export interface DirectCostSlotPlacement {
  job?: JobPlacementJobRef;
  slotRow?: Record<string, any>;
  slot?: {
    id?: string;
    amount?: number | string | null;
    accounting_line_ids?: string[] | null;
    lineIds?: string[] | null;
  };
  outgoingItemId?: string | null;
  contractorEntryId?: string | null;
  allocationId?: string | null;
  targetDomain?: "job_expense" | "contractor_entry" | "outgoing_overhead" | string;
  rowOffset?: number;
  slotNum?: number;
  amount?: number | string | null;
  allocatedNetAmount?: number | string | null;
  accounting_line_ids?: string[] | null;
  lineIds?: string[] | null;
}

export interface DirectCostAllocationLegInput {
  targetDomain: "job_expense" | "contractor_entry" | "outgoing_overhead";
  jobUuid?: string | null;
  retainerPeriodId?: string | null;
  outgoingItemUuid?: string | null;
  periodYm?: string;
  netAmount: number;
  vatAmount?: number | string | null;
  vatApplicable?: string;
  description?: string;
  notes?: string;
  accountingLineIds?: string[];
  updateJobBudget?: boolean;
  addToOverheadForecast?: boolean;
  costCategory?: string;
  cost_category?: string;
}

export interface ContractorCommitmentInput {
  id?: string | null;
  outgoingItemId: string;
  supplierMatchName?: string;
  title?: string;
  commitmentType: "fixed_monthly" | "day_rate";
  dayRate?: number;
  daysPerMonth?: number;
  monthlyAmount?: number;
  vatApplicable?: string;
  invoiceTiming?: string;
  paymentLagDays?: number;
  startYm: string;
  endYm?: string | null;
  isActive?: boolean;
  notes?: string;
}

export type PaymentTrancheDomain = "ar_invoice" | "ap_job_expense" | "ap_contractor_entry";
export type PaymentTrancheKind = "actual_settled" | "scheduled_instalment" | "remaining_balance";
export type PaymentTrancheStatus = "paid" | "scheduled" | "overdue";

export interface PaymentTrancheInput {
  id?: string | null;
  trancheIndex?: number;
  trancheKind?: PaymentTrancheKind;
  amountNet: number;
  amountVat?: number;
  amountGross?: number;
  ofWhichRecharged?: number;
  expectedOrPaidDate: string;
  overridePaymentDate?: string;
  status?: PaymentTrancheStatus;
  externalPaymentId?: string;
  notes?: string;
}

export interface PaymentTrancheSummary {
  tranches: Array<Record<string, any>>;
  paidNetAmount: number;
  balanceNetAmount: number;
  paidGrossAmount: number;
  balanceGrossAmount: number;
  sumNetAmount: number;
  sumDiffNet: number;
  sumMatchesParent: boolean;
  settledCount: number;
  openCount: number;
  nextOpenDateYmd: string;
}

export type JobRecognitionMode = "straight_line" | "custom_schedule" | "milestone_pct";
export type JobDirectCostPhasingMode = "follow_revenue" | "auto_even" | "custom_schedule";
export type JobPeriodRevenueMode = "auto" | "locked_amount" | "milestone_pct" | "paused" | "closed_pin";
export type JobPeriodDirectCostMode = "follow_revenue" | "auto_even" | "locked_amount" | "paused" | "closed_pin";

export interface JobRecognitionScheduleRow {
  id?: string | null;
  periodYm: string;
  revenueMode?: JobPeriodRevenueMode;
  revenueAmount?: number;
  milestonePct?: number;
  milestoneLabel?: string;
  directCostMode?: JobPeriodDirectCostMode;
  directCostAmount?: number;
  lockedAt?: string | null;
  lockedBy?: string;
  notes?: string;
}

export interface CompiledJobRecognitionMonth {
  periodYm: string;
  mmmYyLabel: string;
  mmmYyKey: string;
  daysInMonth: number;
  overlapDays: number;
  revenueMode: JobPeriodRevenueMode;
  revenueAmount: number;
  milestonePct: number;
  milestoneLabel: string;
  directCostMode: JobPeriodDirectCostMode;
  directCostAmount: number;
  isClosedMonth: boolean;
  lockedAt: string | null;
  lockedBy: string;
  notes: string;
}

export interface CompiledJobRecognitionSchedule {
  months: CompiledJobRecognitionMonth[];
  revenueByMmmYyMap: Map<string, number>;
  directCostByMmmYyMap: Map<string, number>;
  revenueByYmObj: Record<string, number>;
  directCostByYmObj: Record<string, number>;
  hasCustomRevenueSplit: boolean;
  hasCustomDirectCostSplit: boolean;
  hasClosedPins: boolean;
  closedPinnedRevenueSum: number;
  closedPinnedDirectCostSum: number;
  openRemainingRevenue: number;
  openRemainingDirectCosts: number;
  totalAllocatedRevenue: number;
  totalAllocatedDirectCosts: number;
  isValid: boolean;
  validationError: string;
  compiledSplitTagString: string;
}

export type RetainerBillingTiming = "upfront" | "in_month" | "arrears";
export type RetainerPeriodStatus = "active" | "paused" | "closed_pin";
export type RetainerTierStatus = "active" | "paused";

export interface RetainerRateTierRow {
  id?: string | null;
  clientId?: string;
  retainerSeriesId?: string;
  effectiveFromYm: string;
  effectiveToYm?: string | null;
  monthlyRevenue: number;
  monthlyDirectCosts: number;
  monthlyContractorCosts?: number;
  monthlyPassthroughCosts?: number;
  billingIntervalMonths: number;
  billingTiming: RetainerBillingTiming;
  invoiceSendDay: number;
  tierStatus: RetainerTierStatus;
  productLine?: string;
  changeReason?: string;
  createdBy?: string;
}

export interface CompiledRetainerPeriodPlan {
  periodIndex: number;
  periodYm: string;
  startDate: string;
  endDate: string;
  startYmd: string;
  endYmd: string;
  rateTierId: string | null;
  periodStatus: RetainerPeriodStatus;
  isManualOverride: boolean;
  revenueOverridden?: boolean;
  directCostOverridden?: boolean;
  externalLinks?: Record<string, any> | null;
  monthlyRevenue: number;
  monthlyDirectCosts: number;
  monthlyContractorCosts?: number;
  monthlyPassthroughCosts?: number;
  tierMonthlyRevenue: number;
  tierMonthlyDirectCosts: number;
  productLine: string;
  billingIntervalMonths: number;
  billingTiming: RetainerBillingTiming;
  billingGroupKey: string;
  isBillingAnchorMonth: boolean;
  expectsInvoice: boolean;
  expectedGroupInvoiceNet: number;
  expectedGroupDirectCosts: number;
  expectedGroupSendDate: string;
  expectedGroupSendYmd: string;
  isClosedMonth: boolean;
  hasRealInvoice: boolean;
  actualInvoicedNet?: number;
  hasRealDirectCosts?: boolean;
  actualDirectCosts?: number;
  invoiceRefs: string[];
  realInvoiceRefs?: string[];
  invoiceStatuses: string[];
  existingPeriodId: string | null;
  notes: string;
}

export interface CompiledRetainerTimeline {
  tiers: RetainerRateTierRow[];
  periods: CompiledRetainerPeriodPlan[];
  startYm: string;
  effectiveEndYm: string;
  noEndDate: boolean;
  shouldUseUnifiedPeriodAnchor: boolean;
  hasPausedPeriods: boolean;
  hasDecoupledBilling: boolean;
  hasOverrides: boolean;
  hasClosedPins: boolean;
  totalScheduledRevenue: number;
  totalScheduledDirectCosts: number;
}

export type EmployeeNiCalculationMethod = "standard" | "director_annual" | "director_alternative" | "ni_exempt";
export type EmployeeTermChangeType =
  | "initial"
  | "pay_review"
  | "promotion"
  | "fte_change"
  | "role_transfer"
  | "pension_or_tax_change";

export interface PulseEmployeeTerm {
  id?: string;
  client_id?: string;
  client_name?: string;
  employee_id?: string;
  effective_from_date: string;
  effective_to_date?: string;
  role_title?: string;
  fte_salary: number | string;
  fte: number | string;
  delivery_pct: number | string;
  pension_pct?: string;
  student_loan_plan?: string;
  ni_calculation_method?: EmployeeNiCalculationMethod | string;
  director_appointed_date?: string;
  change_type?: EmployeeTermChangeType | string;
  note?: string;
  created_by?: string;
  created_at?: string;
  updated_at?: string;
}

export type DirectorDividendFrequency = "monthly" | "quarterly" | "annual" | "custom";
export type DirectorDividendStatus = "planned" | "declared" | "paid";

export interface PulseDirectorDividendSchedule {
  id?: string;
  client_id?: string;
  client_name?: string;
  director_name: string;
  employee_id?: string | null;
  delivery_pct: number | string;
  frequency?: DirectorDividendFrequency | string;
  default_amount?: number | string;
  start_ym?: string;
  end_ym?: string;
  is_active?: boolean;
  sort_order?: number;
  notes?: string;
  metadata?: Record<string, any>;
  created_by?: string;
  created_at?: string;
  updated_at?: string;
}

export interface PulseDirectorDividendItem {
  id?: string;
  client_id?: string;
  client_name?: string;
  schedule_id: string;
  period_ym: string;
  amount: number | string;
  delivery_pct?: number | string;
  status?: DirectorDividendStatus | string;
  notes?: string;
  created_at?: string;
  updated_at?: string;
}

export type BankReconRuleDirection = "any" | "outflow" | "inflow";
export type BankReconPayeeMatchMode = "any" | "exact" | "contains" | "prefix";
export type BankReconRefMatchMode =
  | "any"
  | "exact"
  | "contains"
  | "prefix"
  | "hmrc_vat"
  | "hmrc_paye"
  | "hmrc_corp_tax";
export type BankReconRuleActionMode = "single" | "split";

export interface PulseBankReconSplitTemplateLeg {
  allocationMode: "fixed" | "percent" | "remainder";
  value?: number | string;
  direction?: "outflow" | "inflow" | "";
  cashCategory: string;
  plCategory?: string;
  vatApplies?: "Yes" | "No" | string;
  label?: string;
  note?: string;
}

export interface PulseBankReconRule {
  id?: string;
  client_id?: string;
  client_name?: string;
  rule_name: string;
  priority?: number;
  is_active?: boolean;
  direction?: BankReconRuleDirection | string;
  account_name_match?: string;
  payee_match_mode?: BankReconPayeeMatchMode | string;
  payee_pattern?: string;
  reference_match_mode?: BankReconRefMatchMode | string;
  reference_pattern?: string;
  particulars_pattern?: string;
  amount_min?: number | string | null;
  amount_max?: number | string | null;
  day_of_month_min?: number | string | null;
  day_of_month_max?: number | string | null;
  action_mode?: BankReconRuleActionMode | string;
  target_cash_category?: string;
  target_pl_category?: string;
  target_vat_applies?: string;
  split_template?: PulseBankReconSplitTemplateLeg[];
  times_matched?: number;
  last_matched_at?: string | null;
  created_by?: string;
  created_at?: string;
  updated_at?: string;
}

export interface PulseBankReconItemSplit {
  id?: string;
  client_id?: string;
  client_name?: string;
  bank_recon_item_id?: string;
  month_key?: string;
  split_index: number;
  cash_category: string;
  pl_category?: string;
  vat_applies?: "Yes" | "No" | string;
  net_amount: number | string;
  vat_amount?: number | string;
  gross_amount: number | string;
  matched_entity_type?: string | null;
  matched_entity_id?: string | null;
  note?: string;
  created_at?: string;
  updated_at?: string;
}
