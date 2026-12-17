/**
 * Client-safe PMA Help Content Registry (Guides, Setting Explanations, and Context Mapping).
 *
 * Security & Rule 13:
 * - Zero imports of server-only services or admin technical note modules.
 * - Every `adminOnly: false` entry uses plain-English Pulse/PMA terminology with
 *   zero internal spreadsheet, tab, or cell coordinate references.
 * - Admin technical notes are fetched strictly at runtime by PmaHelpContext
 *   when `isAdmin === true` and matched via `legacyNoteKey`.
 */

export const PMA_HELP_CATEGORIES = [
  {
    id: "getting-started",
    label: "Getting started",
    description: "Core PMA navigation, Manage client mode, roles, and shortcuts.",
    adminOnly: false,
  },
  {
    id: "alerts-triage",
    label: "Alerts & triage",
    description: "Reviewing discrepancies, overdue invoices, stale pipeline, snoozing, and action logs.",
    adminOnly: false,
  },
  {
    id: "data-views",
    label: "Data & client views",
    description: "Editing client jobs, invoices, outgoings, salaries, budgets, and previewing Pulse views.",
    adminOnly: false,
  },
  {
    id: "eom",
    label: "End of month (EoM)",
    description: "Running monthly checklists, payroll imports, cash balances, reconciliation, and revenue checks.",
    adminOnly: false,
  },
  {
    id: "integrations-setup",
    label: "Integrations & setup",
    description: "Connecting accounting and CRM platforms, onboarding new clients, and activity logs.",
    adminOnly: false,
  },
  {
    id: "settings-reference",
    label: "Settings guides",
    description: "How client, global, and system settings configure calculations and automations.",
    adminOnly: false,
  },
  {
    id: "concepts",
    label: "Calculations & concepts",
    description: "Plain-English explanations of Revenue vs. Income, Gross Profit, Making up CoS, VAT, and profit share.",
    adminOnly: false,
  },
  {
    id: "admin-tools",
    label: "Admin tools & diagnostics",
    description: "Accounting cross-checks, relational DB inspection, alert pipeline limits, and security logs.",
    adminOnly: true,
  },
];

export const PMA_SETTING_HELP = {
  // ── 1. MAIN SETTINGS (ADMIN ONLY) ───────────────────────────────────────────
  "main.pulseStartDate": {
    title: "Pulse start date",
    summary: "Shows the opening anchor date for the client's first financial year in Pulse (read-only here).",
    details: "All 12-month financial year periods, historical Year 0 boundaries, and forecast horizons calculate forward from this start date. To change it safely without misaligning formulas, cell notes, or cash carryovers, use Change financial year in Horizon and Google Sheet 3-year window below.",
    settingId: "setting-main-pulseStartDate",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-settings-financial",
    adminOnly: true,
  },
  "main.primaryCurrency": {
    title: "Primary currency",
    summary: "Defines the reporting base currency (GBP, EUR, or USD) for the client workspace.",
    details: "Used as the default currency code across accounting imports, financial tables, and valuation summaries.",
    settingId: "setting-main-primaryCurrency",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-settings-financial",
    adminOnly: true,
  },
  "main.vatQuarters": {
    title: "VAT quarters",
    summary: "Specifies the client's quarterly VAT stagger group so VAT payment dates land in the right cashflow months.",
    details: "Matches the standard UK VAT quarter cycles (e.g. Mar/Jun/Sep/Dec, Jan/Apr/Jul/Oct, or Feb/May/Aug/Nov) or monthly VAT.",
    settingId: "setting-main-vatQuarters",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-concepts-vat-tax-profitshare",
    adminOnly: true,
  },
  "main.vatPaymentScheme": {
    title: "VAT payment scheme",
    summary: "Controls whether VAT liabilities are calculated on an Accrual (invoice issue date) or Cash (payment date) basis.",
    options: [
      { label: "Accrual", description: "Output VAT is recognised in the month an invoice is raised and input VAT when a bill is dated." },
      { label: "Cash", description: "VAT is recognised when invoices and bills are actually paid or received." },
    ],
    settingId: "setting-main-vatPaymentScheme",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-concepts-vat-tax-profitshare",
    adminOnly: true,
    legacyNoteKey: "main.vatPaymentScheme",
  },
  "main.vatRate": {
    title: "VAT rate",
    summary: "Default standard VAT percentage applied when estimating VAT on forecast invoices and costs.",
    details: "Typically 20% for UK standard-rated agencies; individual zero-rated or exempt items can still be handled per transaction.",
    settingId: "setting-main-vatRate",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-concepts-vat-tax-profitshare",
    adminOnly: true,
    legacyNoteKey: "main.vatRate",
  },
  "main.payeCycle": {
    title: "PAYE cycle",
    summary: "Sets whether HMRC PAYE and National Insurance payments occur monthly or quarterly in Cashflow.",
    details: "Monthly schedules pay PAYE/NIC in the month following payroll; quarterly schedules accumulate and pay at each quarter end.",
    settingId: "setting-main-payeCycle",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-concepts-vat-tax-profitshare",
    adminOnly: true,
  },
  "main.employmentAllowanceEligible": {
    title: "Eligible for employment allowance?",
    summary: "Indicates whether the client qualifies for the UK Employer NIC Employment Allowance.",
    details: "When set to Yes, Employer NIC charges in forecast salaries are offset up to the configured annual allowance amount.",
    settingId: "setting-main-employmentAllowanceEligible",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-concepts-vat-tax-profitshare",
    adminOnly: true,
  },
  "main.employmentAllowanceAmount": {
    title: "Employment allowance amount",
    summary: "Annual Employer NIC relief cap applied across each tax year when Employment Allowance is enabled.",
    details: "Update when statutory UK Employment Allowance thresholds change (for example £10,500).",
    settingId: "setting-main-employmentAllowanceAmount",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-concepts-vat-tax-profitshare",
    adminOnly: true,
  },
  "main.employmentAllowanceOpeningBalance": {
    title: "Opening employment allowance balance (non-April FY1)",
    summary: "Remaining Employment Allowance brought forward into the first financial year if the client's FY does not start in April.",
    details: "Leave blank when the client's financial year begins in April, as the full annual allowance resets with the UK tax year.",
    settingId: "setting-main-employmentAllowanceOpeningBalance",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-concepts-vat-tax-profitshare",
    adminOnly: true,
  },
  "main.smallEmployersReliefEligible": {
    title: "Eligible for Small Employers' Relief?",
    summary: "Controls the HMRC statutory pay recovery rate applied to SMP, SAP, SPP, and ShPP across Salaries and Budget.",
    details: "Standard employers recover 92% of statutory family pay; qualifying small employers (prior-year Class 1 NICs £45,000 or less) recover 108.5% in 2025/26 and 109% from 6 April 2026.",
    options: [
      { label: "No", description: "Uses the standard 92% HMRC statutory pay recovery rate." },
      { label: "Yes", description: "Applies Small Employers' Relief (108.5% / 109%) to statutory family pay recovery." },
    ],
    settingId: "setting-main-smallEmployersReliefEligible",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-concepts-vat-tax-profitshare",
    adminOnly: true,
  },
  "main.defaultMaternityPolicy": {
    title: "Default enhanced maternity policy",
    summary: "Optional client-wide enhanced maternity pay structure pre-selected when creating maternity leave adjustments.",
    details: "Defines tiered weeks at enhanced salary percentages (inclusive of SMP or on top of SMP) plus employer pension continuation rules.",
    settingId: "setting-main-defaultMaternityPolicy",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-concepts-vat-tax-profitshare",
    adminOnly: true,
  },
  "main.contractorsHandling": {
    title: "Contractors handling",
    summary: "Selects whether contractor cashflow timing uses individual transaction pay-date metadata or monthly summary totals.",
    options: [
      { label: "Notes metadata (default)", description: "Uses itemised contractor bill dates and payment dates so multi-month or split payments land accurately." },
      { label: "Cell values", description: "Uses monthly summary figures directly without per-transaction date metadata." },
    ],
    settingId: "setting-main-contractorsHandling",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-settings-financial",
    adminOnly: true,
    legacyNoteKey: "main.contractorsHandling",
  },
  "main.useGrossProfitMethod": {
    title: "Use gross profit method?",
    summary: "Determines whether delivery salaries, direct costs, and delivery expenses are shown in Cost of Sales or rolled into Overheads.",
    options: [
      { label: "Yes", description: "Splits delivery costs into Cost of Sales so Gross Profit reflects true delivery margin." },
      { label: "No", description: "Rolls staff and delivery costs into Overheads below the top line." },
    ],
    settingId: "setting-main-useGrossProfitMethod",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-concepts-revenue-gp-cos",
    adminOnly: true,
    legacyNoteKey: "main.useGrossProfitMethod",
  },
  "main.revenueSpreadMethod": {
    title: "Revenue spread method",
    summary: "Controls how a project's total revenue is allocated across its active calendar months.",
    options: [
      { label: "EvenByMonth", description: "Divides job revenue equally across each active month from adjusted start to end." },
      { label: "EvenByDay", description: "Prorates revenue proportionally by the number of active days in each month." },
      { label: "EvenByDayFlatMonths", description: "Prorates partial edge months by days while keeping full middle months even." },
    ],
    settingId: "setting-main-revenueSpreadMethod",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-concepts-revenue-gp-cos",
    adminOnly: true,
    legacyNoteKey: "main.revenueSpreadMethod",
  },
  "main.unevenSplit": {
    title: "Uneven split?",
    summary: "Enables custom monthly revenue allocations on individual Confirmed and Pipeline jobs.",
    details: "When enabled, managers can override even monthly spreading with specific per-month amounts on any job.",
    settingId: "setting-main-unevenSplit",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-concepts-revenue-gp-cos",
    adminOnly: true,
    legacyNoteKey: "main.unevenSplit",
  },
  "main.qbTaxRegion": {
    title: "QuickBooks tax region",
    summary: "Selects the QuickBooks tax regime (UK or US) so tax codes map correctly during invoice and expense imports.",
    details: "For example, US QuickBooks accounts map TAX and NON codes rather than UK VAT rates.",
    settingId: "setting-main-qbTaxRegion",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-settings-financial",
    adminOnly: true,
    legacyNoteKey: "main.qbTaxRegion",
  },
  "main.hoursPerWorkday": {
    title: "Hours per workday",
    summary: "Standard working hours per day (7, 7.5, or 8) used for capacity and time-tracking calculations.",
    settingId: "setting-main-hoursPerWorkday",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-settings-financial",
    adminOnly: true,
    legacyNoteKey: "main.hoursPerWorkday",
  },
  "main.externalSheetLinking": {
    title: "Revenue / direct costs external sheet linking",
    summary: "Enables linking external spreadsheets to feed job revenue or direct cost values when required.",
    details: "Keep disabled (No) unless the client relies on an external linked sheet for revenue or direct cost figures.",
    settingId: "setting-main-externalSheetLinking",
    section: "main",
    sectionLabel: "Main",
    group: "Core financial settings",
    articleId: "pma-settings-financial",
    adminOnly: true,
  },
  "main.revenueFocus": {
    title: "Revenue or income focus",
    summary: "Switches Pulse between gross Revenue reporting (with separate pass-through/contractor costs) and net Income focus.",
    options: [
      { label: "Revenue", description: "Reports gross top-line revenue and tracks pass-through or contractor costs separately." },
      { label: "Income", description: "Reports net agency income directly; direct costs mode is locked to Pass-through." },
    ],
    settingId: "setting-main-revenueFocus",
    section: "main",
    sectionLabel: "Main",
    group: "Reporting & customisation",
    articleId: "pma-concepts-revenue-gp-cos",
    adminOnly: true,
    legacyNoteKey: "main.revenueFocus",
  },
  "main.directCostsMode": {
    title: "Direct costs considered as",
    summary: "Defines whether job-level direct costs represent external Contractors or client Pass-through expenses.",
    details: "Must be set to Pass-through when Revenue focus is set to Income.",
    settingId: "setting-main-directCostsMode",
    section: "main",
    sectionLabel: "Main",
    group: "Reporting & customisation",
    articleId: "pma-concepts-revenue-gp-cos",
    adminOnly: true,
    legacyNoteKey: "main.directCostsMode",
  },
  "main.taxPaymentMethod": {
    title: "Tax payment method",
    summary: "Determines how tax movements (Standard scheduled payments vs. Transfers) appear on the Cash screen.",
    settingId: "setting-main-taxPaymentMethod",
    section: "main",
    sectionLabel: "Main",
    group: "Reporting & customisation",
    articleId: "pma-concepts-vat-tax-profitshare",
    adminOnly: true,
    legacyNoteKey: "main.taxPaymentMethod",
  },
  "main.currencySymbol": {
    title: "Currency symbol",
    summary: "Sets the display currency symbol (£, $, €, etc.) formatted across Pulse Portal and PMA views.",
    settingId: "setting-main-currencySymbol",
    section: "main",
    sectionLabel: "Main",
    group: "Reporting & customisation",
    articleId: "pma-settings-financial",
    adminOnly: true,
    legacyNoteKey: "main.currencySymbol",
  },
  "main.thousandsSeparator": {
    title: "Thousands separator",
    summary: "Selects comma (,) or dot (.) thousands formatting across numeric displays in Pulse.",
    settingId: "setting-main-thousandsSeparator",
    section: "main",
    sectionLabel: "Main",
    group: "Reporting & customisation",
    articleId: "pma-settings-financial",
    adminOnly: true,
    legacyNoteKey: "main.thousandsSeparator",
  },
  "main.invoiceMethod": {
    title: "Invoice method",
    summary: "Controls whether accounting invoices are imported as whole invoice totals or split by individual invoice line items.",
    options: [
      { label: "Lines", description: "Pulls individual invoice line items (useful when one invoice covers multiple jobs or cost centres)." },
      { label: "Whole", description: "Treats each invoice as a single whole amount." },
    ],
    settingId: "setting-main-invoiceMethod",
    section: "main",
    sectionLabel: "Main",
    group: "Reporting & customisation",
    articleId: "pma-settings-financial",
    adminOnly: true,
    legacyNoteKey: "main.invoiceMethod",
  },
  "main.profitSharePercent": {
    title: "Profit share %",
    summary: "Percentage of eligible operating profit accrued into the staff/management profit share pool.",
    settingId: "setting-main-profitSharePercent",
    section: "main",
    sectionLabel: "Main",
    group: "Reporting & customisation",
    articleId: "pma-concepts-vat-tax-profitshare",
    adminOnly: true,
    legacyNoteKey: "main.profitSharePercent",
  },
  "main.profitShareAccrual": {
    title: "Profit share accrual method",
    summary: "Controls whether profit share is accrued monthly in the P&L without hitting monthly cashflow until payout.",
    settingId: "setting-main-profitShareAccrual",
    section: "main",
    sectionLabel: "Main",
    group: "Reporting & customisation",
    articleId: "pma-concepts-vat-tax-profitshare",
    adminOnly: true,
    legacyNoteKey: "main.profitShareAccrual",
  },
  "main.profitSharePayment": {
    title: "Profit share payment",
    summary: "Specifies the annual timing (such as Month 13, 14, 15, or 16 after year-end) when accrued profit share is paid in Cashflow.",
    settingId: "setting-main-profitSharePayment",
    section: "main",
    sectionLabel: "Main",
    group: "Reporting & customisation",
    articleId: "pma-concepts-vat-tax-profitshare",
    adminOnly: true,
    legacyNoteKey: "main.profitSharePayment",
  },
  "main.jobTableStyle": {
    title: "Job table style",
    summary: "Selects Standard job entry or Job costing mode (which derives contractor costs from standard charge-out and day rates).",
    settingId: "setting-main-jobCostingStyle",
    section: "main",
    sectionLabel: "Main",
    group: "Reporting & customisation",
    articleId: "pma-settings-financial",
    adminOnly: true,
    legacyNoteKey: "main.jobTableStyle",
  },
  "main.standardChargeOutRate": {
    title: "Standard charge-out day rate",
    summary: "Default daily charge-out rate used to estimate billable days when Job table style is set to Job costing.",
    settingId: "setting-main-standardChargeOutRate",
    section: "main",
    sectionLabel: "Main",
    group: "Reporting & customisation",
    articleId: "pma-settings-financial",
    adminOnly: true,
  },
  "main.contractorDayRate": {
    title: "Contractor day rate",
    summary: "Default daily contractor cost rate used when estimating direct costs in Job costing mode.",
    settingId: "setting-main-contractorDayRate",
    section: "main",
    sectionLabel: "Main",
    group: "Reporting & customisation",
    articleId: "pma-settings-financial",
    adminOnly: true,
  },
  "main.accountingTool": {
    title: "Accounting tool in use",
    summary: "Selects the client's connected accounting platform (Xero, QuickBooks, or None).",
    settingId: "setting-main-accountingTool",
    section: "main",
    sectionLabel: "Main",
    group: "Integration tools",
    articleId: "pma-integrations",
    adminOnly: true,
  },
  "main.crmInUse": {
    title: "CRM in use",
    summary: "Selects the client's CRM source (HubSpot, Pipedrive, ClickUp, Monday, Close, Capsule, Excel, Google Sheet, or None).",
    details: "Even when set to None, scheduled CRM hygiene checks can still run based on the configured frequency.",
    settingId: "setting-main-crmTool",
    section: "main",
    sectionLabel: "Main",
    group: "Integration tools",
    articleId: "pma-integrations",
    adminOnly: true,
    legacyNoteKey: "main.crmInUse",
  },
  "main.crmDrives": {
    title: "CRM drives",
    summary: "Controls whether the CRM syncs Pipeline jobs only, Confirmed jobs only, or both Pipeline and Confirmed jobs.",
    options: [
      { label: "Pipeline", description: "CRM syncs prospective pipeline deals; confirmed jobs are managed directly in Pulse." },
      { label: "PipeAndConf", description: "CRM drives both pipeline and confirmed jobs." },
      { label: "Confirmed", description: "CRM drives confirmed jobs only." },
    ],
    settingId: "setting-main-crmDrives",
    section: "main",
    sectionLabel: "Main",
    group: "Integration tools",
    articleId: "pma-settings-crm-jobs",
    adminOnly: true,
    legacyNoteKey: "main.crmDrives",
  },
  "main.keyHeaders": {
    title: "Excel key headers",
    summary: "Comma-separated column headers (Client, Job, Revenue, Start date, End date, Likelihood) used to match rows in an Excel CRM.",
    details: "Requires an exact Client and Job match plus at least two of the remaining four fields to match an existing job.",
    settingId: "setting-main-crmTool",
    section: "main",
    sectionLabel: "Main",
    group: "Integration tools",
    articleId: "pma-integrations",
    adminOnly: true,
    legacyNoteKey: "main.keyHeaders",
  },
  "main.excelAzureAuth": {
    title: "Excel Azure authentication",
    summary: "Microsoft Entra (Azure) app credentials used when connecting to an Excel workbook stored in SharePoint or OneDrive.",
    settingId: "setting-main-crmTool",
    section: "main",
    sectionLabel: "Main",
    group: "Integration tools",
    articleId: "pma-integrations",
    adminOnly: true,
    legacyNoteKey: "main.excelAzureAuth",
  },
  "main.excelDriveAndFileId": {
    title: "Excel Drive ID & File ID",
    summary: "Microsoft Graph identifiers pointing to the target Excel workbook in SharePoint or OneDrive.",
    details: "Populated automatically when linking via Microsoft OAuth in Integrations.",
    settingId: "setting-main-crmTool",
    section: "main",
    sectionLabel: "Main",
    group: "Integration tools",
    articleId: "pma-integrations",
    adminOnly: true,
    legacyNoteKey: "main.excelDriveAndFileId",
  },
  "main.invFrequency": {
    title: "Invoices automation frequency",
    summary: "How often automated invoice pulls and matching run for this client (e.g. Hourly, Daily, Weekly, or Disabled).",
    settingId: "setting-main-frequencies",
    section: "main",
    sectionLabel: "Main",
    group: "Automation frequencies",
    articleId: "pma-settings-automations",
    adminOnly: true,
  },
  "main.crmFrequency": {
    title: "CRM automation frequency",
    summary: "How often automated CRM pulls and job comparison checks run for this client.",
    settingId: "setting-main-frequencies",
    section: "main",
    sectionLabel: "Main",
    group: "Automation frequencies",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "main.crmFrequency",
  },
  "main.expensesFrequency": {
    title: "Expenses automation frequency",
    summary: "How often automated direct-cost and expense pulls run for this client.",
    settingId: "setting-main-frequencies",
    section: "main",
    sectionLabel: "Main",
    group: "Automation frequencies",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "main.expensesFrequency",
  },

  // ── 2. CUSTOMISATION (CLIENT MANAGER & ADMIN) ───────────────────────────────
  "customisation.makingUpCos": {
    title: "Making up Cost of Sale %",
    summary: "Sets a minimum target Cost of Sale percentage so forecast months automatically top up contractor/delivery cost assumptions when confirmed work is below target.",
    details: "Leave at 0% if no automatic Cost of Sale top-up is needed. Individual months can also be overridden to zero on the Outgoings screen when required.",
    settingId: "setting-customisation-makingUpCos",
    section: "customisation",
    sectionLabel: "Customisation",
    group: "Cost of sale",
    articleId: "pma-concepts-revenue-gp-cos",
    adminOnly: false,
    legacyNoteKey: "customisation.makingUpCos",
  },
  "customisation.kpiColouring": {
    title: "KPI colouring rules",
    summary: "Configures the green, amber, and red health thresholds for Gross profit, Overheads, Operating profit, and Staff costs ratio across Pulse.",
    details: "You can tailor thresholds for an individual client or reset back to the Pulse system defaults at any time.",
    settingId: "setting-customisation-kpiColouring",
    section: "customisation",
    sectionLabel: "Customisation",
    group: "KPI colouring rules",
    articleId: "pma-settings-customisation-accounting",
    adminOnly: false,
  },

  // ── 3. ACCOUNTING (MOSTLY CLIENT MANAGER & ADMIN) ───────────────────────────
  "accounting.cashBankAccounts": {
    title: "Cash bank accounts",
    summary: "Selects which bank accounts from the accounting platform make up the client's tracked cash balance.",
    details: "Used across the Cashflow forecast, End of Month Cash balances, and Cashflow reconciliation.",
    settingId: "setting-accounting-cashBankAccounts",
    section: "accounting",
    sectionLabel: "Accounting",
    group: "Bank accounts",
    articleId: "pma-settings-customisation-accounting",
    adminOnly: false,
    legacyNoteKey: "accounting.cashBankAccounts",
  },
  "accounting.nonCashBankAccounts": {
    title: "Non-cash bank accounts",
    summary: "Selects corporate credit cards or clearing accounts excluded from cash totals but checked during reconciliation.",
    details: "Helps prevent credit card movements or internal transfers from distorting true cash balances.",
    settingId: "setting-accounting-nonCashBankAccounts",
    section: "accounting",
    sectionLabel: "Accounting",
    group: "Bank accounts",
    articleId: "pma-settings-customisation-accounting",
    adminOnly: false,
  },
  "accounting.rechargedExpenses": {
    title: "Recharged expenses treatment",
    summary: "Specifies whether pass-through expenses recharged to clients sit inside Cost of Sales (100%) or Overheads (0%) in the accounting P&L.",
    options: [
      { label: "100% — Cost of sales", description: "Default when direct pass-through bills are coded to Cost of Sales." },
      { label: "0% — Overhead categories", description: "Use when pass-through bills sit inside Overhead categories so recovery offsets overheads." },
    ],
    settingId: "setting-accounting-rechargedExpenses",
    section: "accounting",
    sectionLabel: "Accounting",
    group: "Expense treatment",
    articleId: "pma-settings-customisation-accounting",
    adminOnly: false,
    legacyNoteKey: "accounting.rechargedExpenses",
  },
  "accounting.invoiceNumberFormatting": {
    title: "Invoice number formatting",
    summary: "Controls how accounting invoice prefixes (such as INV-) are formatted when matching and displaying invoice numbers.",
    details: "StripPre removes common prefixes to improve matching when teams reference numeric invoice IDs.",
    settingId: "setting-accounting-invoiceNumberFormatting",
    section: "accounting",
    sectionLabel: "Accounting",
    group: "Invoice & expense formatting",
    articleId: "pma-settings-customisation-accounting",
    adminOnly: false,
    legacyNoteKey: "accounting.invoiceNumberFormatting",
  },
  "accounting.expenseStatusMapping": {
    title: "Expense status mapping",
    summary: "Controls how bill and journal statuses from Xero or QuickBooks are translated into Pulse expense statuses.",
    settingId: "setting-accounting-expenseStatusMapping",
    section: "accounting",
    sectionLabel: "Accounting",
    group: "Invoice & expense formatting",
    articleId: "pma-settings-customisation-accounting",
    adminOnly: true,
  },
  "accounting.manualCategoryTracking": {
    title: "Manual category tracking",
    summary: "Selects Chart of Accounts categories representing contractor or pass-through spend that should be tracked and matched against jobs.",
    details: "Refresh the Chart of Accounts whenever new nominal codes are added in Xero or QuickBooks.",
    settingId: "setting-accounting-manualCategories",
    section: "accounting",
    sectionLabel: "Accounting",
    group: "Manual tracking categories",
    articleId: "pma-settings-customisation-accounting",
    adminOnly: false,
    legacyNoteKey: "accounting.manualCategoryTracking",
  },
  "accounting.categoryMappingRules": {
    title: "P&L category mapping rules",
    summary: "Maps each nominal account from the accounting P&L into Pulse financial groups (Revenue, Staff costs, Corporation tax, Depreciation, etc.).",
    details: "Any unmapped P&L categories remaining at the bottom are treated as non-delivery operating expenses.",
    settingId: "setting-accounting-plCategoryMapping",
    section: "accounting",
    sectionLabel: "Accounting",
    group: "P&L category mapping",
    articleId: "pma-settings-customisation-accounting",
    adminOnly: false,
    legacyNoteKey: "accounting.categoryMappingRules",
  },
  "accounting.cosStaffCosts": {
    title: "CoS staff costs",
    summary: "Accounting P&L categories representing delivery salaries and staff costs included in Cost of Sales.",
    settingId: "setting-accounting-plCategoryMapping",
    section: "accounting",
    sectionLabel: "Accounting",
    group: "P&L category mapping",
    articleId: "pma-settings-customisation-accounting",
    adminOnly: false,
    legacyNoteKey: "accounting.cosStaffCosts",
  },
  "accounting.depreciation": {
    title: "Depreciation",
    summary: "Accounting P&L categories for depreciation and amortisation, excluded from operating cash outgoings.",
    settingId: "setting-accounting-plCategoryMapping",
    section: "accounting",
    sectionLabel: "Accounting",
    group: "P&L category mapping",
    articleId: "pma-settings-customisation-accounting",
    adminOnly: false,
    legacyNoteKey: "accounting.depreciation",
  },

  // ── 4. CRM (CLIENT MANAGER & ADMIN) ─────────────────────────────────────────
  "crm.fieldMappings": {
    title: "CRM field mappings & format rules",
    summary: "Maps each CRM property (Client, Job name, Value, Start/End dates, Likelihood, Status, Product line, Lead source) to Pulse.",
    details: "Transformation rules normalize how raw CRM dates, percentages, and project/retainer labels are interpreted before previewing or syncing.",
    settingId: "setting-crm-fieldMappings",
    section: "crm",
    sectionLabel: "CRM",
    group: "Field mappings",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
  },
  "crm.field.startDate": {
    title: "Start date rule",
    summary: "Controls whether start dates come directly from the CRM field or fall back to an assumed future offset by pipeline status.",
    settingId: "setting-crm-fieldMappings",
    section: "crm",
    sectionLabel: "CRM",
    group: "Field mappings",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "crm.field.startDate",
  },
  "crm.field.endDate": {
    title: "End date rule",
    summary: "Determines whether the CRM end-date field holds a calendar date, a duration in months, or needs an open retainer end date.",
    options: [
      { label: "Actual", description: "Reads the CRM value directly as a calendar date." },
      { label: "Months", description: "Treats the CRM value as a project length in months from the start date." },
      { label: "AddRetEnd", description: "Supplies an open retainer end date when retainer end dates are left blank in the CRM." },
    ],
    settingId: "setting-crm-fieldMappings",
    section: "crm",
    sectionLabel: "CRM",
    group: "Field mappings",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "crm.field.endDate",
  },
  "crm.field.likelihood": {
    title: "Likelihood rule",
    summary: "Controls how CRM probability values are converted into a 0%–100% likelihood.",
    options: [
      { label: "Actual", description: "Uses the numeric percentage or decimal directly." },
      { label: "Divide by 100", description: "Converts whole numbers (e.g. 75) into decimals (0.75)." },
      { label: "Mapped", description: "Looks up likelihood from the CRM status mapping table." },
      { label: "ActualOrMappedByStatus", description: "Uses the explicit CRM likelihood if set, otherwise maps from the deal status." },
    ],
    settingId: "setting-crm-fieldMappings",
    section: "crm",
    sectionLabel: "CRM",
    group: "Field mappings",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "crm.field.likelihood",
  },
  "crm.field.projectRetainer": {
    title: "Project / retainer rule",
    summary: "Standardizes free-text or custom CRM deal types into Pulse's Project or Retainer categories.",
    settingId: "setting-crm-fieldMappings",
    section: "crm",
    sectionLabel: "CRM",
    group: "Field mappings",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "crm.field.projectRetainer",
  },
  "crm.jobDefinitions": {
    title: "Confirmed & pipeline job definitions",
    summary: "Rules determining which CRM deals qualify as Confirmed jobs versus Pipeline opportunities (and which statuses are excluded).",
    details: "Confirmed and Pipeline rules are kept mutually exclusive automatically so a deal is never double-counted.",
    settingId: "setting-crm-jobDefinitions",
    section: "crm",
    sectionLabel: "CRM",
    group: "Job definitions",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
  },
  "crm.def.confirmedOperator": {
    title: "Confirmed operator (And / Or)",
    summary: "Combines the Confirmed likelihood rule and Confirmed status list with AND or OR logic.",
    details: "Important: If the Confirmed status list is left blank, keep this set to \"And\" so non-matching deals are not treated as Confirmed.",
    settingId: "setting-crm-jobDefinitions",
    section: "crm",
    sectionLabel: "CRM",
    group: "Job definitions",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "crm.def.confirmedOperator",
  },
  "crm.def.confirmedStatus": {
    title: "Confirmed status inclusions",
    summary: "Comma-separated list of CRM deal stages/statuses that indicate a won or confirmed job.",
    settingId: "setting-crm-jobDefinitions",
    section: "crm",
    sectionLabel: "CRM",
    group: "Job definitions",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "crm.def.confirmedStatus",
  },
  "crm.def.pipelineCard": {
    title: "Pipeline job definition",
    summary: "Automatically mirrors the inverse of Confirmed rules so Confirmed and Pipeline stay mutually exclusive.",
    details: "You can add extra excluded statuses (such as Lost or Disqualified) below.",
    settingId: "setting-crm-jobDefinitions",
    section: "crm",
    sectionLabel: "CRM",
    group: "Job definitions",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "crm.def.pipelineCard",
  },
  "crm.def.pipelineExcludedStatuses": {
    title: "Pipeline excluded statuses",
    summary: "Optional list of CRM statuses (such as Closed Lost or Dormant) to exclude from Pulse Pipeline.",
    settingId: "setting-crm-jobDefinitions",
    section: "crm",
    sectionLabel: "CRM",
    group: "Job definitions",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "crm.def.pipelineExcludedStatuses",
  },
  "crm.statusMapping": {
    title: "CRM status mapping",
    summary: "Assigns default win likelihoods and assumed start-date offsets to each CRM pipeline stage.",
    settingId: "setting-crm-statusMapping",
    section: "crm",
    sectionLabel: "CRM",
    group: "Status mapping",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
  },
  "crm.statusTable.likelihood": {
    title: "Status likelihood %",
    summary: "Default probability percentage assigned to pipeline deals in this CRM status when using Mapped or ActualOrMappedByStatus.",
    settingId: "setting-crm-statusMapping",
    section: "crm",
    sectionLabel: "CRM",
    group: "Status mapping",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "crm.statusTable.likelihood",
  },
  "crm.statusTable.startDateRule": {
    title: "Status start date rule",
    summary: "Assumed number of months into the future for a deal's start date when the CRM start date is missing and Actual or by Status is selected.",
    settingId: "setting-crm-statusMapping",
    section: "crm",
    sectionLabel: "CRM",
    group: "Status mapping",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "crm.statusTable.startDateRule",
  },

  // ── 5. JOBS (CLIENT MANAGER & ADMIN) ────────────────────────────────────────
  "jobs.dateAdjustment": {
    title: "Project & retainer date adjustments",
    summary: "Rules that snap raw job start and end dates to clean monthly boundaries for forecasting.",
    settingId: "setting-jobs-dateAdjustment",
    section: "jobs",
    sectionLabel: "Jobs",
    group: "Date adjustment rules",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
  },
  "jobs.projectStartDate": {
    title: "Project start date adjustment",
    summary: "Snaps project start dates near the end of a month forward to the 1st of the following month (using Raw, 5-day, 10-day, or 15-day rules).",
    settingId: "setting-jobs-dateAdjustment",
    section: "jobs",
    sectionLabel: "Jobs",
    group: "Date adjustment rules",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "jobs.projectStartDate",
  },
  "jobs.projectEndDate": {
    title: "Project end date adjustment",
    summary: "Snaps project end dates near the start of a month back to the last day of the previous month, with a safety guard ensuring end >= start.",
    settingId: "setting-jobs-dateAdjustment",
    section: "jobs",
    sectionLabel: "Jobs",
    group: "Date adjustment rules",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "jobs.projectEndDate",
  },
  "jobs.retainerDates": {
    title: "Retainer start date adjustment",
    summary: "Requires a minimum number of active days (Raw, 10-day, 15-day, or 20-day) in the opening month before counting that month in the retainer.",
    settingId: "setting-jobs-dateAdjustment",
    section: "jobs",
    sectionLabel: "Jobs",
    group: "Date adjustment rules",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "jobs.retainerDates",
  },
  "jobs.retainerDur": {
    title: "Retainer duration rounding",
    summary: "Determines how partial-month retainer durations round up or down to whole months (minimum 1 month).",
    settingId: "setting-jobs-dateAdjustment",
    section: "jobs",
    sectionLabel: "Jobs",
    group: "Date adjustment rules",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "jobs.retainerDur",
  },
  "jobs.moveCrmDatesIfPast": {
    title: "Move CRM pipeline dates if in the past?",
    summary: "Automatically shifts overdue CRM pipeline start/end dates forward so stale deals do not distort past months.",
    settingId: "setting-jobs-dateAdjustment",
    section: "jobs",
    sectionLabel: "Jobs",
    group: "Date adjustment rules",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "jobs.moveCrmDatesIfPast",
  },
  "jobs.noEndDateRetainerMonths": {
    title: "Assumed months for open-ended retainers",
    summary: "Number of months used when calculating total contract value for ongoing retainers with no fixed end date.",
    settingId: "setting-jobs-dateAdjustment",
    section: "jobs",
    sectionLabel: "Jobs",
    group: "Date adjustment rules",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "jobs.noEndDateRetainerMonths",
  },
  "jobs.productLines": {
    title: "Product lines",
    summary: "Defines the client's service lines (up to 4 reported in primary breakdowns) used to slice revenue and income.",
    settingId: "setting-jobs-productLines",
    section: "jobs",
    sectionLabel: "Jobs",
    group: "Product lines",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "jobs.productLines",
  },
  "jobs.productLineMappings": {
    title: "Product line CRM mappings",
    summary: "Maps raw CRM service/product labels into Pulse's clean Product lines.",
    settingId: "setting-jobs-productLines",
    section: "jobs",
    sectionLabel: "Jobs",
    group: "Product lines",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "jobs.productLineMappings",
  },
  "jobs.leadSources": {
    title: "Client-specific lead sources",
    summary: "Defines the client's marketing/acquisition channels used in Bookings & pipeline analysis.",
    settingId: "setting-jobs-leadSources",
    section: "jobs",
    sectionLabel: "Jobs",
    group: "Lead sources",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "jobs.leadSources",
  },
  "jobs.leadSourceMappings": {
    title: "Lead source CRM mappings",
    summary: "Maps raw CRM lead source values into the client's standardised Lead sources.",
    settingId: "setting-jobs-leadSources",
    section: "jobs",
    sectionLabel: "Jobs",
    group: "Lead sources",
    articleId: "pma-settings-crm-jobs",
    adminOnly: false,
    legacyNoteKey: "jobs.leadSourceMappings",
  },

  // ── 6. AUTOMATIONS (ADMIN ONLY) ─────────────────────────────────────────────
  "automation.inv.monthsToCompare": {
    title: "Invoices: months to compare",
    summary: "Rolling lookback/forward month window inspected when matching accounting invoices against jobs.",
    settingId: "setting-automation-inv-monthsToCompare",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.inv.monthsToCompare",
  },
  "automation.inv.monthsForOthers": {
    title: "Invoices: months for others",
    summary: "Month window used when reporting remaining non-simple invoice discrepancies after automated matching.",
    settingId: "setting-automation-inv-monthsForOthers",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.inv.monthsForOthers",
  },
  "automation.inv.handlingMethod": {
    title: "Invoices: handling method",
    summary: "Controls what the invoice automator does with unmatched accounting invoices (match an existing slot, create a new job, or try slot then create).",
    options: [
      { label: "None", description: "Leaves unmatched invoices in Triage without creating or auto-slotting." },
      { label: "Look for slot", description: "Attempts to match the invoice to an existing open invoice slot on a matching client job." },
      { label: "Create new job", description: "Creates a new job automatically for unmatched invoices." },
      { label: "Look then create", description: "Tries matching an existing slot first; creates a new job if none fits." },
    ],
    settingId: "setting-automation-inv-handlingMethod",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
  },
  "automation.inv.monthTolerance": {
    title: "Invoices: month tolerance",
    summary: "Maximum difference in months between an invoice date and a scheduled slot date when using Look for slot.",
    settingId: "setting-automation-inv-monthTolerance",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.inv.monthTolerance",
  },
  "automation.inv.includeHalfThird": {
    title: "Invoices: include half/third amounts?",
    summary: "Allows automatic invoice matching to recognise 50% (half) and 33.3% (third) staged payments against a job total.",
    settingId: "setting-automation-inv-includeHalfThird",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.inv.includeHalfThird",
  },
  "automation.inv.defaultProjectInvoicing": {
    title: "Invoices: default project invoicing",
    summary: "Default billing schedule template (such as 50-50, 100 at end, or Even-Split) applied when new projects are created.",
    settingId: "setting-automation-inv-defaultProjectInvoicing",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.inv.defaultProjectInvoicing",
  },
  "automation.inv.defaultRetainerInvoiceDate": {
    title: "Invoices: default retainer invoice date",
    summary: "Day of the month (1–31, or 0 for none) used as the scheduled send date for automatically generated retainer invoices.",
    settingId: "setting-automation-inv-defaultRetainerInvoiceDate",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.inv.defaultRetainerInvoiceDate",
  },
  "automation.inv.defaultDaysToPay": {
    title: "Invoices: default days to pay",
    summary: "Default credit terms in days (e.g. 30) added to the send date to forecast expected cash receipt dates.",
    settingId: "setting-automation-inv-defaultDaysToPay",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.inv.defaultDaysToPay",
  },
  "automation.inv.selectDuplicateOverride": {
    title: "Override mismatch on duplicate invoice number?",
    summary: "When Yes, updates dates and statuses on duplicate invoice numbers without overwriting the Pulse invoice amount.",
    settingId: "setting-automation-inv-selectDuplicateOverride",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.inv.selectDuplicateOverride",
  },
  "automation.inv.updateDaysToPayNewMonth": {
    title: "Invoices: update days to pay on new month",
    summary: "Automatically pushes expected payment dates forward on overdue sent invoices so Cashflow remains realistic.",
    settingId: "setting-automation-inv-updateDaysToPayNewMonth",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.inv.updateDaysToPayNewMonth",
  },
  "automation.inv.stalePushDays": {
    title: "Invoices: push stale / overdue invoices by (days)",
    summary: "Number of days forward from today (default 10; 0 disables) to roll stale unsent placeholders and overdue payment dates.",
    details: "Also sets the delay in days after a manual invoice date is pushed before a stale unsent invoice alert is raised.",
    settingId: "setting-automation-inv-stalePushDays",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.inv.stalePushDays",
  },
  "automation.inv.autoMatchDrafts": {
    title: "Invoices: auto-match draft invoices",
    summary: "Controls whether accounting invoices still in Draft status are matched automatically or held in Triage.",
    options: [
      { label: "Yes", description: "Auto-matches draft invoices using standard matching rules." },
      { label: "Exact match only", description: "Only auto-matches drafts within £5 with strong job/slot corroboration." },
      { label: "No", description: "Holds all draft invoices in Triage until sent or approved." },
    ],
    settingId: "setting-automation-inv-autoMatchDrafts",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.inv.autoMatchDrafts",
  },
  "automation.inv.createInvoiceRowsRetainers": {
    title: "Invoices: create invoices for retainers",
    summary: "When Yes, automatically generates monthly invoice placeholder schedules for retainer jobs that lack invoice rows.",
    settingId: "setting-automation-inv-createInvoiceRowsRetainers",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.inv.createInvoiceRowsRetainers",
  },
  "automation.inv.discrepancies": {
    title: "Invoice discrepancy rules",
    summary: "Controls whether each invoice comparison check is auto-updated (Include), flagged for review (Exclude), or ignored completely (Ignore).",
    settingId: "setting-automation-inv-discrepancies",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
  },
  "automation.inv.invAmtMismatch": {
    title: "Invoice amount mismatch rule",
    summary: "Detects differences over 2p between the Pulse scheduled invoice amount and the accounting invoice amount.",
    settingId: "setting-automation-inv-discrepancies",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.inv.invAmtMismatch",
  },
  "automation.inv.duplicateInvNo": {
    title: "Duplicate invoice number rule",
    summary: "Detects cases where multiple rows share the same invoice reference number.",
    settingId: "setting-automation-inv-discrepancies",
    section: "automation",
    sectionLabel: "Automations",
    group: "Invoices",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.inv.duplicateInvNo",
  },
  "automation.exp.monthsToCompare": {
    title: "Expenses: months to compare",
    summary: "Rolling month window inspected when matching accounting bills/expenses against job direct costs.",
    settingId: "setting-automation-exp-monthsToCompare",
    section: "automation",
    sectionLabel: "Automations",
    group: "Expenses",
    articleId: "pma-settings-automations",
    adminOnly: true,
  },
  "automation.exp.monthsForOthers": {
    title: "Expenses: months for others",
    summary: "Month window used when reporting remaining non-simple direct-cost discrepancies.",
    settingId: "setting-automation-exp-monthsForOthers",
    section: "automation",
    sectionLabel: "Automations",
    group: "Expenses",
    articleId: "pma-settings-automations",
    adminOnly: true,
  },
  "automation.exp.defaultDirectCostDetails": {
    title: "Expenses: default direct cost receiving",
    summary: "Default schedule template (50-50, Even-Split, etc.) used when creating direct-cost placeholders for projects.",
    settingId: "setting-automation-exp-defaultDirectCostDetails",
    section: "automation",
    sectionLabel: "Automations",
    group: "Expenses",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.exp.defaultDirectCostDetails",
  },
  "automation.exp.defaultRetainerExpenseDate": {
    title: "Expenses: default retainer expense date",
    summary: "Day of the month used for scheduled retainer direct-cost receive dates.",
    settingId: "setting-automation-exp-defaultRetainerExpenseDate",
    section: "automation",
    sectionLabel: "Automations",
    group: "Expenses",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.exp.defaultRetainerExpenseDate",
  },
  "automation.exp.handlingMethod": {
    title: "Expenses: handling method",
    summary: "Controls how unmatched direct-cost bills are slotted against jobs or left in Triage.",
    settingId: "setting-automation-exp-handlingMethod",
    section: "automation",
    sectionLabel: "Automations",
    group: "Expenses",
    articleId: "pma-settings-automations",
    adminOnly: true,
  },
  "automation.exp.monthTolerance": {
    title: "Expenses: month tolerance",
    summary: "Maximum difference in months between a supplier bill date and a scheduled direct-cost slot when matching.",
    settingId: "setting-automation-exp-monthTolerance",
    section: "automation",
    sectionLabel: "Automations",
    group: "Expenses",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.exp.monthTolerance",
  },
  "automation.exp.stalePushDays": {
    title: "Expenses: push stale / overdue direct costs by (days)",
    summary: "Number of days forward from today (default 10; 0 disables) to roll stale unreceived direct costs and overdue supplier payment dates.",
    settingId: "setting-automation-exp-stalePushDays",
    section: "automation",
    sectionLabel: "Automations",
    group: "Expenses",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.exp.stalePushDays",
  },
  "automation.exp.discrepancies": {
    title: "Expense discrepancy rules",
    summary: "Controls whether each direct-cost comparison check is auto-updated (Include), sent to Triage (Exclude), or ignored (Ignore).",
    settingId: "setting-automation-exp-discrepancies",
    section: "automation",
    sectionLabel: "Automations",
    group: "Expenses",
    articleId: "pma-settings-automations",
    adminOnly: true,
  },
  "automation.exp.amountAndVatMismatch": {
    title: "Amount & VAT mismatch rules",
    summary: "Compares bill amounts and VAT against recorded job direct costs (ignored automatically when an App ID is duplicated across split items).",
    settingId: "setting-automation-exp-discrepancies",
    section: "automation",
    sectionLabel: "Automations",
    group: "Expenses",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.exp.amountAndVatMismatch",
  },
  "automation.crm.monthsToCompare": {
    title: "CRM months to compare",
    summary: "Lookback window in months used when comparing Pulse jobs against CRM records.",
    settingId: "setting-automation-crm-monthsToCompare",
    section: "automation",
    sectionLabel: "Automations",
    group: "CRM discrepancy rules",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.crm.monthsToCompare",
  },
  "automation.crm.pipelineAddJobsToConf": {
    title: "Pipeline mode — add jobs to confirmed?",
    summary: "When Yes, deals that reach Confirmed status in the CRM are still added to Confirmed jobs even if CRM drives Pipeline only.",
    settingId: "setting-automation-crm-pipelineAddJobsToConf",
    section: "automation",
    sectionLabel: "Automations",
    group: "CRM discrepancy rules",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.crm.pipelineAddJobsToConf",
  },
  "automation.crm.table.crmConf": {
    title: "Confirmed: CRM app compare",
    summary: "Controls how differences between Pulse Confirmed jobs and the CRM are auto-applied or surfaced as alerts.",
    details: "Set PMA alerts to Ignore if the CRM is not managing Confirmed jobs.",
    settingId: "setting-automation-crm-pipelineAddJobsToConf",
    section: "automation",
    sectionLabel: "Automations",
    group: "CRM discrepancy rules",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.crm.table.crmConf",
  },
  "automation.crm.col.gasAutomation": {
    title: "Scheduled automation column",
    summary: "Controls whether the automated CRM sync updates a field (Include), leaves it for Triage (Exclude), or skips it completely (Ignore).",
    settingId: "setting-automation-crm-pipelineAddJobsToConf",
    section: "automation",
    sectionLabel: "Automations",
    group: "CRM discrepancy rules",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.crm.col.gasAutomation",
  },
  "automation.crm.col.pmaAlerts": {
    title: "PMA alerts column",
    summary: "Controls whether differences for that field raise an alert in PMA Triage (Include) or are suppressed (Ignore).",
    settingId: "setting-automation-crm-pipelineAddJobsToConf",
    section: "automation",
    sectionLabel: "Automations",
    group: "CRM discrepancy rules",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.crm.col.pmaAlerts",
  },
  "automation.crm.row.crmMissingJob": {
    title: "Missing job rule",
    summary: "Best left as Exclude so jobs created manually inside Pulse (not present in the CRM) are not flagged or removed automatically.",
    settingId: "setting-automation-crm-pipelineAddJobsToConf",
    section: "automation",
    sectionLabel: "Automations",
    group: "CRM discrepancy rules",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.crm.row.crmMissingJob",
  },
  "automation.crm.row.likelihoodMismatch": {
    title: "Likelihood & stage transition rule",
    summary: "Detects when a CRM deal changes stage between Pipeline and Confirmed so it can be promoted or cleaned up cleanly.",
    settingId: "setting-automation-crm-pipelineAddJobsToConf",
    section: "automation",
    sectionLabel: "Automations",
    group: "CRM discrepancy rules",
    articleId: "pma-settings-automations",
    adminOnly: true,
    legacyNoteKey: "automation.crm.row.likelihoodMismatch",
  },

  // ── 7. PULSE PORTAL FEATURES (ADMIN ONLY) ───────────────────────────────────
  "pulse.showStaffCostsRatio": {
    title: "Show staff costs to revenue / income ratio?",
    summary: "Displays the Staff costs to Revenue/Income efficiency card and KPI indicator in the client's Pulse Portal.",
    settingId: "setting-pulse-showStaffCostsRatio",
    section: "pulse",
    sectionLabel: "Pulse portal",
    group: "Portal features",
    articleId: "pma-settings-portal-and-global",
    adminOnly: true,
  },
  "pulse.showCashMenu": {
    title: "Show cash menu?",
    summary: "Enables the Cash dropdown (Cashflow forecast and Breakdowns) in the client's Pulse Portal navigation.",
    settingId: "setting-pulse-showCashMenu",
    section: "pulse",
    sectionLabel: "Pulse portal",
    group: "Portal features",
    articleId: "pma-settings-portal-and-global",
    adminOnly: true,
  },
  "pulse.showBudget": {
    title: "Show budget functionality?",
    summary: "Enables View budget and Budget variance analysis inside the Pulse Portal Analysis menu.",
    settingId: "setting-pulse-showBudget",
    section: "pulse",
    sectionLabel: "Pulse portal",
    group: "Portal features",
    articleId: "pma-settings-portal-and-global",
    adminOnly: true,
  },
  "pulse.showCashflowChart": {
    title: "Show cashflow chart?",
    summary: "Displays the interactive cash balance trajectory chart at the top of the Cashflow forecast view.",
    settingId: "setting-pulse-showCashflowChart",
    section: "pulse",
    sectionLabel: "Pulse portal",
    group: "Portal features",
    articleId: "pma-settings-portal-and-global",
    adminOnly: true,
  },
  "pulse.showLast12MonthsChart": {
    title: "Show 'last 12 months' chart?",
    summary: "Displays the rolling 12-month historical performance chart on Performance views.",
    settingId: "setting-pulse-showLast12MonthsChart",
    section: "pulse",
    sectionLabel: "Pulse portal",
    group: "Portal features",
    articleId: "pma-settings-portal-and-global",
    adminOnly: true,
  },
  "pulse.showTrendlines": {
    title: "Show trendlines?",
    summary: "Plots regression trendlines across monthly performance charts in Pulse Portal.",
    settingId: "setting-pulse-showTrendlines",
    section: "pulse",
    sectionLabel: "Pulse portal",
    group: "Portal features",
    articleId: "pma-settings-portal-and-global",
    adminOnly: true,
  },
  "pulse.showLeadSourceAnalysis": {
    title: "Lead source, bookings and pipeline analysis",
    summary: "Enables the Bookings & pipeline analysis view inside Pulse Portal's Analysis menu.",
    settingId: "setting-pulse-showLeadSourceAnalysis",
    section: "pulse",
    sectionLabel: "Pulse portal",
    group: "Portal features",
    articleId: "pma-settings-portal-and-global",
    adminOnly: true,
  },
  "pulse.showExpansionBreakdowns": {
    title: "Show expansion breakdowns?",
    summary: "Allows Pulse Portal users to expand summary rows into job, client, and category breakdowns.",
    settingId: "setting-pulse-showExpansionBreakdowns",
    section: "pulse",
    sectionLabel: "Pulse portal",
    group: "Portal features",
    articleId: "pma-settings-portal-and-global",
    adminOnly: true,
  },

  // ── 8. GLOBAL & SYSTEM SETTINGS ─────────────────────────────────────────────
  "global.payrollTaxTables": {
    title: "Payroll / UK tax tables",
    summary: "Central HMRC NIC, Student Loan, Pension, and PAYE thresholds by tax year used across forecast salary calculations.",
    details: "Updating and propagating tax tables applies the latest statutory thresholds across active client workspaces.",
    settingId: "global-payrollTaxTables",
    section: "global",
    sectionLabel: "Global settings",
    settingsMode: "global",
    group: "Global defaults",
    articleId: "pma-settings-portal-and-global",
    adminOnly: true,
  },
  "global.standardLeadSources": {
    title: "Standard lead sources",
    summary: "Master list of standard acquisition channels shared across clients as baseline lead source options.",
    settingId: "global-standardLeadSources",
    section: "global",
    sectionLabel: "Global settings",
    settingsMode: "global",
    group: "Global defaults",
    articleId: "pma-settings-portal-and-global",
    adminOnly: true,
  },
  "global.defaultKpiColourRules": {
    title: "Default KPI colouring rules",
    summary: "System-wide default green, amber, and red thresholds inherited by any client using default KPI rules.",
    settingId: "global-defaultKpiColourRules",
    section: "global",
    sectionLabel: "Global settings",
    settingsMode: "global",
    group: "Global defaults",
    articleId: "pma-settings-portal-and-global",
    adminOnly: true,
  },
  "global.fleetPropagation": {
    title: "Fleet propagation",
    summary: "Controls whether saving Global settings pushes updated tax tables, lead sources, or default KPI rules to existing client workspaces.",
    details: "Clients with custom KPI overrides remain untouched unless you explicitly choose to overwrite custom overrides.",
    settingId: "global-fleetPropagation",
    section: "global",
    sectionLabel: "Global settings",
    settingsMode: "global",
    group: "Global defaults",
    articleId: "pma-settings-portal-and-global",
    adminOnly: true,
  },
  "system.dailyDigest": {
    title: "Daily digest email",
    summary: "Sends a daily morning summary of outstanding PMA alerts for your assigned clients to your account email.",
    settingId: "system-dailyDigest",
    section: "system",
    sectionLabel: "System & notifications",
    settingsMode: "system",
    group: "Notifications",
    articleId: "pma-alerts-workflow",
    adminOnly: false,
  },
  "system.alertSweeps": {
    title: "Alert system & sweeps",
    summary: "Configures automated sweep cadence and displays recent precompute and flag sweep runs across all active clients.",
    settingId: "system-alertSweeps",
    section: "system",
    sectionLabel: "System & notifications",
    settingsMode: "system",
    group: "Alert system",
    articleId: "pma-admin-db-and-system",
    adminOnly: true,
  },
  "system.alertTypes": {
    title: "Alert types",
    summary: "Reference list of actionable discrepancy alerts versus informational system notifications.",
    settingId: "system-alertTypes",
    section: "system",
    sectionLabel: "System & notifications",
    settingsMode: "system",
    group: "Alert system",
    articleId: "pma-alerts-workflow",
    adminOnly: true,
  },
  "system.proactiveChecks": {
    title: "Proactive checks",
    summary: "Automated hygiene checks that monitor structural data quality, missing invoices, unmapped P&L categories, and automation conflicts.",
    settingId: "system-proactiveChecks",
    section: "system",
    sectionLabel: "System & notifications",
    settingsMode: "system",
    group: "Alert system",
    articleId: "pma-alerts-workflow",
    adminOnly: true,
  },
  "system.claudeUsageLimits": {
    title: "Claude API usage & precompute limits",
    summary: "Hourly/daily AI precompute rate caps and anomaly thresholds that prevent runaway usage during bulk sweeps.",
    details: "On-demand analysis triggered manually when reviewing an alert is never blocked by precompute caps.",
    settingId: "system-claudeUsageLimits",
    section: "system",
    sectionLabel: "System & notifications",
    settingsMode: "system",
    group: "AI precompute",
    articleId: "pma-admin-db-and-system",
    adminOnly: true,
  },
  "system.securityLog": {
    title: "Platform access & security log",
    summary: "Audits sign-ins, passcode requests, workspace entries, and blocked or rate-limited authentication attempts.",
    settingId: "system-securityLog",
    section: "system",
    sectionLabel: "System & notifications",
    settingsMode: "system",
    group: "Security",
    articleId: "pma-admin-db-and-system",
    adminOnly: true,
  },
  "system.triageDiagnostic": {
    title: "Triage diagnostic",
    summary: "Inspects raw alert counts, flag states, and proactive check output for a single client workspace.",
    settingId: "system-triageDiagnostic",
    section: "system",
    sectionLabel: "System & notifications",
    settingsMode: "system",
    group: "Diagnostics",
    articleId: "pma-admin-db-and-system",
    adminOnly: true,
  },

  // ── 9. INLINE SCREEN HELP (NON-SETTINGS) ────────────────────────────────────
  "pma.alerts.tabs": {
    title: "Alerts views",
    summary: "Switch between active Triage alerts, Overdue invoices, Stale pipeline, Snoozed follow-ups, and Actioned audit history.",
    options: [
      { label: "Alerts", description: "Live discrepancies and proactive checks waiting for a decision." },
      { label: "Overdue invoices / Stale pipeline", description: "Focused lists of ageing unpaid invoices or CRM opportunities with past dates." },
      { label: "Snoozed / Actioned", description: "Alerts deferred until a reminder date or previously resolved/dismissed." },
    ],
    articleId: "pma-alerts-workflow",
    adminOnly: false,
  },
  "pma.eom.workflow": {
    title: "End of month (EoM) workflow",
    summary: "Guides you through closing a client's month in sequence: import payroll, confirm cash balances, reconcile cashflow, push outgoings, and check revenue.",
    articleId: "pma-eom-overview",
    adminOnly: false,
  },
  "pma.crosscheck.overview": {
    title: "Accounting cross-check",
    summary: "Compares Pulse monthly P&L, balance sheet cash, debtors, creditors, and VAT totals directly against Xero or QuickBooks.",
    articleId: "pma-admin-crosscheck",
    adminOnly: true,
  },
};

export const PMA_HELP_ARTICLES = [
  // ── GETTING STARTED ─────────────────────────────────────────────────────────
  {
    id: "pma-overview",
    category: "getting-started",
    title: "Navigating PMA & Manage client mode",
    summary: "An overview of the Pulse Management Area workspace, client scoping, quick-sum selection, and switching to the client Pulse Portal.",
    screens: ["home"],
    keywords: ["home", "manage client", "navigation", "quick sum", "pulse button", "overview"],
    adminOnly: false,
    sections: [
      {
        heading: "What PMA does",
        body: "The Pulse Management Area (PMA) is the operational workspace used by account managers and administrators to keep each client's financial forecast accurate, resolve integration alerts, complete End of Month routines, and configure Pulse settings.",
      },
      {
        heading: "Manage client mode",
        bullets: [
          "Use the Manage client selector in the top bar whenever you want to focus on a single client across Home, Alerts, Notes, Data, Views, EoM, Integrations, Setup, and Settings.",
          "While active, a blue banner at the top confirms which client is locked in; click Cancel to return to the multi-client overview.",
          "Click the Pulse button in the top bar at any time to preview or jump straight into that client's Pulse Portal.",
        ],
      },
      {
        heading: "Quick-sum bar on tables",
        body: "Across PMA data tables, click and drag over numeric cells (or hold Ctrl/Cmd while clicking individual cells) to view an instant Sum, Average, and Count in the floating bottom bar.",
      },
    ],
    relatedArticles: ["pma-roles-and-access", "pma-alerts-workflow"],
  },
  {
    id: "pma-roles-and-access",
    category: "getting-started",
    title: "User roles & permissions in PMA",
    summary: "How Admin and ClientManager access differs across PMA screens and settings.",
    screens: ["home", "settings"],
    keywords: ["roles", "permissions", "admin", "client manager", "access"],
    adminOnly: false,
    sections: [
      {
        heading: "ClientManager access",
        body: "Client managers can access Home, Alerts, Client notes, all Data editing screens, Client views, End of Month tools (Overview, Payroll import, Cash balances, Cashflow recon, Push outgoings, Revenue check), Integrations, Setup, Activity, and client Customisation, Accounting, CRM, and Jobs settings for their assigned clients.",
      },
      {
        heading: "Admin-only capabilities",
        body: "System administrators additionally manage core financial anchors, automation rules, Pulse Portal feature toggles, Global settings, user permissions, Accounting Cross-check, and system diagnostics.",
      },
    ],
    relatedArticles: ["pma-overview"],
  },

  // ── ALERTS & TRIAGE ─────────────────────────────────────────────────────────
  {
    id: "pma-alerts-workflow",
    category: "alerts-triage",
    title: "Working through Alerts & Triage",
    summary: "How automated invoice, expense, CRM, and proactive alerts are generated, triaged, snoozed, and audited.",
    screens: ["alerts", "alerts:alerts", "alerts:snoozed", "alerts:actioned", "alerts:ignored"],
    keywords: ["alerts", "triage", "snooze", "actioned", "ignored", "proactive", "discrepancy", "ai"],
    adminOnly: false,
    sections: [
      {
        heading: "Actionable vs. informational alerts",
        bullets: [
          "Actionable alerts highlight discrepancies between Pulse and the client's accounting or CRM system (or structural issues found by proactive checks). Choose the recommended resolution or open the linked Data screen to fix it.",
          "Informational alerts record automated actions that already ran (such as retainer invoices created or stale dates rolled forward) so you can acknowledge them cleanly.",
        ],
      },
      {
        heading: "Snoozing, notes & actioned history",
        bullets: [
          "Use Snooze when an alert depends on client feedback or a future date; snoozed items return to Active automatically when the snooze expires.",
          "Add notes to any alert to record context for colleagues.",
          "Use the Actioned history to review resolved alerts and verify what changed.",
        ],
      },
    ],
    relatedSettings: ["system.dailyDigest"],
    relatedArticles: ["pma-overdue-and-stale", "pma-data-invoices-costs"],
  },
  {
    id: "pma-overdue-and-stale",
    category: "alerts-triage",
    title: "Overdue invoices & Stale pipeline",
    summary: "Managing ageing unpaid invoices and overdue CRM pipeline opportunities directly from Alerts.",
    screens: ["alerts:overdue", "alerts:stale"],
    keywords: ["overdue", "invoices", "stale", "pipeline", "follow up"],
    adminOnly: false,
    sections: [
      {
        heading: "Overdue invoices",
        body: "Lists sent invoices whose expected payment date has passed without being marked paid in the accounting tool. Updating expected payment dates or chasing payment keeps the Cashflow forecast accurate.",
      },
      {
        heading: "Stale pipeline",
        body: "Surfaces pipeline opportunities whose start or end dates are now in the past. Update job dates, adjust win likelihoods, or archive dead deals so forward revenue projections stay realistic.",
      },
    ],
    relatedArticles: ["pma-alerts-workflow", "pma-data-jobs-retainers"],
  },

  // ── DATA & CLIENT VIEWS ─────────────────────────────────────────────────────
  {
    id: "pma-data-jobs-retainers",
    category: "data-views",
    title: "Managing Jobs & Retainers",
    summary: "Adding, editing, splitting, confirming, and renewing client jobs and monthly retainers.",
    screens: ["jobs", "retainers"],
    keywords: ["jobs", "retainers", "confirmed", "pipeline", "split", "renewal", "edit"],
    adminOnly: false,
    sections: [
      {
        heading: "Jobs",
        body: "Shows both Confirmed and Pipeline jobs for the selected client. Edit revenue, direct costs, dates, likelihoods, product lines, lead sources, or monthly uneven splits directly.",
      },
      {
        heading: "Retainers",
        body: "Dedicated management view for multi-month retainers, child monthly rows, and upcoming contract renewals. Keep retainer end dates and monthly values current so invoice placeholders and revenue forecasting stay aligned.",
      },
    ],
    relatedSettings: ["jobs.dateAdjustment", "jobs.productLines", "jobs.leadSources"],
    relatedArticles: ["pma-data-invoices-costs", "pma-concepts-revenue-gp-cos"],
  },
  {
    id: "pma-data-invoices-costs",
    category: "data-views",
    title: "Invoices, Contractors & Pass-through costs",
    summary: "Managing billing schedules, matching accounting invoices, and allocating contractor or pass-through bills to jobs.",
    screens: ["invoices", "outgoings", "passthrough"],
    keywords: ["invoices", "contractors", "pass-through", "direct costs", "assign", "unreconciled"],
    adminOnly: false,
    sections: [
      {
        heading: "Invoices",
        body: "Review scheduled placeholders, sent invoices, and paid invoices across jobs. Unmatched accounting invoices can be assigned to existing job slots or used to create a new job.",
      },
      {
        heading: "Contractors & Pass-through costs",
        body: "Depending on the client's direct cost mode, this area manages job-linked contractor costs or pass-through expenses. Match incoming supplier bills to jobs or clear unreconciled gaps during month-end.",
      },
    ],
    relatedSettings: ["accounting.manualCategoryTracking", "accounting.rechargedExpenses"],
    relatedArticles: ["pma-data-jobs-retainers", "pma-eom-push-and-revenue"],
  },
  {
    id: "pma-data-salaries-commissions",
    category: "data-views",
    title: "Salaries & Commissions",
    summary: "Maintaining monthly staff payroll forecasts, delivery vs. non-delivery splits, and commission schedules.",
    screens: ["salaries", "commissions"],
    keywords: ["salaries", "payroll", "pension", "nic", "commissions", "delivery"],
    adminOnly: false,
    sections: [
      {
        heading: "Salaries",
        body: "Manage employee start/leave dates, gross salaries, bonuses, employer pension, and delivery percentages. Employer NIC and Employment Allowance offsets calculate automatically across the forecast.",
      },
      {
        heading: "Commissions",
        body: "Configure commission rules, payees, and payment timing linked to revenue or gross profit milestones.",
      },
    ],
    relatedArticles: ["pma-eom-payroll-and-cash", "pma-concepts-vat-tax-profitshare"],
  },
  {
    id: "pma-data-expenses-budget-nb",
    category: "data-views",
    title: "Expenses, New business to find, Budget & Year 0",
    summary: "Editing operating overheads, new business targets, annual budgets, and historical Year 0 actuals.",
    screens: ["expenses", "nbtofind", "budget", "year0"],
    keywords: ["expenses", "overheads", "new business", "nb to find", "budget", "year 0"],
    adminOnly: false,
    sections: [
      {
        heading: "Expenses",
        body: "View and forecast monthly overhead categories, delivery expenses, dividends, and Making up Cost of Sale adjustments.",
      },
      {
        heading: "New business to find",
        body: "Enter monthly target revenue/income required above confirmed and weighted pipeline work to hit the client's financial targets.",
      },
      {
        heading: "Budget & Year 0",
        body: "Maintain the client's baseline annual Budget (for Budget vs. Actual variance reporting) and Year 0 comparative history used for rolling 12-month charts.",
      },
    ],
    relatedSettings: ["customisation.makingUpCos", "accounting.categoryMappingRules"],
    relatedArticles: ["pma-concepts-revenue-gp-cos"],
  },
  {
    id: "pma-data-cash-taxes",
    category: "data-views",
    title: "Cash & Taxes",
    summary: "Reviewing bank balances, cash adjustments, VAT quarters, PAYE, and corporation tax bills.",
    screens: ["cash", "taxes", "vat"],
    keywords: ["cash", "taxes", "vat", "paye", "corporation tax", "cashflow"],
    adminOnly: false,
    sections: [
      {
        heading: "Cash",
        body: "Inspect opening/closing cash balances, bank account breakdowns, and manual cashflow lines.",
      },
      {
        heading: "Taxes",
        body: "Manage VAT return periods, actual or estimated VAT payments, PAYE/NIC schedules, and corporation tax liabilities feeding the Cashflow forecast.",
      },
    ],
    relatedSettings: ["accounting.cashBankAccounts"],
    relatedArticles: ["pma-eom-payroll-and-cash", "pma-eom-cashflow-recon"],
  },
  {
    id: "pma-client-notes-and-views",
    category: "data-views",
    title: "Client notes & Client views",
    summary: "Responding to client notes from Pulse Portal and previewing core financial views inside PMA.",
    screens: ["notes", "views"],
    keywords: ["notes", "client notes", "views", "fy performance", "cashflow forecast", "budget overview"],
    adminOnly: false,
    sections: [
      {
        heading: "Client notes",
        body: "Shows questions and comments left by client users inside Pulse Portal alongside the exact figure, job, or invoice they attached the note to. Reply or mark notes resolved directly here.",
      },
      {
        heading: "Client views",
        body: "Preview the client's FY performance, Cashflow forecast, Contractors, Expenses, Salaries, Dividends, New business to find, and Budget overview without leaving PMA.",
      },
    ],
    relatedArticles: ["pma-overview"],
  },

  // ── END OF MONTH (EOM) ──────────────────────────────────────────────────────
  {
    id: "pma-eom-overview",
    category: "eom",
    title: "End of Month (EoM) checklist & workflow",
    summary: "How to track and complete monthly close tasks across every client.",
    screens: ["tools", "tools:overview"],
    keywords: ["eom", "end of month", "checklist", "close", "tasks"],
    adminOnly: false,
    sections: [
      {
        heading: "Monthly close sequence",
        bullets: [
          "1. Import payroll actuals using Payroll import once payroll is finalised.",
          "2. Confirm closing bank balances in Cash balances.",
          "3. Reconcile bank movements and timing differences in Cashflow recon.",
          "4. Update actual overhead & contractor outgoings via Push outgoings.",
          "5. Verify monthly revenue alignment in Revenue check.",
        ],
      },
      {
        heading: "Tracking progress",
        body: "Use the EoM overview matrix to tick off client tasks as they are completed, record notes for teammates, and spot which clients still have open items for the target month.",
      },
    ],
    relatedArticles: ["pma-eom-payroll-and-cash", "pma-eom-cashflow-recon", "pma-eom-push-and-revenue"],
  },
  {
    id: "pma-eom-payroll-and-cash",
    category: "eom",
    title: "EoM: Payroll import & Cash balances",
    summary: "Importing actual monthly payroll PDFs/CSVs and capturing closing bank balances.",
    screens: ["tools:payroll", "tools:cash"],
    keywords: ["payroll import", "cash balances", "bank balance", "paye", "eom"],
    adminOnly: false,
    sections: [
      {
        heading: "Payroll import",
        body: "Upload payroll reports to extract actual gross pay, employer NIC, pension, and PAYE figures for the closed month and apply them cleanly to Salaries and Tax schedules.",
      },
      {
        heading: "Cash balances",
        body: "Pull live closing bank balances from the client's connected accounting tool (for configured cash bank accounts) and save them as the verified month-end cash anchor.",
      },
    ],
    relatedSettings: ["accounting.cashBankAccounts"],
    relatedArticles: ["pma-eom-overview", "pma-eom-cashflow-recon"],
  },
  {
    id: "pma-eom-cashflow-recon",
    category: "eom",
    title: "EoM: Cashflow reconciliation",
    summary: "Matching bank account movements against Pulse cashflow expectations to identify timing or coding variances.",
    screens: ["tools:cashflow_recon"],
    keywords: ["cashflow recon", "reconciliation", "bank", "variance", "eom"],
    adminOnly: false,
    sections: [
      {
        heading: "How Cashflow recon works",
        body: "Compares opening cash, net bank receipts and payments, and closing bank balances from the accounting system against Pulse's recorded cashflow categories.",
      },
      {
        heading: "Resolving differences",
        body: "Drill into any category variance to inspect individual bank transactions, identify unmapped nominal codes or non-cash transfers, and confirm the reconciled balance matches the bank.",
      },
    ],
    relatedSettings: ["accounting.cashBankAccounts", "accounting.nonCashBankAccounts"],
    relatedArticles: ["pma-eom-payroll-and-cash", "pma-eom-push-and-revenue"],
  },
  {
    id: "pma-eom-push-and-revenue",
    category: "eom",
    title: "EoM: Push outgoings & Revenue check",
    summary: "Syncing closed-month P&L outgoings into Pulse and verifying revenue recognition against the accounting P&L.",
    screens: ["tools:push_outgoings", "tools:revenue_check"],
    keywords: ["push outgoings", "revenue check", "actuals", "p&l", "eom"],
    adminOnly: false,
    sections: [
      {
        heading: "Push outgoings",
        body: "Pulls actual P&L expenses for the closed month, previews category totals using your P&L mapping rules, and commits actuals to Outgoings without overwriting forecast months.",
      },
      {
        heading: "Revenue check",
        body: "Compares total revenue recognised in Pulse for the month against the accounting P&L revenue figure so accrued/deferred differences or missing invoices are caught immediately.",
      },
    ],
    relatedSettings: ["accounting.categoryMappingRules"],
    relatedArticles: ["pma-eom-cashflow-recon", "pma-eom-overview"],
  },
  {
    id: "pma-eom-time-and-reporting",
    category: "eom",
    title: "EoM: Time import & Reporting (Admin)",
    summary: "Importing time-tracking logs and running consolidated month-end management reporting checks.",
    screens: ["tools:time", "tools:reporting"],
    keywords: ["time import", "reporting", "management reporting", "eom", "admin"],
    adminOnly: true,
    sections: [
      {
        heading: "Time import",
        body: "Imports billable and non-billable hours against configured workday hours to support utilisation and job costing analysis.",
      },
      {
        heading: "Reporting",
        body: "Runs consolidated month-end reporting checks and snapshots across client workspaces.",
      },
    ],
    relatedSettings: ["main.hoursPerWorkday"],
    relatedArticles: ["pma-eom-overview"],
  },

  // ── INTEGRATIONS & SETUP ────────────────────────────────────────────────────
  {
    id: "pma-integrations",
    category: "integrations-setup",
    title: "Integrations & connection health",
    summary: "Connecting Xero, QuickBooks, and CRM providers, monitoring token status, and running manual data pulls.",
    screens: ["integrations"],
    keywords: ["integrations", "xero", "quickbooks", "hubspot", "pipedrive", "oauth", "reconnect", "excel"],
    adminOnly: false,
    sections: [
      {
        heading: "Monitoring connections",
        body: "The Integrations badge in the top navigation highlights any client whose accounting or CRM connection needs re-authorising. Reconnect directly from the client card or send a connection request during Setup.",
      },
      {
        heading: "Supported platforms",
        bullets: [
          "Accounting: Xero and QuickBooks.",
          "CRM: HubSpot, Pipedrive, ClickUp, Monday, Close, Capsule, plus external Excel or cloud table sources configured by an Admin.",
        ],
      },
    ],
    relatedSettings: ["main.accountingTool", "main.crmInUse"],
    relatedArticles: ["pma-setup-onboarding"],
  },
  {
    id: "pma-setup-onboarding",
    category: "integrations-setup",
    title: "Client Setup & Onboarding",
    summary: "Guiding a new client from initial provisioning and tool connections through Year 0, Starter P&L, Budget, and going live in Pulse.",
    screens: ["setup", "setup:edit-process"],
    keywords: ["setup", "onboarding", "checklist", "setup mode", "pulse live", "starter pl", "cash opening"],
    adminOnly: false,
    sections: [
      {
        heading: "Setup mode vs. Pulse live",
        bullets: [
          "While Setup mode is active and Pulse live is off, client users see a holding screen where they can connect their accounting and CRM tools without seeing unfinished numbers.",
          "Once data is verified, switch Pulse live on (or exit Setup mode) so the full Pulse Portal becomes visible to client users.",
        ],
      },
      {
        heading: "Core onboarding steps",
        body: "Follow the onboarding checklist in sequence: connect accounting & CRM, configure bank accounts and P&L mappings, import Starter P&L and Year 0 history, set opening cash and initial tax balances, verify initial invoices, and create the starting Budget.",
      },
    ],
    relatedArticles: ["pma-integrations", "pma-data-expenses-budget-nb"],
  },
  {
    id: "pma-activity-log",
    category: "integrations-setup",
    title: "Activity log",
    summary: "Tracking automated sync runs, user edits, alert resolutions, and onboarding events.",
    screens: ["activity", "appLog"],
    keywords: ["activity", "log", "audit", "history", "changes"],
    adminOnly: false,
    sections: [
      {
        heading: "What is logged",
        body: "Displays a chronological audit feed of automated syncs, manual data edits, alert actions, and configuration updates across your accessible clients.",
      },
    ],
    relatedArticles: ["pma-overview"],
  },

  // ── SETTINGS GUIDES ─────────────────────────────────────────────────────────
  {
    id: "pma-settings-financial",
    category: "settings-reference",
    title: "Client settings: Main & Core financial (Admin)",
    summary: "Configuring Pulse start dates, currencies, VAT/PAYE cycles, job costing, and integration sources.",
    screens: ["settings:client:main"],
    keywords: ["main settings", "start date", "currency", "vat", "paye", "job costing", "spread method"],
    adminOnly: true,
    sections: [
      {
        heading: "Core financial anchors",
        body: "These settings define the fundamental structure of a client's forecast: financial year start date, primary currency, VAT quarter stagger, Accrual vs. Cash VAT scheme, PAYE frequency, and Employment Allowance eligibility.",
      },
      {
        heading: "Reporting & job behaviour",
        body: "Configure Revenue vs. Income focus, Direct costs mode (Contractors vs. Pass-through), Gross Profit split, revenue spreading rules, and profit share accrual/payment timing.",
      },
    ],
    relatedSettings: [
      "main.pulseStartDate",
      "main.revenueFocus",
      "main.useGrossProfitMethod",
      "main.revenueSpreadMethod",
    ],
    relatedArticles: ["pma-concepts-revenue-gp-cos", "pma-concepts-vat-tax-profitshare"],
  },
  {
    id: "pma-settings-customisation-accounting",
    category: "settings-reference",
    title: "Client settings: Customisation & Accounting",
    summary: "Setting Making up Cost of Sale %, KPI thresholds, bank accounts, recharged expenses, and P&L mappings.",
    screens: ["settings:client:customisation", "settings:client:accounting"],
    keywords: ["customisation", "accounting", "kpi", "making up cos", "bank accounts", "recharged", "p&l mapping"],
    adminOnly: false,
    sections: [
      {
        heading: "Customisation",
        body: "Set the Making up Cost of Sale target percentage and customise the green/amber/red KPI health thresholds displayed across Pulse.",
      },
      {
        heading: "Accounting bank accounts & mappings",
        bullets: [
          "Select Cash bank accounts for liquidity tracking and Non-cash accounts (such as credit cards) for reconciliation clearing.",
          "Choose Recharged expenses treatment (100% Cost of Sales vs. 0% Overheads) to match how pass-through costs are coded in Xero or QuickBooks.",
          "Map Chart of Accounts manual tracking categories (Contractors / Pass-through) and classify all P&L categories into Pulse groups.",
        ],
      },
    ],
    relatedSettings: [
      "customisation.makingUpCos",
      "customisation.kpiColouring",
      "accounting.cashBankAccounts",
      "accounting.rechargedExpenses",
      "accounting.categoryMappingRules",
    ],
    relatedArticles: ["pma-concepts-revenue-gp-cos", "pma-eom-push-and-revenue"],
  },
  {
    id: "pma-settings-crm-jobs",
    category: "settings-reference",
    title: "Client settings: CRM & Jobs configuration",
    summary: "Mapping CRM fields, defining Confirmed vs. Pipeline rules, setting date snapping rules, and standardising product lines & lead sources.",
    screens: ["settings:client:crm", "settings:client:jobs"],
    keywords: ["crm", "field mappings", "confirmed", "pipeline", "date adjustment", "product lines", "lead sources"],
    adminOnly: false,
    sections: [
      {
        heading: "CRM mappings & definitions",
        bullets: [
          "Map your CRM's fields and transformation rules (for example converting duration in months into an end date or looking up win likelihoods by deal stage).",
          "Configure Confirmed job definitions; Pipeline definitions automatically stay mutually exclusive.",
          "Use Test & preview to check how live CRM deals classify before saving.",
        ],
      },
      {
        heading: "Jobs date adjustments, product lines & lead sources",
        body: "Fine-tune how raw project and retainer start/end dates snap to monthly boundaries, set an assumed duration for open-ended retainers, and map raw CRM tags into clean Product lines and Lead sources.",
      },
    ],
    relatedSettings: [
      "crm.fieldMappings",
      "crm.jobDefinitions",
      "jobs.dateAdjustment",
      "jobs.productLines",
      "jobs.leadSources",
    ],
    relatedArticles: ["pma-data-jobs-retainers", "pma-settings-automations"],
  },
  {
    id: "pma-settings-automations",
    category: "settings-reference",
    title: "Client settings: Automations & tolerances (Admin)",
    summary: "Tuning invoice, direct-cost, and CRM comparison windows, tolerances, stale-date rolling, and discrepancy rules.",
    screens: ["settings:client:automation"],
    keywords: ["automations", "tolerances", "discrepancy", "stale push", "drafts", "retainer invoices"],
    adminOnly: true,
    sections: [
      {
        heading: "Invoice & expense automation",
        body: "Control how many months are compared, whether unmatched invoices try to match existing slots or create new jobs, default payment terms, stale-date rolling days, and whether draft invoices auto-match.",
      },
      {
        heading: "Discrepancy switches",
        body: "Each rule can be set to Include (auto-apply safe updates), Exclude (send to PMA Triage for human review), or Ignore (skip completely).",
      },
    ],
    relatedSettings: [
      "automation.inv.handlingMethod",
      "automation.inv.stalePushDays",
      "automation.inv.autoMatchDrafts",
      "automation.crm.pipelineAddJobsToConf",
    ],
    relatedArticles: ["pma-alerts-workflow"],
  },
  {
    id: "pma-settings-portal-and-global",
    category: "settings-reference",
    title: "Pulse portal features & Global settings (Admin)",
    summary: "Enabling client-facing Pulse Portal modules and propagating system-wide tax tables, lead sources, and default KPI rules.",
    screens: ["settings:client:pulse", "settings:global"],
    keywords: ["pulse portal", "features", "global settings", "tax tables", "propagation", "kpi defaults"],
    adminOnly: true,
    sections: [
      {
        heading: "Pulse portal features",
        body: "Toggle client-visible features per workspace, including the Cash menu, Budget & Variance views, Cashflow/Last-12-months charts, Trendlines, Bookings & pipeline analysis, and expandable table breakdowns.",
      },
      {
        heading: "Global settings & fleet propagation",
        body: "Maintain master UK payroll tax tables, standard lead sources, and default KPI thresholds, then optionally propagate updates across active client workspaces.",
      },
    ],
    relatedSettings: [
      "pulse.showCashMenu",
      "pulse.showBudget",
      "global.payrollTaxTables",
      "global.fleetPropagation",
    ],
    relatedArticles: ["pma-admin-db-and-system"],
  },

  // ── CONCEPTS & CALCULATIONS ─────────────────────────────────────────────────
  {
    id: "pma-concepts-revenue-gp-cos",
    category: "concepts",
    title: "Revenue vs. Income, Gross profit & Making up CoS",
    summary: "How Pulse models top-line recognition, delivery costs, uneven job splits, and Making up Cost of Sale targets.",
    screens: ["views", "budget", "expenses"],
    keywords: ["revenue", "income", "gross profit", "cost of sales", "making up cos", "spread", "uneven split"],
    adminOnly: false,
    sections: [
      {
        heading: "Revenue focus vs. Income focus",
        body: "In Revenue focus, Pulse reports gross client billings at the top line and deducts direct costs (contractors or pass-through expenses) to reach net income/gross profit. In Income focus, agencies report net fee income directly with zero pass-through costs.",
      },
      {
        heading: "Gross profit method & Making up Cost of Sale %",
        bullets: [
          "With the Gross profit method enabled, delivery salaries, direct costs, and delivery expenses sit inside Cost of Sales rather than Overheads.",
          "Making up Cost of Sale % ensures forecast months do not look artificially profitable due to unallocated future delivery capacity: if actual/scheduled delivery costs fall below your target % of revenue, Pulse adds the shortfall as a forecast cost.",
        ],
      },
      {
        heading: "Spreading & uneven splits",
        body: "Jobs normally spread revenue evenly across active months (or by active days), while uneven splits let you allocate exact monthly amounts to reflect milestone-heavy delivery.",
      },
    ],
    relatedSettings: ["customisation.makingUpCos"],
    relatedArticles: ["pma-concepts-vat-tax-profitshare"],
  },
  {
    id: "pma-concepts-vat-tax-profitshare",
    category: "concepts",
    title: "VAT, PAYE, Employment allowance & Profit share",
    summary: "How Pulse forecasts VAT cashflows, payroll tax liabilities, Employer NIC relief, and profit share accruals.",
    screens: ["taxes", "salaries", "cash"],
    keywords: ["vat", "accrual", "cash scheme", "paye", "employment allowance", "profit share"],
    adminOnly: false,
    sections: [
      {
        heading: "VAT & PAYE timing in Cashflow",
        body: "Output and input VAT accumulate across the client's VAT quarter cycle (on an Accrual or Cash basis) and fall due in the scheduled payment month. PAYE and Employer/Employee NIC liabilities schedule according to the monthly or quarterly PAYE cycle.",
      },
      {
        heading: "Employment allowance",
        body: "When eligible, Employer NIC forecast charges are offset against the annual Employment Allowance cap (resetting each April UK tax year).",
      },
      {
        heading: "Profit share accrual vs. payment",
        body: "If configured, profit share accrues monthly in the P&L based on pre-profit-share operating profit, while cash only leaves the bank in the designated post-year-end payment month.",
      },
    ],
    relatedArticles: ["pma-data-cash-taxes", "pma-data-salaries-commissions"],
  },

  // ── ADMIN TOOLS & DIAGNOSTICS ───────────────────────────────────────────────
  {
    id: "pma-admin-crosscheck",
    category: "admin-tools",
    title: "Tools > Cross-check (Admin)",
    summary: "Verifying monthly P&L, cash, debtors, creditors, and VAT totals between Pulse and the accounting platform.",
    screens: ["crosscheck"],
    keywords: ["tools", "cross-check", "crosscheck", "reconciliation", "xero", "quickbooks", "admin"],
    adminOnly: true,
    sections: [
      {
        heading: "What Cross-check validates",
        body: "Runs side-by-side comparisons of Revenue, Cost of Sales, Overheads, Net Profit, Bank Cash, Trade Debtors, Trade Creditors, and VAT balances against the live accounting API for any month.",
      },
    ],
    relatedArticles: ["pma-admin-client-tasks", "pma-admin-db-and-system", "pma-eom-cashflow-recon"],
  },
  {
    id: "pma-admin-client-tasks",
    category: "admin-tools",
    title: "Tools > Client-specific tasks (Admin)",
    summary: "Guided admin workflows for bespoke client spreadsheets, monthly close routines, and partner reporting.",
    screens: ["clientTasks"],
    keywords: ["tools", "client-specific tasks", "beyond the blueprint", "btb", "bd fees", "dashnos", "win fees", "admin"],
    adminOnly: true,
    sections: [
      {
        heading: "Beyond the Blueprint workflow",
        body: "Provides a step-by-step review and approval process for Beyond the Blueprint monthly close tasks, BD fees reconciliation against Xero, partner win fee accruals, potential month-end invoice summaries, and active conversation count syncing.",
      },
    ],
    relatedArticles: ["pma-admin-crosscheck", "pma-admin-db-and-system"],
  },
  {
    id: "pma-admin-db-and-system",
    category: "admin-tools",
    title: "DB inspector, System settings & Alert pipeline (Admin)",
    summary: "Using the DB view, monitoring alert sweep health, managing AI precompute caps, and reviewing the security audit log.",
    screens: ["db", "settings:system"],
    keywords: ["db", "database", "system settings", "claude", "sweeps", "security log", "diagnostic"],
    adminOnly: true,
    sections: [
      {
        heading: "System settings & sweeps",
        body: "Manage the Client registry, User permissions, automated flag sweep frequency, Claude precompute rate limits, and per-client Triage diagnostics.",
      },
      {
        heading: "DB view",
        body: "Provides administrators with read/inspection access to underlying relational workspace records when investigating data parity or sync edge cases.",
      },
    ],
    relatedSettings: ["system.alertSweeps", "system.claudeUsageLimits", "system.securityLog", "system.triageDiagnostic"],
    relatedArticles: ["pma-admin-crosscheck"],
  },
];

// Build fast lookup maps (prototype-safe)
const SETTING_HELP_MAP = new Map(Object.entries(PMA_SETTING_HELP));
const ARTICLE_MAP = new Map(PMA_HELP_ARTICLES.map((a) => [a.id, a]));
const CATEGORY_MAP = new Map(PMA_HELP_CATEGORIES.map((c) => [c.id, c]));

const EOM_SUBVIEW_LABELS = new Map([
  ["overview", "EoM overview"],
  ["payroll", "Payroll import"],
  ["time", "Time import"],
  ["cash", "Cash balances"],
  ["cashflow_recon", "Cashflow recon"],
  ["push_outgoings", "Push outgoings"],
  ["revenue_check", "Revenue check"],
  ["reporting", "Reporting"],
]);

const SETTINGS_SECTION_LABELS = new Map([
  ["main", "Main"],
  ["customisation", "Customisation"],
  ["accounting", "Accounting"],
  ["crm", "CRM"],
  ["jobs", "Jobs"],
  ["automation", "Automations"],
  ["pulse", "Pulse portal"],
]);

const NAV_LABELS = new Map([
  ["home", "Home"],
  ["alerts", "Alerts"],
  ["notes", "Client notes"],
  ["jobs", "Jobs"],
  ["outgoings", "Contractors"],
  ["passthrough", "Pass-through costs"],
  ["invoices", "Invoices"],
  ["retainers", "Retainers"],
  ["salaries", "Salaries"],
  ["commissions", "Commissions"],
  ["expenses", "Expenses"],
  ["nbtofind", "New business to find"],
  ["budget", "Budget"],
  ["cash", "Cash"],
  ["taxes", "Taxes"],
  ["vat", "Taxes"],
  ["year0", "Year 0"],
  ["views", "Client views"],
  ["tools", "EoM"],
  ["integrations", "Integrations"],
  ["setup", "Setup"],
  ["activity", "Activity"],
  ["appLog", "Activity"],
  ["settings", "Settings"],
  ["crosscheck", "Cross-check"],
  ["clientTasks", "Client-specific tasks"],
  ["db", "DB"],
  ["help", "Help centre"],
]);

export function resolvePmaContextKeys({
  activeNav = "home",
  alertsTab = "alerts",
  activeViewTab = "fyPerformance",
  eomSubView = "overview",
  settingsMode = "client",
  settingsSection = "main",
  setupEditingProcess = false,
} = {}) {
  const nav = activeNav === "vat" ? "taxes" : String(activeNav || "home");
  const keys = [];

  if (nav === "alerts") {
    if (alertsTab && alertsTab !== "alerts") keys.push(`alerts:${alertsTab}`);
    keys.push("alerts");
  } else if (nav === "tools") {
    if (eomSubView) keys.push(`tools:${eomSubView}`);
    keys.push("tools");
  } else if (nav === "setup") {
    if (setupEditingProcess) keys.push("setup:edit-process");
    keys.push("setup");
  } else if (nav === "settings") {
    if (settingsMode === "global") {
      keys.push("settings:global");
    } else if (settingsMode === "system" || settingsMode === "notifications") {
      keys.push("settings:system");
    } else {
      if (settingsSection) keys.push(`settings:client:${settingsSection}`);
      keys.push("settings:client", "settings");
    }
  } else if (nav === "views") {
    if (activeViewTab) keys.push(`views:${activeViewTab}`);
    keys.push("views");
  } else {
    keys.push(nav);
  }

  return keys;
}

export function getPmaContextLabel({
  activeNav = "home",
  alertsTab = "alerts",
  eomSubView = "overview",
  settingsMode = "client",
  settingsSection = "main",
} = {}) {
  const nav = activeNav === "vat" ? "taxes" : String(activeNav || "home");
  if (nav === "alerts") {
    if (alertsTab === "overdue") return "Alerts · Overdue invoices";
    if (alertsTab === "stale") return "Alerts · Stale pipeline";
    if (alertsTab === "snoozed") return "Alerts · Snoozed";
    if (alertsTab === "actioned") return "Alerts · Actioned";
    if (alertsTab === "ignored") return "Alerts · Ignored";
    return "Alerts";
  }
  if (nav === "tools") {
    return EOM_SUBVIEW_LABELS.get(eomSubView) || "EoM";
  }
  if (nav === "settings") {
    if (settingsMode === "global") return "Global settings";
    if (settingsMode === "system") return "System settings";
    if (settingsMode === "notifications") return "Notifications";
    const secLabel = SETTINGS_SECTION_LABELS.get(settingsSection);
    return secLabel ? `Client settings · ${secLabel}` : "Client settings";
  }
  return NAV_LABELS.get(nav) || "PMA";
}

export function getPmaVisibleCategories({ isAdmin = false } = {}) {
  return PMA_HELP_CATEGORIES.filter((cat) => isAdmin || !cat.adminOnly);
}

export function getPmaVisibleArticles({ isAdmin = false } = {}) {
  return PMA_HELP_ARTICLES.filter((art) => isAdmin || !art.adminOnly);
}

export function getPmaArticleById(articleId, { isAdmin = false } = {}) {
  if (!articleId || typeof articleId !== "string") return null;
  const art = ARTICLE_MAP.get(articleId);
  if (!art) return null;
  if (!isAdmin && art.adminOnly) return null;
  return art;
}

export function getPmaCategoryById(categoryId, { isAdmin = false } = {}) {
  if (!categoryId || typeof categoryId !== "string") return null;
  const cat = CATEGORY_MAP.get(categoryId);
  if (!cat) return null;
  if (!isAdmin && cat.adminOnly) return null;
  return cat;
}

export function getPmaContextualArticles(context = {}, { isAdmin = false } = {}) {
  const ctxKeys = resolvePmaContextKeys(context);
  const visible = getPmaVisibleArticles({ isAdmin });
  const matched = [];
  const seen = new Set();

  for (const key of ctxKeys) {
    for (const art of visible) {
      if (seen.has(art.id)) continue;
      if (Array.isArray(art.screens) && art.screens.includes(key)) {
        seen.add(art.id);
        matched.push(art);
      }
    }
  }

  if (matched.length === 0) {
    const fallback = getPmaArticleById("pma-overview", { isAdmin });
    if (fallback) matched.push(fallback);
  }
  return matched;
}

export function getPmaSettingHelp(helpKey, { isAdmin = false } = {}) {
  if (!helpKey || typeof helpKey !== "string") return null;
  const item = SETTING_HELP_MAP.get(helpKey);
  if (!item) return null;
  if (!isAdmin && item.adminOnly) return null;
  return { key: helpKey, ...item };
}

export function getPmaVisibleSettings({ isAdmin = false } = {}) {
  const out = [];
  for (const [key, item] of SETTING_HELP_MAP.entries()) {
    if (!isAdmin && item.adminOnly) continue;
    if (!item.settingId) continue;
    out.push({ key, ...item });
  }
  return out;
}

export function searchPmaHelp(query, { isAdmin = false } = {}) {
  const tokens = String(query || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) {
    return { articles: [], settings: [] };
  }

  const articles = getPmaVisibleArticles({ isAdmin }).filter((art) => {
    const textParts = [
      art.title,
      art.summary,
      ...(art.keywords || []),
      ...((art.sections || []).flatMap((s) => [s.heading, s.body, ...(s.bullets || [])])),
    ];
    const haystack = textParts.filter(Boolean).join(" ").toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });

  const settings = getPmaVisibleSettings({ isAdmin }).filter((st) => {
    const textParts = [
      st.title,
      st.summary,
      st.details,
      st.sectionLabel,
      st.group,
      ...((st.options || []).flatMap((o) => [o.label, o.description])),
    ];
    const haystack = textParts.filter(Boolean).join(" ").toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });

  return { articles, settings };
}
