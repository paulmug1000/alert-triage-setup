import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";
import { evaluateUncappedRelationalProactiveAdditions } from "../../services/relationalAlertsService.js";
import {
  buildInvCompLeftRows,
  evaluateRelationalDirDomain,
  evaluateRelationalCrmDomain,
} from "../../services/relationalComparisonEngine.js";
import { buildClientTaxObligationPeriods } from "../../services/taxBillsService.js";
import { generateMonthSpan } from "../../services/splitHelper.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { SYSTEM_VERSION } from "../../config/version.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

const CLIENT_ID = "11111111-1111-4111-8111-111111111111";
const EMP_PINNED = "22222222-2222-4222-8222-222222222222";
const EMP_OVERFLOW_FC_ONLY = "33333333-3333-4333-8333-333333333333";
const EMP_OVERFLOW_ACTUAL = "44444444-4444-4444-8444-444444444444";
const EMP_OVERFLOW_FC_OVERRIDE = "55555555-5555-4555-8555-555555555555";

function readSource(relPath) { return readModuleFamilySource(ROOT, relPath); }

test("Cat167.1 (0A): masterEngineCore reads alerts_exec_mode with pre-0061 fallback", () => {
  const src = readSource("services/masterEngineCore.js");
  assert.match(src, /alerts_exec_mode,\s*metadata/);
  assert.match(src, /fallbackRes\s*=\s*await\s+supabase/);
  assert.match(src, /alerts_exec_mode:\s*row\.alerts_exec_mode\s*\|\|\s*null/);
  assert.match(src, /alertsExecMode:\s*String\(row\.alerts_exec_mode/);
});

test("Cat167.2 (0A): triageSweepService wires accounting_cross_check_drift and cron isolates alerts parity", async () => {
  const triageSrc = readSource("services/triageSweepService.js");
  assert.match(triageSrc, /checkAccountingCrossCheckDrift_/);
  const { getStandardProactiveSweepTypes } = await import("../../services/triageFlagSweepRunnerService.js");
  assert.ok(
    getStandardProactiveSweepTypes().includes("accounting_cross_check_drift"),
    "getStandardProactiveSweepTypes() must include accounting_cross_check_drift"
  );

  const cronSrc = readSource("pages/api/cron.js");
  assert.match(cronSrc, /onlyAlertsParity=true/);
  assert.match(cronSrc, /cron_housekeeping_fallback/);

  const proSrc = readSource("services/relationalProactiveService.js");
  assert.match(proSrc, /confirmedJobs:\s*includeJobs\s*\?\s*confJobs\s*:\s*\[\]/);
  assert.match(proSrc, /pipelineJobs:\s*includeJobs\s*\?\s*pipeJobs\s*:\s*\[\]/);

  const checksSrc = readSource("services/proactiveChecks.js");
  assert.match(checksSrc, /confirmedJobsByRow/);
});

test("Cat167.3 (0A): evaluateUncappedRelationalProactiveAdditions flags forecast-only overflow employees", async () => {
  const sb = createInMemorySupabase({
    pulse_employees: [
      {
        id: EMP_PINNED,
        client_id: CLIENT_ID,
        sheet_row_num: 10,
        employee_name: "Alice Pinned",
        role_title: "Director",
        monthly_ym_forecasts: { "2026-09:salary": 5000, "2026-09:er_nic": 500 },
        monthly_ym_overrides: { "2026-09:salary": 5000 },
        raw_scalars: {},
      },
      {
        id: EMP_OVERFLOW_FC_ONLY,
        client_id: CLIENT_ID,
        sheet_row_num: null,
        employee_name: "Bob Overflow",
        role_title: "Analyst",
        monthly_ym_forecasts: {
          "2026-09:salary": 3000,
          "2026-09:er_nic": 300,
          "2026-09:er_pension": 100,
        },
        monthly_ym_overrides: {},
        raw_scalars: {},
      },
      {
        id: EMP_OVERFLOW_ACTUAL,
        client_id: CLIENT_ID,
        sheet_row_num: 55,
        employee_name: "Carol Actual",
        role_title: "Designer",
        monthly_ym_forecasts: { "2026-09:salary": 2500 },
        monthly_ym_overrides: { "2026-09:salary": 2600 },
        raw_scalars: {},
      },
      {
        id: EMP_OVERFLOW_FC_OVERRIDE,
        client_id: CLIENT_ID,
        sheet_row_num: 60,
        employee_name: "Dan FcOverride",
        role_title: "Engineer",
        monthly_ym_forecasts: { "2026-09:salary": 4000 },
        monthly_ym_overrides: { "2026-09:salary": 4100 },
        raw_scalars: { _forecastOverrideMonths: { "2026-09": true } },
      },
    ],
  }, { strictSchema: true });

  const additions = await evaluateUncappedRelationalProactiveAdditions(sb, {
    clientId: CLIENT_ID,
    clientName: "Test Co",
    now: new Date("2026-10-20T12:00:00Z"),
  });

  const flaggedIds = additions.map((a) => a.employeeUuid).sort();
  assert.deepEqual(
    flaggedIds,
    [EMP_OVERFLOW_FC_ONLY, EMP_OVERFLOW_FC_OVERRIDE].sort(),
    "Should flag forecast-only overflow employee and _forecastOverrideMonths employee, not employee with real actuals"
  );
  const bob = additions.find((a) => a.employeeUuid === EMP_OVERFLOW_FC_ONLY);
  assert.equal(bob.beyondLegacyGridCap, true);
  assert.equal(bob.forecastEmployerCost, 3400);
  assert.equal(bob.monthKey, "2026-09");
  assert.equal(bob.metadata.employeeUuid, EMP_OVERFLOW_FC_ONLY);
  assert.equal(bob.metadata.periodYm, "2026-09");
});

test("Cat167.4 (0B): relationalComparisonEngine evaluates Inv/Dir/CRM left rows with empty Row 2 seed headers", () => {
  const tki = {
    fy_start_date: "2025-01-01",
    accounting_tool: "Xero",
  };
  const masterBundle = {
    tenantKeyInfo: tki,
    accountingInvoices: [
      {
        id: "inv-1",
        record_kind: "invoice",
        contact_name: "Client Alpha",
        reference: "Website build",
        invoice_number: "INV-001",
        issue_date: "2026-02-01",
        due_date: "2026-03-01",
        invoice_type: "ACCREC",
        currency_code: "GBP",
        currency_rate: 1,
        status: "AUTHORISED",
        sent_to_contact: true,
        total: 1200,
        sub_total: 1000,
        tax_total: 200,
      },
    ],
    accountingDirectCosts: [
      {
        id: "dc-1",
        txn_date: "2026-02-05",
        description: "Subcontractor fee",
        net_amount: 500,
        reference: "PO-10",
        account_name: "321 - Subcontractors",
        status: "PAID",
        transaction_id: "TX-101",
        date_paid: "2026-02-10",
        vat_amount: 100,
        gross_amount: 600,
        currency_code: "GBP",
        currency_rate: 1,
      },
    ],
    crmDeals: [
      {
        id: "crm-1",
        client_name: "Prospect Beta",
        deal_name: "Retainer Deal",
        project_code: "P-900",
        revenue: 24000,
        direct_costs: 4000,
        start_date: "2026-03-01",
        end_date: "2026-12-31",
        likelihood: "80%",
        stage_label: "Proposal",
        deal_type: "Retainer",
        external_id: "hs-900",
      },
    ],
  };

  const invLeft = buildInvCompLeftRows({
    masterBundle,
    tenantKeyInfo: tki,
    invAppListSeed: [],
    invCompSeed: [],
  });
  assert.ok(Array.isArray(invLeft.invAppLeftRows) && invLeft.invAppLeftRows.length >= 1, "InvComp left rows should populate with empty seed");
  assert.equal(invLeft.invAppLeftRows[0][0], "Client Alpha");

  const dirRes = evaluateRelationalDirDomain({
    clientId: CLIENT_ID,
    clientName: "Test Co",
    masterBundle,
    jnlAppListSeed: [],
    dirDashListSeed: [],
    dirCompSeed: [],
    entityInputs: { confirmedJobs: [], tenantKeyInfo: tki, preferEntityInputs: true },
  });
  assert.ok(Array.isArray(dirRes.jnlAbRows) && dirRes.jnlAbRows.length >= 1, "DirComp jnlAbRows should populate with empty seed");

  const crmRes = evaluateRelationalCrmDomain({
    clientId: CLIENT_ID,
    clientName: "Test Co",
    masterBundle,
    crmListSeed: [],
    crmCompSeed: [],
    crmMode: "Pipeline",
    entityInputs: { confirmedJobs: [], pipelineJobs: [], tenantKeyInfo: tki, preferEntityInputs: true },
  });
  assert.ok(Array.isArray(crmRes.crmListState?.abRows) && crmRes.crmListState.abRows.length >= 1, "CRMComp abRows should populate with empty seed");
});

test("Cat167.5 (0B): yeJournalTreatmentsService removes Row 224 hijack, 36-month cutoff, and imports fetchAllPagedRows", () => {
  const src = readSource("services/yeJournalTreatmentsService.js");
  assert.match(src, /import\s*\{[^}]*\bfetchAllPagedRows\b[^}]*\}\s*from\s*"\.\/supabaseClient\.js"/);
  assert.doesNotMatch(src, /Number\(r\?\.sheet_row_num\)\s*===\s*224/);
  assert.doesNotMatch(src, /\.slice\(0,\s*36\)/);
  assert.match(src, /m\.index\s*<\s*36\s*\?\s*MONTHLY_36_BAND_COLS\[m\.index\]\s*:\s*undefined/);
  assert.match(src, /for\s*\(\s*let rn = 224;\s*rn >= 126;\s*rn--\)/);
});

test("Cat167.6 (0B): profitShareContextHelper prefers scenario_id='base' over 'baseline'", () => {
  const src = readSource("services/profitShareContextHelper.js");
  assert.match(src, /\.in\("scenario_id",\s*\["base",\s*"baseline"\]\)/);
  assert.match(src, /\.order\("scenario_id",\s*\{\s*ascending:\s*true\s*\}\)/);
});

test("Cat167.7 (0B): buildClientTaxObligationPeriods computes FY4+ modelledAmount from finBundle/series", () => {
  const fyCalendar = computeFyCalendar("2024-01-01", { fyCount: 4 });
  const fy4StartYm = "2027-01";
  const r8Months = Array(48).fill(0);
  r8Months[36] = 600;
  r8Months[37] = 600;
  r8Months[38] = 600;
  const fy4VatRows = [
    {
      row_index: 8,
      row_type: "net_vat_payable",
      label: "Net VAT",
      fy_months_by_index: {
        "3": [600, 600, 600, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      },
    },
    {
      row_index: 15,
      row_type: "net_vat_total",
      label: "Net VAT total",
      fy_months_by_index: {
        "3": [700, 700, 700, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      },
    },
  ];
  const res = buildClientTaxObligationPeriods({
    tenantKeyInfo: {
      fy_start_date: "2024-01-01",
      fy_count: 4,
      vat_registered: "Yes",
      vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
      vat_payment_scheme: "Accrual",
    },
    fyCalendar,
    vatValues: [],
    perfValues: [],
    cashValues: [],
    finBundle: {
      vatRows: fy4VatRows,
      statementRowsByType: new Map([["performance", []]]),
      cashflowRows: [],
    },
    series: {
      scopes: {
        vat: {
          rowsByKey: {
            R8: r8Months,
            R15: r8Months.map((v) => (v > 0 ? v + 100 : 0)),
          },
        },
        performance: { rowsByKey: {} },
        cashflow: { rowsByKey: {} },
      },
    },
    cashAdjustments: [],
    composableItems: [],
    taxBills: [],
  });
  const vatPeriods = res.vatBills || [];
  const fy4Vat = vatPeriods.find((p) => p.periodStartYm === fy4StartYm);
  assert.ok(fy4Vat, `Expected FY4 VAT period starting ${fy4StartYm}`);
  assert.equal(fy4Vat.modelledAmount, 1800, "FY4+ VAT modelledAmount must sum R8 from series/finBundle");
  assert.equal(fy4Vat.pipelineVatDiff, 300, "FY4+ pipelineVatDiff must compute R15 - R8");
});

test("Cat167.8 (0B): generateMonthSpan supports >36-month spans up to 240 months", () => {
  const span48 = generateMonthSpan("Jan-26", 48);
  assert.equal(span48.length, 48);
  assert.equal(span48[0], "Jan-26");
  assert.equal(span48[47], "Dec-29");

  const spanRange = generateMonthSpan("Jan-26", "Dec-30");
  assert.equal(spanRange.length, 60);

  const spanCapped = generateMonthSpan("Jan-26", 500);
  assert.equal(spanCapped.length, 240);
});

test("Cat167.9 (0B): setup caps lifted cleanly across cashOpening, budgetSetup, and expensesService", () => {
  const cashSrc = readSource("services/cashOpeningService.js");
  assert.match(cashSrc, /\.slice\(0,\s*20\)/);

  const budgetSrc = readSource("services/budgetSetupService.js");
  assert.match(budgetSrc, /import\s*\{[^}]*\bfetchAllPagedRows\b[^}]*\}\s*from\s*"\.\/supabaseClient\.js"/);
  assert.match(budgetSrc, /fullSal\s*=\s*\(salaryRows\s*\|\|\s*\[\]\)\.slice\(0,\s*300\)/);
  assert.match(budgetSrc, /fullCons\s*=\s*\(contractorRows\s*\|\|\s*\[\]\)\.slice\(0,\s*300\)/);
  assert.match(budgetSrc, /fullExps\s*=\s*\(expenseRows\s*\|\|\s*\[\]\)\.slice\(0,\s*300\)/);
  assert.match(budgetSrc, /const isPinnedSlot = idx < 50;\s*const rowNum = isPinnedSlot \? 59 \+ idx : null;/);
  assert.match(budgetSrc, /const isPinnedSlot = i < 14;\s*const rowNum = isPinnedSlot \? 127 \+ i : null;/);
  assert.match(budgetSrc, /const isPinnedSlot = i < 102;\s*const rowNum = isPinnedSlot \? 150 \+ i : null;/);

  const expSrc = readSource("services/expensesService.js");
  assert.match(expSrc, /getBudgetFyMetaCols/);
  assert.match(expSrc, /isBudgetPerFyEnabled/);
  assert.match(expSrc, /endCol0:\s*76/);
  assert.match(expSrc, /Already projected into expRows/);
});

test("Cat167.10 (0B): systemLogs uses system_config keys (with isContinuation) and systemConfig skips Sheets when CP active", () => {
  const logsSrc = readSource("services/systemLogs.js");
  assert.match(logsSrc, /system_run_log:proactive_check/);
  assert.match(logsSrc, /system_run_log:flag_sweep/);
  assert.match(logsSrc, /system_run_log:precompute/);
  assert.match(logsSrc, /system_run_log:build_options/);
  assert.match(logsSrc, /if\s*\(isContinuation\s*&&\s*entries\.length\s*>\s*0\)/);

  const cfgSrc = readSource("services/systemConfig.js");
  assert.match(cfgSrc, /if\s*\(await isSupabaseControlPlaneActive\(\)\)\s*\{\s*return;\s*\}/);
  assert.match(cfgSrc, /if\s*\(!cpActive\s*&&\s*!acIdGetSchedule\)/);
  assert.match(cfgSrc, /if\s*\(!cpActive\s*&&\s*!acIdSaveFreq\)/);
  assert.doesNotMatch(cfgSrc, /updateSheet\(\)\.catch\(\(\) => \{ \}\)/);

  assert.ok(parseFloat(SYSTEM_VERSION) >= 2.983, `Expected SYSTEM_VERSION >= 2.983, got ${SYSTEM_VERSION}`);
});
