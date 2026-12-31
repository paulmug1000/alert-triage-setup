/**
 * Sandbox simulator for Admin-gated end-to-end testing of self-serve onboarding
 * without real Xero, QuickBooks, or CRM credentials.
 *
 * Security invariant: Every mutation requires `clients.metadata.isSandboxTest === true`
 * and `clients.metadata.selfServeEdition === true`. Never reachable by public users.
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { loadTenantKeyInfo, upsertTenantKeyInfo, computeDerivedKeyInfoFields, invalidateTenantKeyInfoCache } from "./tenantKeyInfoService.js";
import { calculateCurrentFinancialYearStart, formatDMmmyy } from "./accountingSuggestionsService.js";
import { saveClientSettings } from "./clientSettingsService.js";
import { detectContractorCoaAccounts } from "./selfServeContractorClassifier.js";
import { createInitialRetainerJobs, createInitialProjectJobs } from "./initialInvoicesService.js";
import { recalculateClientPureRelational } from "./calcEngine/pureRelationalCalcEngine.js";
import { invalidateAllClientsRedisKeys, invalidatePmaClientCache } from "./cacheService.js";
import { invalidatePortalLiveGateCache } from "./setupService.js";
import { loadTenantConnectorConfig, patchTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { invalidateClientRelationalMasterCache } from "./relationalMasterService.js";
import { invalidateSheetContextCache } from "./masterEngineCore.js";
import { deleteIntegrationTokens } from "./vaultService.js";
import { recordUserRevokedAt } from "./sessionRevocationStore.js";
import { deleteUserPasswordCredentials } from "./passwordAuthService.js";
import { revokeAllUserMobileDeviceSessions } from "./mobileAuthService.js";
import { clearAllClientsMemoryCache } from "./workspaces.js";
import { clearSsrClientsMemoryCache } from "./ssrSession.js";
import { invalidateUsersCache, getAllUsers, getCanonicalAcSheetId } from "./userPermissions.js";
import { redisClient } from "./redisClient.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/onboardingSandboxSimulatorService.js must never run in browser code.");
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LONG_MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export const SANDBOX_ACCOUNTING_PRESETS = Object.freeze([
  {
    id: "clean_uk_agency",
    label: "Clean UK agency (happy path)",
    description: "GBP, Apr–Mar FY, Accrual VAT, clear Freelancers & Salaries accounts, 4 retainers, 10 projects.",
  },
  {
    id: "multi_org_xero",
    label: "Multi-organisation Xero login",
    description: "Presents 3 Xero organisations to test the inline organisation picker before import.",
  },
  {
    id: "vague_coa",
    label: "Vague cost of sales accounts",
    description: "Uses ambiguous account names ('Direct Delivery Costs', 'External Partners') to test Tier 2 refinement.",
  },
  {
    id: "flat_rate_vat",
    label: "Unsupported Flat Rate VAT blocker",
    description: "Triggers the friendly preflight stop screen for UK Flat Rate VAT schemes.",
  },
  {
    id: "usd_currency",
    label: "Unsupported USD currency blocker",
    description: "Triggers the friendly preflight stop screen for non-GBP accounting organisations.",
  },
]);

export const SANDBOX_CRM_PRESETS = Object.freeze([
  {
    id: "crm_happy_path",
    label: "Standard CRM pipeline",
    description: "18 agency opportunities with Discovery, Proposal Sent, Verbal Commit, Closed Won, and Closed Lost stages.",
  },
  {
    id: "crm_monday_boards",
    label: "Monday.com multi-board picker",
    description: "Offers 3 simulated Monday.com boards before importing pipeline deals.",
  },
  {
    id: "crm_clickup_views",
    label: "ClickUp multi-view picker",
    description: "Offers 2 simulated ClickUp views before importing pipeline deals.",
  },
]);

export const SANDBOX_MULTI_ORGS = Object.freeze([
  { tenantId: "11111111-1111-4111-8111-111111111111", tenantName: "HoldCo Ventures Ltd" },
  { tenantId: "22222222-2222-4222-8222-222222222222", tenantName: "Northbridge Creative Studio Ltd" },
  { tenantId: "33333333-3333-4333-8333-333333333333", tenantName: "Dormant Shelf Ltd" },
]);

export const SANDBOX_MONDAY_BOARDS = Object.freeze([
  { id: "9001001", name: "Sales Pipeline 2026" },
  { id: "9001002", name: "Client Delivery Tracker" },
  { id: "9001003", name: "HR Onboarding" },
]);

export const SANDBOX_CLICKUP_VIEWS = Object.freeze([
  { id: "cu-view-sales-1", name: "Commercial — New Business Pipeline" },
  { id: "cu-view-ops-2", name: "Operations — Active Sprints" },
]);

function createHttpError_(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

export function assertWorkspaceIsSandboxTest(clientRow) {
  const meta = clientRow?.metadata && typeof clientRow.metadata === "object" ? clientRow.metadata : {};
  if (meta.selfServeEdition !== true || meta.isSandboxTest !== true) {
    throw createHttpError_("Sandbox simulation is strictly restricted to sandbox test workspaces.", 403);
  }
}

function buildIsoMonthStr_(dateObj) {
  return `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, "0")}`;
}

function formatYmd_(dateObj) {
  return `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, "0")}-${String(dateObj.getDate()).padStart(2, "0")}`;
}

function formatDmy_(dateObj) {
  return `${dateObj.getDate()}-${SHORT_MONTHS[dateObj.getMonth()]}-${String(dateObj.getFullYear()).slice(-2)}`;
}

function buildSandboxChartOfAccounts_(preset) {
  if (preset === "vague_coa") {
    return [
      { code: "200", name: "Client Receipts", accountType: "OTHER" },
      { code: "210", name: "Project Recoveries", accountType: "OTHER" },
      { code: "305", name: "Direct Delivery Costs", accountType: "DIRECTCOSTS" },
      { code: "315", name: "External Partners", accountType: "DIRECTCOSTS" },
      { code: "400", name: "Salaries & Wages", accountType: "EXPENSE" },
      { code: "401", name: "Employers NI", accountType: "EXPENSE" },
      { code: "402", name: "Staff Pension Costs", accountType: "EXPENSE" },
      { code: "405", name: "Directors' Remuneration", accountType: "EXPENSE" },
      { code: "410", name: "Hosting & Software", accountType: "EXPENSE" },
      { code: "420", name: "Rent & Rates", accountType: "EXPENSE" },
      { code: "430", name: "Marketing", accountType: "EXPENSE" },
      { code: "440", name: "Accountancy Fees", accountType: "EXPENSE" },
      { code: "450", name: "Depreciation", accountType: "EXPENSE" },
      { code: "500", name: "Corporation Tax", accountType: "EXPENSE" },
    ];
  }
  return [
    { code: "200", name: "Sales", accountType: "REVENUE" },
    { code: "210", name: "Retainer Fees", accountType: "REVENUE" },
    { code: "310", name: "Freelancers & Subcontractors", accountType: "DIRECTCOSTS" },
    { code: "320", name: "Hosting & Software", accountType: "DIRECTCOSTS" },
    { code: "400", name: "Salaries & Wages", accountType: "EXPENSE" },
    { code: "401", name: "Employers NI", accountType: "EXPENSE" },
    { code: "402", name: "Staff Pension Costs", accountType: "EXPENSE" },
    { code: "405", name: "Directors' Remuneration", accountType: "EXPENSE" },
    { code: "420", name: "Rent & Rates", accountType: "EXPENSE" },
    { code: "430", name: "Marketing & Events", accountType: "EXPENSE" },
    { code: "440", name: "Accountancy Fees", accountType: "EXPENSE" },
    { code: "450", name: "Depreciation", accountType: "EXPENSE" },
    { code: "500", name: "Corporation Tax", accountType: "EXPENSE" },
  ];
}

export function buildSandboxAccountingFixtures(preset = "clean_uk_agency") {
  const fyStartDate = calculateCurrentFinancialYearStart(3);
  const fyStartFormatted = formatDMmmyy(fyStartDate);
  const coa = buildSandboxChartOfAccounts_(preset);
  const labels = coa.map((a) => `${a.code} - ${a.name}`);
  const contractorRes = detectContractorCoaAccounts(coa, labels);

  const isFlatRate = preset === "flat_rate_vat";
  const isUsd = preset === "usd_currency";
  const currency = isUsd ? "USD" : "GBP";
  const vatScheme = isFlatRate ? "FLATRATE" : "Accrual";

  // Build 4 recurring monthly retainers & 10 recent project invoices relative to today
  const now = new Date();
  const baseMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const retainers = [
    { client: "Northbridge Health", detail: "Digital growth", amount: 6500 },
    { client: "Kestrel FinTech", detail: "Brand & creative", amount: 5000 },
    { client: "Alder & Finch", detail: "Product design", amount: 8200 },
    { client: "Beacon Energy", detail: "Content & SEO", amount: 4000 },
  ].map((r, idx) => {
    const startDt = new Date(baseMonth.getFullYear(), baseMonth.getMonth() - 5, 1);
    const matchedInvoices = [];
    for (let m = 0; m < 6; m++) {
      const sendDt = new Date(startDt.getFullYear(), startDt.getMonth() + m, 25);
      const dueDt = new Date(sendDt.getFullYear(), sendDt.getMonth(), sendDt.getDate() + 30);
      const invNo = `INV-${1100 + idx * 20 + m}`;
      matchedInvoices.push({
        invoiceNo: invNo,
        formattedInvoiceNo: invNo,
        sendDateIso: formatYmd_(sendDt),
        sendDateFormatted: formatDmy_(sendDt),
        dueDateIso: formatYmd_(dueDt),
        subTotal: r.amount,
        vat: Math.round(r.amount * 0.2),
        total: Math.round(r.amount * 1.2),
        status: m < 5 ? "Paid" : "Sent",
        reference: `${r.detail} retainer`,
        description: `${r.detail} retainer`,
      });
    }
    return {
      id: `sbx-ret-${idx + 1}`,
      client: r.client,
      jobName: `${r.detail} retainer (${SHORT_MONTHS[startDt.getMonth()]} ${String(startDt.getFullYear()).slice(-2)}-)`,
      monthlyRevenue: r.amount,
      periodMonths: 1,
      startDateIso: formatYmd_(startDt),
      startDateFormatted: formatDmy_(startDt),
      vatApplicable: "Yes",
      matchedInvoices,
    };
  });

  const projectInvoices = [
    { client: "Harbourview Estates", desc: "Website redesign", amount: 18500, offsetM: -2 },
    { client: "Solstice Pharma", desc: "Campaign launch", amount: 14200, offsetM: -2 },
    { client: "Meridian Logistics", desc: "UX discovery sprint", amount: 9600, offsetM: -1 },
    { client: "Vanguard Mobility", desc: "Brand identity refresh", amount: 22000, offsetM: -1 },
    { client: "Cromwell Legal", desc: "Design system audit", amount: 7500, offsetM: -1 },
    { client: "Loomis Foods", desc: "Packaging artwork", amount: 11800, offsetM: 0 },
    { client: "Brightleaf Education", desc: "Portal prototype", amount: 16000, offsetM: 0 },
    { client: "Thames Valley Water", desc: "Annual report design", amount: 8900, offsetM: 0 },
    { client: "Apex Robotics", desc: "Product launch film", amount: 24500, offsetM: 0 },
    { client: "Silverline Media", desc: "Analytics setup", amount: 6200, offsetM: 0 },
  ].map((p, idx) => {
    const sendDt = new Date(baseMonth.getFullYear(), baseMonth.getMonth() + p.offsetM, 12);
    const dueDt = new Date(sendDt.getFullYear(), sendDt.getMonth(), sendDt.getDate() + 30);
    const invNo = `INV-${2001 + idx}`;
    return {
      invoiceNo: invNo,
      formattedInvoiceNo: invNo,
      client: p.client,
      jobName: p.desc,
      description: p.desc,
      reference: p.desc,
      sendDateIso: formatYmd_(sendDt),
      sendDateFormatted: formatDmy_(sendDt),
      dueDateIso: formatYmd_(dueDt),
      startDateIso: formatYmd_(new Date(sendDt.getFullYear(), sendDt.getMonth(), 1)),
      endDateIso: formatYmd_(new Date(sendDt.getFullYear(), sendDt.getMonth() + 1, 0)),
      subTotal: p.amount,
      vat: Math.round(p.amount * 0.2),
      total: Math.round(p.amount * 1.2),
      status: p.offsetM < -1 ? "Paid" : "Sent",
      vatApplicable: "Yes",
    };
  });

  // 24 months of P&L lines (prior 12m + current 12m)
  const employees = [
    { name: "Alex Turner", role: "Managing Director", annualSalary: 60000, deliveryPct: 0, isDirector: true },
    { name: "Priya Patel", role: "Design Director", annualSalary: 58000, deliveryPct: 0, isDirector: true },
    { name: "Sam Carter", role: "Lead Developer", annualSalary: 56000, deliveryPct: 100, isDirector: false },
    { name: "Maya Lin", role: "Senior Designer", annualSalary: 48000, deliveryPct: 100, isDirector: false },
    { name: "Jordan Reed", role: "Account Manager", annualSalary: 42000, deliveryPct: 100, isDirector: false },
    { name: "Elena Novak", role: "Frontend Engineer", annualSalary: 45000, deliveryPct: 100, isDirector: false },
  ];

  const contractors = [
    { name: "Hannah Brooks Design", monthly: 2400 },
    { name: "Ollie Grant Dev", monthly: 3200 },
    { name: "Nadia Khan Copy", monthly: 1400 },
    { name: "Tomasz Kowalski Motion", monthly: 1850 },
  ];

  const expenses = [
    { name: "Hosting & Software", monthly: 1650 },
    { name: "Rent & Rates", monthly: 2800 },
    { name: "Marketing & Events", monthly: 1200 },
    { name: "Accountancy Fees", monthly: 550 },
  ];

  return {
    preset,
    fyStartDate,
    fyStartFormatted,
    currency,
    vatScheme,
    vatQuarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    payeCycle: "Monthly",
    coa,
    coaLabels: labels,
    contractorDetection: contractorRes,
    retainers,
    projectInvoices,
    employees,
    contractors,
    expenses,
  };
}

/**
 * Seeds a sandbox workspace's accounting data directly into PostgreSQL so Pulse's
 * real relational calculation engine computes live P&L, Budget, Jobs, Salaries & Outgoings.
 */
export async function applySandboxAccountingFixtures({
  clientRow,
  preset = "clean_uk_agency",
  manualRevenueAccounts = [],
}) {
  assertWorkspaceIsSandboxTest(clientRow);
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");

  const fx = buildSandboxAccountingFixtures(preset);
  if (fx.vatScheme === "FLATRATE") {
    return {
      ok: false,
      blockedCode: "UNSUPPORTED_FLAT_RATE_VAT",
      message: "Flat Rate VAT scheme detected in the connected organisation. Pulse currently supports Cash and Accrual VAT schemes only.",
      fixtures: fx,
    };
  }
  if (fx.currency !== "GBP") {
    return {
      ok: false,
      blockedCode: "UNSUPPORTED_CURRENCY",
      message: `Primary currency "${fx.currency}" detected. Early access self-serve onboarding supports UK businesses reporting in GBP.`,
      fixtures: fx,
    };
  }

  const clientId = clientRow.id;
  const clientName = clientRow.client_name;
  const masterSheetId = clientRow.master_sheet_id || `sb-master-${clientRow.normalized_key}`;

  const cleanManualRev = Array.isArray(manualRevenueAccounts)
    ? manualRevenueAccounts.map((v) => String(v || "").trim()).filter(Boolean)
    : [];
  if (preset === "vague_coa" && cleanManualRev.length === 0) {
    await upsertTenantKeyInfo(
      { clientId, clientName, normalizedKey: clientRow.normalized_key },
      {
        chart_of_accounts: fx.coaLabels,
        pl_categories: fx.coaLabels,
        updated_at: new Date().toISOString(),
      },
      { supabase: sb }
    );
    return {
      ok: false,
      blockedCode: "REVENUE_CATEGORY_REQUIRED",
      candidateAccounts: fx.coaLabels,
      message: "We could not automatically identify which account(s) represent your sales revenue. Please select them below to continue.",
      fixtures: fx,
    };
  }

  // 1. Update KeyInfo settings + contractor categories + CoA
  const derived = computeDerivedKeyInfoFields({
    fy_start_date: fx.fyStartFormatted,
    vat_quarters: fx.vatQuarters,
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
  });

  const nonDirectorStaff = fx.coaLabels.filter((l) => /salaries|employers ni|pension/i.test(l));
  const directorLines = fx.coaLabels.filter((l) => /director/i.test(l));
  const revenueLines =
    cleanManualRev.length > 0
      ? cleanManualRev
      : fx.coaLabels.filter((l) => /sales|retainer fees/i.test(l));
  const corpTaxLines = fx.coaLabels.filter((l) => /corporation tax/i.test(l));
  const depreciationLines = fx.coaLabels.filter((l) => /depreciation/i.test(l));
  const otherCosLines =
    preset === "vague_coa"
      ? fx.coaLabels.filter((l) => /direct delivery|external partners/i.test(l))
      : fx.coaLabels.filter((l) => /hosting/i.test(l) && /^320/.test(l));

  const existingTki = await loadTenantKeyInfo(clientId, { supabase: sb, includeConnectorState: false }).catch(() => null);
  const existingAutoCfg =
    existingTki?.automation_config && typeof existingTki.automation_config === "object"
      ? existingTki.automation_config
      : {};

  await upsertTenantKeyInfo(
    { clientId, clientName, normalizedKey: clientRow.normalized_key },
    {
      fy_start_date: fx.fyStartFormatted,
      accounting_tool: clientRow.metadata?.accountingTool || "Xero",
      primary_currency: "GBP",
      currency_symbol: "£",
      vat_quarters: fx.vatQuarters,
      vat_payment_months: derived.vat_payment_months || "Feb, May, Aug, Nov, Feb",
      vat_payment_scheme: "Accrual",
      vat_rate: 0.2,
      paye_cycle: "Monthly",
      revenue_or_income_mode: "Revenue",
      direct_costs_mode: "Contractors",
      corp_tax_deadline: derived.corp_tax_deadline || "",
      chart_of_accounts: fx.coaLabels,
      pl_categories: fx.coaLabels,
      contractor_categories: fx.contractorDetection.matchedAccounts,
      accounting_category_mappings: {
        revenue: revenueLines,
        cosStaffCosts: [...nonDirectorStaff, ...fx.contractorDetection.matchedAccounts],
        nonCosStaffCosts: directorLines,
        corporationTax: corpTaxLines,
        depreciation: depreciationLines,
        otherCostOfSale: otherCosLines,
        nonOperatingIncome: [],
        nonOperatingExpenses: [],
        ignore: [],
      },
      automation_config: {
        ...existingAutoCfg,
        frequencies: { invoices: "", crm: "", expenses: "" },
      },
      portal_feature_flags: {
        ...(existingTki?.portal_feature_flags && typeof existingTki.portal_feature_flags === "object"
          ? existingTki.portal_feature_flags
          : {}),
        showCashMenu: "No",
        showTaxes: "No",
        showBudget: "No",
        showCashflowChart: "No",
      },
      start_month_pattern: {
        fyStartPatternA: derived.e2 ?? null,
        fyStartPatternB: derived.f2 ?? null,
        vatPatternA: derived.e6 ?? null,
        ...(derived.f6 !== null && derived.f6 !== undefined ? { vatPatternB: derived.f6 } : {}),
      },
      updated_at: new Date().toISOString(),
    },
    { supabase: sb }
  );

  // 2. Seed 12 months of prior P&L lines (`Year0`) + current FY P&L lines (`Live`) idempotently
  const now = new Date();
  const plRows = [];
  const baseRev = 62000;
  for (let i = -12; i < 0; i++) {
    const dt = new Date(fx.fyStartDate.getFullYear(), fx.fyStartDate.getMonth() + i, 1);
    const ym = buildIsoMonthStr_(dt);
    const monthDate = `${ym}-01`;
    const seasonal = 1 + (Math.sin((i + 12) * 0.7) * 0.08);
    const entries = [
      { acct: revenueLines[0] || "200 - Sales", sec: "Income", net: Math.round(baseRev * 0.62 * seasonal) },
      { acct: revenueLines[1] || revenueLines[0] || "210 - Retainer Fees", sec: "Income", net: 23700 },
      { acct: preset === "vague_coa" ? "305 - Direct Delivery Costs" : "310 - Freelancers & Subcontractors", sec: "Cost of Sales", net: Math.round(8850 * seasonal) },
      { acct: "400 - Salaries & Wages", sec: "Operating Expenses", net: 15917 },
      { acct: "401 - Employers NI", sec: "Operating Expenses", net: 1980 },
      { acct: "402 - Staff Pension Costs", sec: "Operating Expenses", net: 420 },
      { acct: "405 - Directors' Remuneration", sec: "Operating Expenses", net: 9833 },
      { acct: "420 - Rent & Rates", sec: "Operating Expenses", net: 2800 },
      { acct: "430 - Marketing & Events", sec: "Operating Expenses", net: 1200 },
      { acct: "440 - Accountancy Fees", sec: "Operating Expenses", net: 550 },
    ];
    entries.forEach((e, idx) => {
      plRows.push({
        client_id: clientId,
        client_name: clientName,
        source_tab: "Year0PLFromApp",
        source_record_key: `sbx-y0-${ym}-${idx}`,
        account_name: e.acct,
        section: e.sec,
        basis: "accrual",
        month_date: monthDate,
        net_amount: e.net,
        vat_amount: 0,
        row_kind: "account",
        sort_order: idx + 1,
        monthly_amounts: { [LONG_MONTHS[dt.getMonth()] + " " + dt.getFullYear()]: e.net },
      });
    });
  }
  const { error: delPlErr } = await sb
    .from("accounting_pl_lines")
    .delete()
    .eq("client_id", clientId)
    .like("source_record_key", "sbx-y0-%");
  if (delPlErr) console.warn("[sandbox] delete prior pl lines warning:", delPlErr.message);
  if (plRows.length > 0) {
    const { error: insPlErr } = await sb.from("accounting_pl_lines").insert(plRows);
    if (insPlErr) throw new Error(`Failed seeding sandbox P&L lines: ${insPlErr.message}`);
  }

  // 3. Seed Employees (Directors -> 0% delivery, non-director staff -> 100% delivery!)
  const { error: delEmpErr } = await sb.from("pulse_employees").delete().eq("client_id", clientId);
  if (delEmpErr) console.warn("[sandbox] delete employees warning:", delEmpErr.message);
  const empRows = fx.employees.map((e, idx) => ({
    client_id: clientId,
    client_name: clientName,
    employee_name: e.name,
    role_title: e.role,
    fte: 1,
    fte_salary: e.annualSalary,
    delivery_pct: e.isDirector ? 0 : 100,
    pension_pct: "3%",
    start_date: formatYmd_(new Date(fx.fyStartDate.getFullYear() - 1, fx.fyStartDate.getMonth(), 1)),
    metadata: { isDirector: Boolean(e.isDirector) },
    sort_order: idx + 1,
  }));
  const { error: empErr } = await sb.from("pulse_employees").insert(empRows);
  if (empErr) throw new Error(`Failed seeding sandbox employees: ${empErr.message}`);

  // 4. Seed Outgoing Items (Contractors & Expenses) across 12 months of current FY
  const fyMonthValues = (monthlyAmt) => {
    const out = {};
    for (let m = 0; m < 12; m++) {
      const dt = new Date(fx.fyStartDate.getFullYear(), fx.fyStartDate.getMonth() + m, 1);
      out[buildIsoMonthStr_(dt)] = monthlyAmt;
    }
    return out;
  };
  const { error: delOutErr } = await sb
    .from("pulse_outgoing_items")
    .delete()
    .eq("client_id", clientId)
    .in("section", ["contractor", "expense"]);
  if (delOutErr) console.warn("[sandbox] delete outgoings warning:", delOutErr.message);

  const outgoingRows = [
    ...fx.contractors.map((c, idx) => ({
      client_id: clientId,
      client_name: clientName,
      section: "contractor",
      row_type: "item",
      name: c.name,
      category_name: fx.contractorDetection.matchedAccounts[0] || "Freelancers & Subcontractors",
      vat_applicable: "Yes",
      delivery_pct: 100,
      monthly_amounts: fyMonthValues(c.monthly),
      monthly_ym_amounts: fyMonthValues(c.monthly),
      sort_order: idx + 1,
    })),
    ...fx.expenses.map((ex, idx) => ({
      client_id: clientId,
      client_name: clientName,
      section: "expense",
      row_type: "item",
      name: ex.name,
      category_name: ex.name,
      vat_applicable: ex.name !== "Accountancy Fees" ? "Yes" : "No",
      delivery_pct: 0,
      monthly_amounts: fyMonthValues(ex.monthly),
      monthly_ym_amounts: fyMonthValues(ex.monthly),
      sort_order: 20 + idx,
    })),
  ];
  const { error: outErr } = await sb.from("pulse_outgoing_items").insert(outgoingRows);
  if (outErr) throw new Error(`Failed seeding sandbox outgoings: ${outErr.message}`);

  // 5. Seed real Confirmed Retainers & Project Jobs through Pulse's own initialInvoicesService
  const retRes = await createInitialRetainerJobs({
    clientName,
    masterSheetId,
    retainers: fx.retainers,
  });
  const projRes = await createInitialProjectJobs({
    clientName,
    masterSheetId,
    invoices: fx.projectInvoices,
  });

  // 6. Recalculate real statements via pureRelationalCalcEngine (no budget items seeded for self-serve workspaces)
  invalidateTenantKeyInfoCache(clientName, clientId);
  await recalculateClientPureRelational({ clientId, clientName, persist: true });

  return {
    ok: true,
    summary: {
      fyStartDate: fx.fyStartFormatted,
      vatScheme: fx.vatScheme,
      payeCycle: fx.payeCycle,
      primaryCurrency: fx.currency,
      retainersCount: retRes.createdCount ?? fx.retainers.length,
      recentProjectsCount: projRes.createdCount ?? fx.projectInvoices.length,
      detectedEmployeesCount: fx.employees.length,
      contractorAccounts: fx.contractorDetection.matchedAccounts,
      ambiguousDirectCostAccounts: fx.contractorDetection.ambiguousDirectCostAccounts,
      contractorConfidence: fx.contractorDetection.confidence,
      directorExcludedFromCos: true,
      staffDefaultDeliveryPct: 100,
      simulatedAt: now.toISOString(),
    },
  };
}

/**
 * Seeds 18 realistic CRM deals into `crm_deals_raw` so the real `suggestCrmMappings`
 * and CRM setup workflow can be tested end-to-end without a live CRM.
 */
export async function seedSandboxCrmDeals({ clientRow, crmTool = "HubSpot", boardOrViewId = "" }) {
  assertWorkspaceIsSandboxTest(clientRow);
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");

  const clientId = clientRow.id;
  const clientName = clientRow.client_name;
  const now = new Date();
  const baseMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  const deals = [
    { client: "Verdant Sustainability", job: "Brand & web strategy", rev: 28000, stage: "Proposal Sent", prob: 60, offsetM: 1, endOffsetM: 3 },
    { client: "Lumen Architecture", job: "Portfolio website build", rev: 34000, stage: "Verbal Commit", prob: 85, offsetM: 1, endOffsetM: 4 },
    { client: "Hartwell Watches", job: "Q3 launch campaign", rev: 19500, stage: "Discovery", prob: 30, offsetM: 2, endOffsetM: 4 },
    { client: "Bramble & Co", job: "E-commerce optimisation", rev: 15000, stage: "Proposal Sent", prob: 50, offsetM: 1, endOffsetM: null },
    { client: "Portman BioTech", job: "Investor deck & narrative", rev: 12000, stage: "Verbal Commit", prob: 90, offsetM: 0, endOffsetM: 1 },
    { client: "Tideway Marine", job: "Digital rebrand", rev: 42000, stage: "Discovery", prob: 25, offsetM: 2, endOffsetM: 6 },
    { client: "Waverley Audio", job: "Product microsite", rev: 16500, stage: "Proposal Sent", prob: 55, offsetM: 1, endOffsetM: 3 },
    { client: "Finchley Ventures", job: "Design retainer pitch", rev: 6000, stage: "Verbal Commit", prob: 80, offsetM: 1, endOffsetM: 12 },
    { client: "Cotswold Living", job: "SEO & content roadmap", rev: 9000, stage: "Discovery", prob: 35, offsetM: 2, endOffsetM: null },
    { client: "Halcyon Cosmetics", job: "Packaging refresh", rev: 21000, stage: "Proposal Sent", prob: 65, offsetM: 1, endOffsetM: 3 },
    { client: "Marlow Outdoors", job: "Paid social creative", rev: 11500, stage: "Closed Won", prob: 100, offsetM: -1, endOffsetM: 1 },
    { client: "Compass East", job: "Annual strategy workshop", rev: 8500, stage: "Closed Won", prob: 100, offsetM: -1, endOffsetM: 0 },
    { client: "Beaker Brewing", job: "Taproom signage", rev: 7200, stage: "Closed Lost", prob: 0, offsetM: -1, endOffsetM: 0 },
    { client: "Tomahawk Properties", job: "Brochure microsite", rev: 13000, stage: "Closed Lost", prob: 0, offsetM: -2, endOffsetM: -1 },
    { client: "Saffron Hospitality", job: "Booking UX audit", rev: 10500, stage: "Discovery", prob: 40, offsetM: 2, endOffsetM: 3 },
    { client: "Oakwood Wealth", job: "Client portal refresh", rev: 26000, stage: "Proposal Sent", prob: 50, offsetM: 2, endOffsetM: 5 },
    { client: "Clearwater Cloud", job: "Developer docs redesign", rev: 17500, stage: "Verbal Commit", prob: 75, offsetM: 1, endOffsetM: 3 },
    { client: "Brightleaf Education", job: "Portal prototype", rev: 16000, stage: "Closed Won", prob: 100, offsetM: 0, endOffsetM: 1 },
  ];

  const { error: delErr } = await sb.from("crm_deals_raw").delete().eq("client_id", clientId);
  if (delErr) console.warn("[sandbox] delete crm_deals_raw warning:", delErr.message);

  const rawHeaders = [
    "Client", "Deal name", "Deal ID", "Amount", "Direct costs",
    "Start date", "End date", "Probability", "Deal stage", "Lead source",
  ];
  const rows = deals.map((d, idx) => {
    const startDt = new Date(baseMonth.getFullYear(), baseMonth.getMonth() + d.offsetM, 1);
    const endDt = d.endOffsetM !== null ? new Date(baseMonth.getFullYear(), baseMonth.getMonth() + d.endOffsetM, 28) : null;
    const extId = `SBX-DEAL-${100 + idx}`;
    const startYmd = formatYmd_(startDt);
    const endYmd = endDt ? formatYmd_(endDt) : "";
    const leadSource = idx % 2 === 0 ? "Referral" : "Inbound website";
    const dateAddedYmd = formatYmd_(now);
    const rawValues = [
      d.client,
      d.job,
      extId,
      String(d.rev),
      "0",
      startYmd,
      endYmd,
      String(d.prob),
      d.stage,
      leadSource,
    ];
    const crmListRow = [
      d.client,
      d.job,
      extId,
      d.rev,
      0,
      startYmd,
      endYmd,
      d.prob / 100,
      d.stage,
      "Project",
      leadSource,
      dateAddedYmd,
      "",
      "Yes",
      "",
    ];
    return {
      client_id: clientId,
      client_name: clientName,
      sheet_row_num: idx + 2,
      source_record_key: extId,
      external_id: extId,
      company_name: d.client,
      deal_name: d.job,
      project_code: extId,
      revenue: d.rev,
      direct_costs: 0,
      start_date: startYmd,
      end_date: endDt ? endYmd : null,
      likelihood: String(d.prob),
      status: d.stage,
      lead_source: leadSource,
      date_added: dateAddedYmd,
      sort_order: idx + 1,
      raw_row: rawValues,
      crm_list_row: crmListRow,
      raw_payload: Object.fromEntries(rawHeaders.map((h, i) => [h, rawValues[i]])),
    };
  });

  const { error: insErr } = await sb.from("crm_deals_raw").insert(rows);
  if (insErr) throw new Error(`Failed seeding sandbox CRM deals: ${insErr.message}`);

  const existingConnCfg = await loadTenantConnectorConfig({ clientId, clientName }, { supabase: sb }).catch(() => null);
  const existingCrmListCfg =
    existingConnCfg?.crm_list_config && typeof existingConnCfg.crm_list_config === "object"
      ? existingConnCfg.crm_list_config
      : { rowCount: 3, headerRows: [[], new Array(140).fill(""), new Array(140).fill("")], extraCells: [] };
  const nextHeaderRows = Array.isArray(existingCrmListCfg.headerRows)
    ? existingCrmListCfg.headerRows.map((r) => (Array.isArray(r) ? [...r] : []))
    : [[], [], []];
  while (nextHeaderRows.length < 3) nextHeaderRows.push([]);
  while (nextHeaderRows[1].length < 140) nextHeaderRows[1].push("");
  nextHeaderRows[1][0] = "Other";
  nextHeaderRows[1][3] = "Actual";
  nextHeaderRows[1][5] = "Actual";
  nextHeaderRows[1][6] = "Actual";
  nextHeaderRows[1][7] = "Divide by 100";
  nextHeaderRows[1][9] = "All project";
  nextHeaderRows[1][10] = "Actual";
  nextHeaderRows[1][12] = "Actual";
  const mappedHeaders13 = [
    "Client", "Deal name", "Deal ID", "Amount", "Direct costs",
    "Start date", "End date", "Probability", "Deal stage", "",
    "Lead source", "", "",
  ];
  mappedHeaders13.forEach((h, i) => {
    nextHeaderRows[1][27 + i] = h;
  });

  await patchTenantConnectorConfig(
    { clientId, clientName },
    {
      crm_raw_headers: rawHeaders,
      crm_list_config: {
        ...existingCrmListCfg,
        rowCount: Math.max(3, Number(existingCrmListCfg.rowCount) || 3),
        headerRows: nextHeaderRows,
      },
    },
    { supabase: sb, clientName }
  );

  const cleanMasterId = clientRow.master_sheet_id || `sb-master-${clientRow.normalized_key}`;
  await upsertTenantKeyInfo(
    { clientId, clientName, normalizedKey: clientRow.normalized_key },
    {
      crm_tool: crmTool,
      crm_drives: "Pipeline",
      crm_field_mappings: {
        client: { crmField: "Client", formatRule: "Other" },
        job: { crmField: "Deal name", formatRule: "" },
        projectCode: { crmField: "Deal ID", formatRule: "" },
        revenue: { crmField: "Amount", formatRule: "Actual" },
        directCosts: { crmField: "Direct costs", formatRule: "" },
        startDate: { crmField: "Start date", formatRule: "Actual" },
        endDate: { crmField: "End date", formatRule: "Actual" },
        likelihood: { crmField: "Probability", formatRule: "Divide by 100" },
        status: { crmField: "Deal stage", formatRule: "" },
        projectRetainer: { crmField: "", formatRule: "All project" },
        leadSource: { crmField: "Lead source", formatRule: "Actual" },
        dateAddedToPipeline: { crmField: "", formatRule: "" },
        productLine: { crmField: "", formatRule: "Actual" },
      },
      updated_at: new Date().toISOString(),
    },
    { supabase: sb }
  );
  await saveClientSettings({
    clientName,
    masterSheetId: cleanMasterId,
    settings: {
      crm: {
        toolInUse: crmTool,
        crmDrives: "Pipeline",
        ...(crmTool.toLowerCase().includes("monday") && boardOrViewId ? { mondayBoardId: boardOrViewId } : {}),
        ...(crmTool.toLowerCase().includes("clickup") && boardOrViewId ? { clickUpViewId: boardOrViewId } : {}),
      },
    },
  });

  // Ensure clients.metadata records simulated CRM connection
  const nextMeta = {
    ...(clientRow.metadata && typeof clientRow.metadata === "object" ? clientRow.metadata : {}),
    crmTool,
    crmDrives: "Pipeline",
    sandboxCrmConnected: true,
    sandboxCrmTool: crmTool,
    sandboxCrmBoardOrViewId: boardOrViewId || "",
  };
  const { error: metaErr } = await sb.from("clients").update({ metadata: nextMeta }).eq("id", clientId);
  if (metaErr) throw new Error(`Failed updating sandbox CRM metadata: ${metaErr.message}`);

  invalidateTenantKeyInfoCache(clientName, clientId);
  invalidateClientRelationalMasterCache(clientName);

  return {
    ok: true,
    seededCount: rows.length,
    detectedStages: ["Discovery", "Proposal Sent", "Verbal Commit", "Closed Won", "Closed Lost"],
    wonStatuses: ["Closed Won"],
    excludedStatuses: ["Closed Lost"],
    fieldMappings: {
      client: "Client",
      job: "Deal name",
      projectCode: "Deal ID",
      revenue: "Amount",
      directCosts: "Direct costs",
      startDate: "Start date",
      endDate: "End date",
      likelihood: "Probability",
      status: "Deal stage",
      leadSource: "Lead source",
    },
  };
}

/**
 * Safely deletes a self-serve test workspace (and optionally strips that workspace
 * from an owner's `assigned_clients` / deletes a synthetic `@sandbox.pulsedashboard.local` user).
 * Strictly refuses to delete any workspace unless `metadata.selfServeEdition === true` AND `metadata.isSandboxTest === true`.
 */
export async function resetAndDeleteSelfServeTestWorkspace({ clientId, removeTestOwnerIfEmpty = true }) {
  if (!isSupabaseConfigured()) throw new Error("Supabase is not configured.");
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin unavailable.");

  const { data: clientRow, error } = await sb
    .from("clients")
    .select("id, client_name, normalized_key, client_sheet_id, master_sheet_id, metadata")
    .eq("id", clientId)
    .maybeSingle();
  if (error || !clientRow) {
    throw new Error("Workspace not found.");
  }
  assertWorkspaceIsSandboxTest(clientRow);

  // Collect associated member and invited emails before deleting dependent rows
  const [{ data: memberships }, { data: invites }, { data: integrationRows }] = await Promise.all([
    sb.from("client_workspace_memberships").select("user_email").eq("client_id", clientId),
    sb.from("workspace_onboarding_invites").select("invited_email").eq("client_id", clientId),
    sb.from("tenant_integrations").select("tool").eq("client_id", clientId),
  ]);
  const memberEmailSet = new Set();
  for (const m of Array.isArray(memberships) ? memberships : []) {
    const e = String(m.user_email || "").toLowerCase().trim();
    if (e) memberEmailSet.add(e);
  }
  const inviteSandboxEmails = new Set();
  for (const inv of Array.isArray(invites) ? invites : []) {
    const e = String(inv.invited_email || "").toLowerCase().trim();
    if (e && e.endsWith("@sandbox.pulsedashboard.local")) {
      inviteSandboxEmails.add(e);
      memberEmailSet.add(e);
    }
  }
  const memberEmails = Array.from(memberEmailSet);

  // Purge Vault / Redis-cached integration tokens for every tool linked to this sandbox workspace
  const integrationTools = new Set(
    (Array.isArray(integrationRows) ? integrationRows : [])
      .map((r) => String(r.tool || "").trim().toLowerCase())
      .filter(Boolean)
  );
  if (clientRow.normalized_key && sb) {
    const { data: byKeyRows } = await sb
      .from("tenant_integrations")
      .select("tool")
      .eq("client_key", clientRow.normalized_key);
    for (const r of Array.isArray(byKeyRows) ? byKeyRows : []) {
      const t = String(r.tool || "").trim().toLowerCase();
      if (t) integrationTools.add(t);
    }
  }
  for (const tool of integrationTools) {
    await deleteIntegrationTokens({
      clientKey: clientRow.client_name,
      masterSheetId: clientRow.master_sheet_id || "",
      tool,
    }).catch((err) => {
      console.warn(`[sandboxReset] deleteIntegrationTokens(${tool}) warning:`, err?.message || err);
    });
  }

  // Clean up client_name-keyed dependent records
  for (const tbl of [
    "eom_cycles_and_tasks",
    "activity_logs",
    "alert_memory",
    "pma_tasks",
    "ai_usage_logs",
  ]) {
    if (!clientRow.client_name) continue;
    const { error: delNameErr } = await sb.from(tbl).delete().eq("client_name", clientRow.client_name);
    if (delNameErr) {
      console.warn(`[sandboxReset] ${tbl} delete note:`, delNameErr.message);
    }
  }

  // Clean up dependent records in safe order (clients ON DELETE CASCADE handles FKs in live Postgres)
  for (const tbl of [
    "tenant_integrations",
    "client_setup_state",
    "sync_schedules",
    "pulse_job_invoices",
    "pulse_job_expenses",
    "pulse_retainer_periods",
    "pulse_jobs",
    "pulse_retainer_series",
    "pulse_employees",
    "pulse_outgoing_items",
    "pulse_budget_items",
    "pulse_financial_statements",
    "pulse_vat_schedules",
    "pulse_cashflow_lines",
    "pulse_year0_lines",
    "pulse_job_monthly_rollups",
    "pulse_nb_to_find",
    "pulse_metric_series",
    "pulse_job_period_recognitions",
    "pulse_calc_dag_states",
    "pulse_discrepancies",
    "pulse_automation_logs",
    "pulse_execution_logs",
    "onboarding_ingestion_runs",
    "workspace_onboarding_invites",
    "client_workspace_memberships",
    "accounting_pl_lines",
    "crm_deals_raw",
    "tenant_key_info",
  ]) {
    const { error: delErr } = await sb.from(tbl).delete().eq("client_id", clientId);
    if (delErr) {
      console.warn(`[sandboxReset] ${tbl} delete note:`, delErr.message);
    }
  }

  const { error: delClientErr } = await sb.from("clients").delete().eq("id", clientId);
  if (delClientErr) {
    throw new Error(`Failed deleting test workspace: ${delClientErr.message}`);
  }

  // Remove workspace from assigned_clients of members; remove synthetic sandbox user if no workspaces left
  const allUsers = await getAllUsers(null, getCanonicalAcSheetId(), true).catch(() => []);
  for (const email of memberEmails) {
    const u = allUsers.find((usr) => usr.email === email);
    if (!u || u.role === "Admin") continue;
    const remaining = (Array.isArray(u.assignedClients) ? u.assignedClients : []).filter(
      (c) => String(c || "").trim().toLowerCase() !== String(clientRow.client_name || "").trim().toLowerCase()
    );
    const isSyntheticSandbox = email.endsWith("@sandbox.pulsedashboard.local");
    if (removeTestOwnerIfEmpty && remaining.length === 0 && isSyntheticSandbox) {
      await recordUserRevokedAt(email).catch(() => { });
      await deleteUserPasswordCredentials(email).catch(() => { });
      await revokeAllUserMobileDeviceSessions(email).catch(() => { });
      const { error: delUserErr } = await sb.from("users").delete().eq("email", email);
      if (delUserErr) console.warn("[sandboxReset] delete user warning:", delUserErr.message);
    } else if (!inviteSandboxEmails.has(email) || u) {
      const { error: updUserErr } = await sb
        .from("users")
        .update({ assigned_clients: remaining })
        .eq("email", email);
      if (updUserErr) console.warn("[sandboxReset] update user warning:", updUserErr.message);
    }
  }

  // Clear caches
  try {
    invalidatePortalLiveGateCache(clientRow.client_name);
    invalidateTenantKeyInfoCache(clientRow.client_name, clientId);
    invalidateSheetContextCache();
    invalidateClientRelationalMasterCache(clientRow.client_name);
    await invalidateUsersCache();
    clearAllClientsMemoryCache();
    clearSsrClientsMemoryCache();
    await invalidateAllClientsRedisKeys().catch(() => { });
    await invalidatePmaClientCache(
      clientRow.client_sheet_id || clientId,
      clientRow.master_sheet_id || "",
      ["all"]
    ).catch(() => { });
    if (redisClient?.isOpen) {
      await Promise.all([
        redisClient.del(`pulse:setup:${clientRow.normalized_key}`),
        redisClient.del(`pulse:setup:checklist:${clientRow.normalized_key}`),
      ]).catch(() => { });
    }
  } catch { }

  return {
    deleted: true,
    clientId,
    clientName: clientRow.client_name,
    cleanedUsers: memberEmails,
  };
}
