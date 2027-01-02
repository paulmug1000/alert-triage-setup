/**
 * Complete, unified catalog of all active alert types displayed in PMA Settings.
 * Covers all 7 active actionable discrepancy types, 6 active informational types,
 * and 40 proactive checks (53 total), organised into 6 user-friendly groups.
 *
 * Legacy alias `expenseDashboardDiscr` and retired types
 * (`retainerInvoicesCreated`, `retainerInvoicesDeleted`) are tracked explicitly
 * in `ALIAS_OR_RETIRED_MANIFEST_KEYS` so coverage stays 100% auditable against
 * `ACTIONABLE_ALERT_TYPE_ORDER`, `INFO_ALERT_TYPE_ORDER`, and `PROACTIVE_TYPE_LABELS`.
 */

import {
  ACTIONABLE_ALERT_TYPE_ORDER,
  ADMIN_ONLY_ALERT_TYPES,
  INFO_ALERT_TYPE_ORDER,
  PROACTIVE_TYPE_LABELS,
} from "../utils/helpers.js";

export const ALIAS_OR_RETIRED_MANIFEST_KEYS = new Set([
  "expenseDashboardDiscr",
  "retainerInvoicesCreated",
  "retainerInvoicesDeleted",
]);

function def(key, name, kind, detail) {
  return {
    key,
    name,
    kind,
    detail,
    adminOnly: ADMIN_ONLY_ALERT_TYPES.has(key),
  };
}

export const PMA_ALERT_DEFINITION_GROUPS = [
  {
    id: "invoices_retainers",
    label: "Invoices & retainers",
    items: [
      def(
        "invoiceDashboardDiscr",
        "Invoice discrepancy",
        "actionable",
        "Flags sales invoices or credit notes where accounting and Pulse differ, or an item has not yet been assigned to a job."
      ),
      def(
        "invoiceStaleUnsentChanges",
        "Stale unsent invoice send date changed",
        "info",
        "Records when an overdue unsent invoice placeholder date was automatically rolled forward."
      ),
      def(
        "retainer_invoice",
        "Retainer invoice",
        "proactive",
        "Flags scheduled retainer billing periods where the expected invoice has not been sent, is still draft, or matches a different amount or combined invoice."
      ),
      def(
        "retainer_credit_adjusted_invoice",
        "Retainer invoice matched with credit adjustment",
        "proactive",
        "Confirms when a retainer billing period was matched against an invoice carrying a credit or discount for that single period."
      ),
      def(
        "retainer_schedule_anomaly",
        "Retainer billing schedule anomaly",
        "proactive",
        "Flags multi-month schedule overflows, duplicate separate invoices in the same month, or full-month send date shifts on retainers."
      ),
      def(
        "retainer_shrink_blocked",
        "Retainer row blocked from trimming",
        "proactive",
        "Flags retainer billing periods outside a shortened contract end date that could not be removed automatically because real invoices or expenses exist."
      ),
      def(
        "sheet_bridge_retainer_edit",
        "Direct sheet edit on retainer invoice",
        "proactive",
        "Flags direct Google Sheet edits on fixed retainer billing rows that could distort the schedule or overwrite a matched invoice."
      ),
      def(
        "uninvoiced_new_job",
        "Uninvoiced new job",
        "proactive",
        "Flags ongoing jobs that started over a month ago with zero real invoices sent (only placeholders or empty slots). Suppressed once a job has finished, as completed jobs are handled by uninvoiced revenue alerts after the configured grace period."
      ),
      def(
        "uninvoiced_revenue",
        "Uninvoiced revenue",
        "proactive",
        "Flags completed projects, overdue milestones, and past retainer billing periods where real sent or paid invoices are below expected revenue."
      ),
      def(
        "revenue_mismatch",
        "Revenue / invoiced mismatch",
        "proactive",
        "Compares each job's revenue budget against total invoiced amounts, flagging zero-revenue jobs with invoices and material mismatches."
      ),
      def(
        "deleted_invoice",
        "Deleted invoice",
        "proactive",
        "Flags invoices or credit notes recorded on a job that no longer appear in the accounting system."
      ),
      def(
        "unallocated_credit_note",
        "Unallocated credit note",
        "proactive",
        "Flags customer credit notes from accounting that have not yet been allocated to a job or invoice."
      ),
      def(
        "part_paid_balance",
        "Part-paid balance",
        "proactive",
        "Flags partially paid invoices or expenses and lets you adjust the assumed payment date for the remaining balance."
      ),
    ],
  },
  {
    id: "crm_jobs",
    label: "CRM & jobs",
    items: [
      def(
        "crmPipeDashDiscr",
        "Job discrepancy - Pulse-CRM (Pipeline)",
        "actionable",
        "Flags new or changed pipeline deals coming from CRM that need review before updating Pulse."
      ),
      def(
        "crmPipeAppDiscr",
        "Job discrepancy - in Pulse but not in CRM (Pipeline)",
        "actionable",
        "Flags pipeline jobs in Pulse that are missing from CRM or differ from the linked CRM deal."
      ),
      def(
        "crmConfDashDiscr",
        "Job discrepancy - Pulse-CRM (Confirmed)",
        "actionable",
        "Flags new or changed confirmed deals coming from CRM that need review before updating Pulse."
      ),
      def(
        "crmConfAppDiscr",
        "Job discrepancy - in Pulse but not in CRM (Confirmed)",
        "actionable",
        "Flags confirmed jobs in Pulse that are missing from CRM or differ from the linked CRM deal."
      ),
      def(
        "crmCopiedConfChecked",
        "Pipeline job promoted to confirmed",
        "info",
        "Records when a pipeline deal moved into confirmed jobs. Shows diagnostics only if a verification issue is detected."
      ),
      def(
        "crmCopiedConfUnchecked",
        "Confirmed job demoted back to pipeline",
        "info",
        "Records when CRM sync reverted a previously promoted deal back to pipeline forecasting."
      ),
      def(
        "crmCopiedConfDelete",
        "Confirmed / pipeline job automatically removed via CRM sync",
        "info",
        "Records when CRM sync removed an unlinked job that was demoted or disappeared from CRM."
      ),
      def(
        "pipeline_confirmed_overlap",
        "Pipeline / confirmed overlap",
        "proactive",
        "Flags jobs present in both pipeline and confirmed where the pipeline entry has not been closed out."
      ),
      def(
        "duplicate_confirmed_job",
        "Duplicate confirmed job",
        "proactive",
        "Flags confirmed job entries sharing identical client, dates, and fee that may be double-counting revenue."
      ),
      def(
        "closed_month_date_change",
        "Closed-month project date change",
        "proactive",
        "Flags project date edits that alter already-closed months so you can choose whether to re-spread evenly or keep closed months locked."
      ),
      def(
        "job_structure_error",
        "Job structure error",
        "proactive",
        "Flags jobs with invalid dates, missing retainer periods, or layout inconsistencies on paired sheets."
      ),
      def(
        "crm_wipe",
        "CRM data wipe",
        "proactive",
        "Watches for sharp drops in CRM deal counts or AutoLog warnings indicating CRM wiped job data blank."
      ),
      def(
        "crm_sync_blocked",
        "CRM sync paused",
        "proactive",
        "Pauses CRM sync when the incoming job count shifts beyond the safety threshold (default ±25%) until reviewed."
      ),
      def(
        "crm_data_auto_corrected",
        "CRM data auto-corrected",
        "proactive",
        "Flags invalid CRM fields that were automatically normalised or paused because they affected a closed month."
      ),
      def(
        "crm_override_conflict",
        "CRM override conflict",
        "proactive",
        "Flags deals forced to confirmed in Pulse that were later marked lost, removed from CRM, or protected because actuals exist."
      ),
      def(
        "crm_override_superseded",
        "CRM updated overridden field",
        "proactive",
        "Flags when CRM updated a field to a new value after a manual override was set in Pulse."
      ),
      def(
        "crm_override_stale",
        "Manual CRM override overdue",
        "proactive",
        "Flags manual CRM overrides where CRM has not caught up after the 14-day grace period, allowing you to extend or revert."
      ),
    ],
  },
  {
    id: "expenses_pl",
    label: "Direct costs, expenses & P&L",
    items: [
      def(
        "contractorsDashboardDiscr",
        "Contractors discrepancy",
        "actionable",
        "Flags contractor bills or costs where accounting and Pulse differ or still need assigning to a job or month."
      ),
      def(
        "passThroughDashboardDiscr",
        "Pass-through discrepancy",
        "actionable",
        "Flags pass-through direct cost bills where accounting and Pulse differ or still need assigning."
      ),
      def(
        "expenseAdded",
        "Expense added",
        "info",
        "Records when a new vendor or expense entry was automatically added to Outgoings."
      ),
      def(
        "expenseUnreconGaps",
        "Stale unreceived expense date changed",
        "info",
        "Records when an overdue unreceived expense placeholder date was automatically rolled forward."
      ),
      def(
        "direct_costs_mismatch",
        "Direct costs / expenses mismatch",
        "proactive",
        "Compares each job's direct cost budget against total recorded expenses and flags material differences."
      ),
      def(
        "unreceived_expenses",
        "Unreceived expenses",
        "proactive",
        "Flags completed projects, overdue cost milestones, and past retainer billing periods where real received bills are below budget."
      ),
      def(
        "stale_unrecon_gap",
        "Stale placeholder expenses",
        "proactive",
        "Flags overdue placeholder and gap entries in Outgoings after the client's post-month-end alert delay."
      ),
      def(
        "deleted_expense",
        "Deleted expense",
        "proactive",
        "Flags recorded expenses that no longer appear in the accounting system."
      ),
      def(
        "retroactive_outgoings_update",
        "Retroactive P&L outgoings update",
        "proactive",
        "Flags when automated P&L expenses sync updates actual amounts in an already-finalised month."
      ),
      def(
        "unmapped_pl_category",
        "Unmapped P&L category",
        "proactive",
        "Flags newly detected P&L nominal accounts that are quarantined until mapped in Outgoings."
      ),
      def(
        "ye_journal_review",
        "Year-end journal review",
        "proactive",
        "Holds manual year-end accounting journals for review so you can confirm how they should be treated."
      ),
      def(
        "fixed_depreciation_actuals_detected",
        "Actual depreciation vs fixed monthly setting",
        "proactive",
        "Flags when actual monthly depreciation appears in accounting for consecutive months while a fixed monthly figure is configured."
      ),
      def(
        "accounting_cross_check_drift",
        "Accounting cross-check discrepancy",
        "proactive",
        "Flags closed months where Pulse totals diverge from the connected accounting reports or drifted after sign-off."
      ),
    ],
  },
  {
    id: "payroll_commissions",
    label: "Payroll & commissions",
    items: [
      def(
        "salary_forecast_in_actual_month",
        "Payroll forecast in actual month",
        "proactive",
        "Flags employees still carrying forecast salary costs in a month that already has actual payroll recorded."
      ),
      def(
        "unlinked_commission_payee",
        "Unlinked commission payee",
        "proactive",
        "Flags commission entries whose payee is not linked to an employee or contractor record."
      ),
      def(
        "commission_payable_on_payment",
        "Commission now payable",
        "proactive",
        "Flags commissions triggered as payable once the underlying client invoice has been paid."
      ),
    ],
  },
  {
    id: "cash_tax",
    label: "Cashflow, bank reconciliation & tax",
    items: [
      def(
        "stale_cash_recon_carryover",
        "Cleared cash recon carry-over",
        "proactive",
        "Flags cash reconciliation carry-over adjustments that have cleared and need reviewing or removing."
      ),
      def(
        "unconfigured_initial_tax_placeholder",
        "Initial tax estimate unconfirmed",
        "proactive",
        "Flags initial tax bill placeholders that still need confirming with an actual bill or best estimate."
      ),
      def(
        "sub_zero_cash_dip",
        "Projected sub-zero cash balance",
        "proactive",
        "Flags upcoming dates where the projected operating cash balance dips below zero."
      ),
      def(
        "tax_pot_shortfall",
        "Tax savings pot shortfall",
        "proactive",
        "Flags when the saved tax savings pot balance falls below accrued unpaid tax liabilities."
      ),
    ],
  },
  {
    id: "automation_health",
    label: "Automation & sync health",
    items: [
      def(
        "autolog_error",
        "Automation error",
        "proactive",
        "Watches recent automation logs for errors, token failures, or HTTP failures during background syncs."
      ),
      def(
        "infinite_loop",
        "Infinite loop / automation conflict",
        "proactive",
        "Detects conflicting automation rules that repeatedly flip-flop values within or across runs."
      ),
      def(
        "external_sheet_sync_error",
        "External Google Sheet sync error",
        "proactive",
        "Flags failures when reading a client's linked external Google Sheet source."
      ),
    ],
  },
];

export const ALL_PMA_ALERT_DEFINITIONS = PMA_ALERT_DEFINITION_GROUPS.flatMap((g) =>
  g.items.map((item) => ({ ...item, groupId: g.id, groupLabel: g.label }))
);

export const PMA_ALERT_CATALOG_COUNTS = {
  all: ALL_PMA_ALERT_DEFINITIONS.length,
  actionable: ALL_PMA_ALERT_DEFINITIONS.filter((i) => i.kind === "actionable").length,
  proactive: ALL_PMA_ALERT_DEFINITIONS.filter((i) => i.kind === "proactive").length,
  info: ALL_PMA_ALERT_DEFINITIONS.filter((i) => i.kind === "info").length,
};

/**
 * Verifies 100% 1-to-1 coverage of all active non-alias, non-retired alert types
 * against `ACTIONABLE_ALERT_TYPE_ORDER`, `INFO_ALERT_TYPE_ORDER`, and `PROACTIVE_TYPE_LABELS`.
 */
export function validatePmaAlertCatalogCoverage() {
  const expected = new Set([
    ...ACTIONABLE_ALERT_TYPE_ORDER,
    ...INFO_ALERT_TYPE_ORDER,
    ...Object.keys(PROACTIVE_TYPE_LABELS),
  ]);
  for (const skip of ALIAS_OR_RETIRED_MANIFEST_KEYS) expected.delete(skip);

  const actualKeys = ALL_PMA_ALERT_DEFINITIONS.map((i) => i.key);
  const actual = new Set(actualKeys);
  const duplicates = actualKeys.filter((k, idx) => actualKeys.indexOf(k) !== idx);
  const missing = [...expected].filter((k) => !actual.has(k));
  const extra = [...actual].filter((k) => !expected.has(k));

  return {
    ok: missing.length === 0 && extra.length === 0 && duplicates.length === 0,
    totalCount: actual.size,
    expectedCount: expected.size,
    missing,
    extra,
    duplicates,
  };
}
