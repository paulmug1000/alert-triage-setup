import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const {
  pullNativeAccountingInvoices,
} = await import("../../services/nativeAccountingPullService.js");
const {
  formatInvNumber_,
  buildInvCompLeftRows,
} = await import("../../services/relationalComparisonEngine.js");
const {
  buildInvCompSummary,
} = await import("../../services/triageShared.js");
const {
  resolveLiveInvoiceSlot_,
} = await import("../../services/workspacesShared.js");
const {
  updateInvoiceSlotDirect,
} = await import("../../services/relationalWorkspaceJobsCoreService.js");
const {
  checkJobStructureErrors_,
} = await import("../../services/proactiveChecks.js");
const {
  formatInvoiceNoByRule_,
} = await import("../../services/invoiceMatchingHelpers.js");
const {
  scoreAccountingItemMatch,
} = await import("../../services/accountingCatalogService.js");
const {
  evaluateClientAccountingCrossCheck,
  inspectAccountingNonInvoiceRevenueEntries,
} = await import("../../services/accountingCrossCheckService.js");
const {
  computeSalariesRollups,
} = await import("../../services/calcEngine/salariesCalc.js");
const {
  computeFyCalendar,
  invalidateTenantKeyInfoCache,
} = await import("../../services/tenantKeyInfoService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");

function clearCaches() {
  invalidateTenantKeyInfoCache();
  invalidateSheetContextCache();
}

test("Cat72.1 (Stream A): Xero & QBO ingest credit notes as first-class negative records without reducing gross invoices", async () => {
  clearCaches();
  const xClientId = makeSyntheticUuid(72001);
  const qClientId = makeSyntheticUuid(72002);

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: xClientId,
          client_name: "CN Xero Client",
          master_sheet_id: "m-xero-cn",
          client_sheet_id: "c-xero-cn",
          connector_pull_mode: "native",
          status: "Active",
          metadata: {},
        },
        {
          id: qClientId,
          client_name: "CN QBO Client",
          master_sheet_id: "m-qbo-cn",
          client_sheet_id: "c-qbo-cn",
          connector_pull_mode: "native",
          status: "Active",
          metadata: {},
        },
      ],
      tenant_key_info: [
        {
          client_id: xClientId,
          client_name: "CN Xero Client",
          normalized_key: "cn_xero_client",
          accounting_tool: "Xero",
          xero_tenant_id: "xero-cn-1",
          invoice_method: "Whole",
          fy_start_date: "2026-04-01",
          fy_count: 3,
          pl_categories: ["Sales"],
          accounting_category_mappings: { revenue: ["Sales"] },
        },
        {
          client_id: qClientId,
          client_name: "CN QBO Client",
          normalized_key: "cn_qbo_client",
          accounting_tool: "QuickBooks",
          qbo_realm_id: "9341452100001234",
          invoice_method: "Whole",
          fy_start_date: "2026-04-01",
          fy_count: 3,
          pl_categories: ["Sales"],
          accounting_category_mappings: { revenue: ["Sales"] },
        },
      ],
      accounting_invoices: [],
    },
    supabaseOptions: { strictSchema: true },
  });

  const makeResp = (obj) => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(obj),
    json: async () => obj,
  });

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes("api.xero.com/api.xro/2.0/Invoices")) {
      return makeResp({
        Invoices: [
          {
            InvoiceID: "inv-x-1",
            Type: "ACCREC",
            InvoiceNumber: "INV-0042",
            Reference: "Project Alpha",
            Contact: { Name: "Acme Ltd" },
            DateString: "2026-04-10T00:00:00",
            DueDateString: "2026-05-10T00:00:00",
            FullyPaidOnDate: "2026-05-12T00:00:00",
            Status: "PAID",
            SubTotal: 5000,
            TotalTax: 1000,
            Total: 6000,
            AmountDue: 0,
            AmountCredited: 1000, // Legacy behavior would subtract this from INV-0042!
            CurrencyCode: "GBP",
            CurrencyRate: 1,
            SentToContact: true,
          },
        ],
      });
    }
    if (u.includes("api.xero.com/api.xro/2.0/CreditNotes")) {
      return makeResp({
        CreditNotes: [
          {
            CreditNoteID: "cn-x-1",
            Type: "ACCRECCREDIT",
            CreditNoteNumber: "CN-0042",
            Reference: "Discount Alpha",
            Contact: { Name: "Acme Ltd" },
            DateString: "2026-05-03T00:00:00",
            Status: "PAID",
            SubTotal: 1000,
            TotalTax: 200,
            Total: 1200,
            RemainingCredit: 0,
            CurrencyCode: "GBP",
            CurrencyRate: 1,
            Allocations: [
              {
                Amount: 1200,
                Invoice: { InvoiceID: "inv-x-1", InvoiceNumber: "INV-0042" },
              },
            ],
          },
        ],
      });
    }
    if (u.includes("quickbooks.api.intuit.com") && (u.includes("FROM%20Account") || u.includes("FROM%20Item"))) {
      return makeResp({ QueryResponse: {} });
    }
    if (u.includes("quickbooks.api.intuit.com") && u.includes("CreditMemo")) {
      return makeResp({
        QueryResponse: {
          CreditMemo: [
            {
              Id: "77",
              DocNumber: "CM-77",
              TxnDate: "2026-05-15",
              CustomerRef: { name: "Beta Co" },
              TotalAmt: 600,
              RemainingCredit: 0,
              TxnTaxDetail: { TotalTax: 100 },
              CurrencyRef: { value: "GBP" },
              ExchangeRate: 1,
            },
          ],
        },
      });
    }
    if (u.includes("quickbooks.api.intuit.com") && u.includes("Invoice")) {
      return makeResp({
        QueryResponse: {
          Invoice: [
            {
              Id: "101",
              DocNumber: "1001",
              TxnDate: "2026-04-08",
              DueDate: "2026-05-08",
              CustomerRef: { name: "Beta Co" },
              TotalAmt: 2400,
              Balance: 0,
              TxnTaxDetail: { TotalTax: 400 },
              EmailStatus: "EmailSent",
              CurrencyRef: { value: "GBP" },
              ExchangeRate: 1,
            },
          ],
        },
      });
    }
    throw new Error(`Unexpected fetch URL in Cat72.1: ${u}`);
  };

  const xRes = await pullNativeAccountingInvoices(
    {
      clientId: xClientId,
      clientName: "CN Xero Client",
      masterSheetId: "m-xero-cn",
      clientSheetId: "c-xero-cn",
      connectorPullMode: "native",
    },
    {
      tokenOverride: { accessToken: "tok-xero", tenantId: "xero-cn-1" },
      fetchImpl: mockFetch,
      persistToDb: true,
    }
  );
  assert.equal(xRes.success, true);

  const xRows = supabase.__getRows("accounting_invoices").filter((r) => r.client_id === xClientId);
  assert.equal(xRows.length, 2, "Should store gross ACCREC invoice and separate first-class ACCRECCREDIT record");

  const xInv = xRows.find((r) => r.invoice_type === "ACCREC");
  const xCn = xRows.find((r) => r.invoice_type === "ACCRECCREDIT");
  assert.equal(Number(xInv.sub_total), 5000, "Gross ACCREC SubTotal must NOT have AmountCredited subtracted");
  assert.equal(Number(xCn.sub_total), -1000, "ACCRECCREDIT sub_total stored negative on CN issue date");
  assert.equal(String(xCn.issue_date), "46145");
  assert.equal(String(xCn.sent_to_contact), "true");
  const meta = JSON.parse(xCn.raw_row[19]);
  assert.equal(meta.isCreditNote, true);
  assert.deepEqual(meta.allocatedInvoiceNumbers, ["INV-0042"]);

  const qRes = await pullNativeAccountingInvoices(
    {
      clientId: qClientId,
      clientName: "CN QBO Client",
      masterSheetId: "m-qbo-cn",
      clientSheetId: "c-qbo-cn",
      connectorPullMode: "native",
    },
    {
      tokenOverride: { accessToken: "tok-qbo", realmId: "9341452100001234" },
      fetchImpl: mockFetch,
      persistToDb: true,
    }
  );
  assert.equal(qRes.success, true);
  const qRows = supabase.__getRows("accounting_invoices").filter((r) => r.client_id === qClientId);
  assert.equal(qRows.length, 2);
  const qCn = qRows.find((r) => String(r.invoice_type || "").toUpperCase() === "CREDITMEMO");
  assert.ok(qCn, "Should have a QuickBooks CREDITMEMO row");
  assert.equal(Number(qCn.sub_total), -500);
  assert.ok(String(qCn.issue_date) === "2026-05-15" || String(qCn.issue_date) === "46157");
});

test("Cat72.2 (Stream A): CN formatting keeps CN- prefix and catalog scoring boosts allocated credit notes", () => {
  assert.equal(formatInvNumber_("INV-0042", "StripPre", false), "0042");
  assert.equal(formatInvNumber_("CN-0042", "StripPre", true), "CN-0042");
  assert.equal(formatInvNumber_("CN-10042", "Right4", true), "CN-0042");
  assert.equal(formatInvNumber_("AOL26-16285", "Right4", "CREDITMEMO"), "CN-6285");

  assert.equal(formatInvoiceNoByRule_("INV-0042", "StripPre", "ACCREC"), "0042");
  assert.equal(formatInvoiceNoByRule_("CN-0042", "StripPre", "ACCRECCREDIT"), "CN-0042");
  assert.equal(formatInvoiceNoByRule_("CN-10042", "Right4", "CreditMemo"), "CN-0042");
  assert.equal(formatInvoiceNoByRule_("AOL26-16285", "Right4", "CREDITMEMO"), "CN-6285");

  const scoreRes = scoreAccountingItemMatch(
    {
      invoiceNo: "CN-0099",
      client: "Completely Different Contact",
      job: "",
      amount: -500,
      isCreditNote: true,
      allocatedInvoiceNumbers: ["INV-5555"],
    },
    {
      customerName: "Acme Holdings",
      jobName: "Website Rebuild",
      projectCode: "WEB1",
      invoiceRefs: ["INV-5555"],
    },
    "invoice"
  );
  assert.equal(scoreRes.score, 100);
  assert.equal(scoreRes.isLikelyMatch, true);
  assert.ok(scoreRes.matchReason && scoreRes.matchReason.includes("INV-5555"));

  const strippedScoreRes = scoreAccountingItemMatch(
    {
      invoiceNo: "CN-0099",
      client: "Completely Different Contact",
      job: "",
      amount: -500,
      isCreditNote: true,
      allocatedInvoiceNumbers: ["INV-5555"],
    },
    {
      customerName: "Acme Holdings",
      jobName: "Website Rebuild",
      projectCode: "WEB1",
      invoiceRefs: ["5555"],
    },
    "invoice"
  );
  assert.equal(strippedScoreRes.score, 100);
  assert.equal(strippedScoreRes.isLikelyMatch, true);
});

test("Cat72.3 (Stream A & B): Cross-check handles negative credit note rows without double-flipping, separates positive/negative refs, dedupes live CNs, and emits EA suggestion", async () => {
  clearCaches();
  const clientId = makeSyntheticUuid(72010);
  const jobId = makeSyntheticUuid(72011);

  const taxTbl27 = {
    eeNicPrimaryThreshold: 1048,
    eeNicUel: 4189,
    eeNicMaxMain: 251.28,
    eeNicRateMain: 0.08,
    eeNicRateAboveUel: 0.02,
    erNicSecondaryThreshold: 500,
    erNicRateAboveSt: 0.15,
    studentLoanThreshold: 2274,
    studentLoanRate: 0.09,
    pensionMinThreshold: 520,
    pensionMaxThreshold: 4189,
    pensionEeRate: 0.05,
    pensionErRate: 0.03,
    payePersonalAllowance: 1047.5,
    payeBasicLimit: 4189,
    payeHigherLimit: 10428,
    payeBasicRate: 0.2,
    payeHigherRate: 0.4,
    payeAdditionalRate: 0.45,
    payeBasicTaxMax: 628.3,
    payeHigherTaxMax: 2495.6,
    payeTaperStart: 8333.33,
    payeTaperEnd: 10428,
    payeTaperRate: 0.5,
    payeTaperMaxReduction: 1047.5,
  };

  const makeBlankArr = () => new Array(12).fill("");
  const perfRow2 = makeBlankArr();
  perfRow2[0] = "Actual"; // 2026-04

  const makeStmt = (type, rowIdx, vals12) => ({
    id: makeSyntheticUuid(72100 + (type === "dashboard" ? 100 : 0) + rowIdx),
    client_id: clientId,
    client_name: "CN & EA Check Co",
    statement_type: type,
    row_index: rowIdx,
    section: "",
    line_label: "",
    fy1_months: vals12,
    fy2_months: makeBlankArr(),
    fy3_months: makeBlankArr(),
    fy_months_by_index: [vals12, makeBlankArr(), makeBlankArr()],
    raw_row: [],
  });

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: clientId,
          client_name: "CN & EA Check Co",
          master_sheet_id: "m-7210",
          client_sheet_id: "c-7210",
          status: "Active",
          metadata: {},
        },
      ],
      tenant_key_info: [
        {
          client_id: clientId,
          client_name: "CN & EA Check Co",
          normalized_key: "cn_ea_check_co",
          accounting_tool: "Xero",
          xero_tenant_id: "xero-7210",
          fy_start_date: "2026-04-01",
          fy_count: 3,
          currency_symbol: "£",
          revenue_or_income_mode: "Revenue",
          vat_rate: 0.2,
          vat_payment_scheme: "Accrual",
          use_gross_profit_method: "Yes",
          employment_allowance_eligible: "Yes",
          employment_allowance_amount: 10500,
          payroll_tax_tables: { "27": taxTbl27 },
          pl_categories: ["Sales", "Salaries", "Employers NI"],
          accounting_category_mappings: {
            revenue: ["Sales"],
            cosStaffCosts: [],
            nonCosStaffCosts: ["Salaries", "Employers NI"],
            otherCostOfSale: [],
            depreciation: [],
            corporationTax: [],
            nonOperatingIncome: [],
            nonOperatingExpenses: [],
            ignore: [],
          },
          contractor_categories: [],
          passthrough_categories: [],
          connector_state: {
            pl_headers: ["Description", "Apr 2026"],
            year0_pl_headers: [],
          },
        },
      ],
      pulse_financial_statements: [
        makeStmt("performance", 2, perfRow2),
        makeStmt("performance", 5, [3000, ...new Array(11).fill("")]),
        makeStmt("performance", 26, [3000, ...new Array(11).fill("")]),
        makeStmt("performance", 40, [2500, ...new Array(11).fill("")]),
        makeStmt("performance", 47, [500, ...new Array(11).fill("")]),
        makeStmt("dashboard", 9, [3000, ...new Array(11).fill("")]),
        makeStmt("dashboard", 30, [500, ...new Array(11).fill("")]),
      ],
      accounting_pl_lines: [
        {
          id: makeSyntheticUuid(72005),
          client_id: clientId,
          client_name: "CN & EA Check Co",
          source_tab: "PLFromApp",
          sheet_row_num: 2,
          row_kind: "account",
          section: "Turnover",
          account_name: "Sales",
          monthly_amounts: [3000],
          raw_row: ["Sales", 3000],
          synced_at: "2026-12-01T10:00:00Z",
        },
        {
          id: makeSyntheticUuid(72006),
          client_id: clientId,
          client_name: "CN & EA Check Co",
          source_tab: "PLFromApp",
          sheet_row_num: 5,
          row_kind: "account",
          section: "Less Operating Expenses",
          account_name: "Salaries",
          monthly_amounts: [2500],
          raw_row: ["Salaries", 2500],
          synced_at: "2026-12-01T10:00:00Z",
        },
        {
          id: makeSyntheticUuid(72007),
          client_id: clientId,
          client_name: "CN & EA Check Co",
          source_tab: "PLFromApp",
          sheet_row_num: 6,
          row_kind: "account",
          section: "Less Operating Expenses",
          account_name: "Employers NI",
          monthly_amounts: [200],
          raw_row: ["Employers NI", 200],
          synced_at: "2026-12-01T10:00:00Z",
        },
      ],
      pulse_jobs: [
        {
          id: jobId,
          client_id: clientId,
          client_name: "CN & EA Check Co",
          tab_type: "confirmed",
          customer_name: "Client A",
          job_name: "Project 1",
          revenue: 3000,
          job_type: "Project",
        },
      ],
      pulse_job_invoices: [
        {
          id: makeSyntheticUuid(72012),
          job_id: jobId,
          client_id: clientId,
          client_name: "CN & EA Check Co",
          accounting_invoice_id: null,
          amount: 4000,
          invoice_ref: "0042",
          send_date: "2026-04-10",
          status: "Paid",
          of_which_recharged: 0,
          is_placeholder: false,
        },
        {
          id: makeSyntheticUuid(72013),
          job_id: jobId,
          client_id: clientId,
          client_name: "CN & EA Check Co",
          accounting_invoice_id: null,
          amount: -1000,
          invoice_ref: "CN-0042",
          send_date: "2026-04-20",
          status: "Paid",
          of_which_recharged: 0,
          is_placeholder: false,
        },
      ],
      accounting_invoices: [
        {
          id: makeSyntheticUuid(72021),
          client_id: clientId,
          client_name: "CN & EA Check Co",
          external_id: "inv-ext-42",
          invoice_number: "INV-0042",
          contact_name: "Client A",
          issue_date: "2026-04-10",
          status: "PAID",
          invoice_type: "ACCREC",
          sub_total: 4000,
          tax_total: 800,
          total: 4800,
          amount_due: 0,
          currency_code: "GBP",
          currency_rate: 1,
          record_kind: "invoice",
        },
        {
          id: makeSyntheticUuid(72022),
          client_id: clientId,
          client_name: "CN & EA Check Co",
          external_id: "cn-ext-42",
          invoice_number: "CN-0042",
          contact_name: "Client A",
          issue_date: "2026-04-20",
          status: "PAID",
          invoice_type: "ACCRECCREDIT",
          sub_total: -1000, // Stored negative in DB -> must stay -1000 (not +1000!)
          tax_total: -200,
          total: -1200,
          amount_due: 0,
          currency_code: "GBP",
          currency_rate: 1,
          record_kind: "invoice",
          raw_row: (() => {
            const arr = new Array(20).fill("");
            arr[19] = JSON.stringify({ isCreditNote: true, allocatedInvoiceNumbers: ["INV-0042"] });
            return arr;
          })(),
        },
      ],
      pulse_employees: [
        {
          id: makeSyntheticUuid(72030),
          client_id: clientId,
          client_name: "CN & EA Check Co",
          sheet_row_num: 4,
          sort_order: 4,
          employee_name: "Sam",
          fte_salary: 30000,
          fte: 1,
          start_date: "01-Apr-2026",
          end_date: "",
          delivery_pct: 0,
          student_loan_plan: "No",
          pension_pct: "No",
        },
      ],
      pulse_nb_to_find: [
        {
          id: makeSyntheticUuid(72035),
          client_id: clientId,
          client_name: "CN & EA Check Co",
          salaries_rollups: { rowCount: 368, rows: {} },
        },
      ],
      pulse_job_period_recognitions: [
        {
          id: makeSyntheticUuid(72040),
          client_id: clientId,
          client_name: "CN & EA Check Co",
          job_id: jobId,
          scenario_id: "base",
          tab_type: "confirmed",
          is_retainer: false,
          period_ym: "2026-04",
          recognised_revenue: 3000,
          recognised_direct_cost: 0,
          recharged_amount: 0,
          invoiced_raised: 3000,
        },
      ],
    },
    supabaseOptions: { strictSchema: true },
  });

  const cc = await evaluateClientAccountingCrossCheck(
    { clientId, clientName: "CN & EA Check Co" },
    { nowDate: new Date("2026-12-11T10:00:00Z") }
  );
  const apr = cc.months.find((m) => m.ym === "2026-04");
  assert.ok(apr, "Apr 2026 month present");
  assert.equal(apr.cells.invoiced_vs_acct_revenue.pulseAmount, 3000, "Net Pulse invoices (4000 - 1000) == 3000");
  assert.equal(apr.cells.invoiced_vs_acct_revenue.accountingAmount, 3000);
  assert.equal(apr.cells.invoiced_vs_acct_revenue.status, "aligned");

  const invDet = cc.drilldownsByYm["2026-04"].invoicedRevenueDetail;
  assert.equal(invDet.accountingInvoicesNet, 3000, "ACCREC 4000 + ACCRECCREDIT (-1000) must equal 3000 (not 5000)");
  assert.equal(invDet.matchedCount, 2, "INV-0042 matches 0042 and CN-0042 matches CN-0042 separately");
  assert.equal(invDet.accountingOnlyInvoices.length, 0);
  assert.equal(invDet.pulseOnlyInvoices.length, 0);

  // Verify live non-invoice inspection dedupes synced cn-ext-42 while preserving unsynced journals/CNs
  const mockXeroFetch = async (url) => {
    const u = String(url);
    const makeJson = (obj) => ({
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify(obj),
      json: async () => obj,
    });
    if (u.includes("/Accounts")) return makeJson({ Accounts: [{ Code: "200", Name: "Sales" }] });
    if (u.includes("/CreditNotes")) {
      return makeJson({
        CreditNotes: [
          {
            CreditNoteID: "cn-ext-42", // Already synced! Must be deduped
            CreditNoteNumber: "CN-0042",
            Contact: { Name: "Client A" },
            DateString: "2026-04-20",
            Status: "PAID",
            SubTotal: 1000,
          },
          {
            CreditNoteID: "cn-ext-unsynced", // Not in accounting_invoices -> must appear
            CreditNoteNumber: "CN-UNSYNCED",
            Contact: { Name: "Unsynced Client" },
            DateString: "2026-04-25",
            Status: "AUTHORISED",
            SubTotal: 250,
          },
        ],
      });
    }
    if (u.includes("/ManualJournals")) return makeJson({ ManualJournals: [] });
    if (u.includes("/BankTransactions")) return makeJson({ BankTransactions: [] });
    return { ok: false, status: 404, text: async () => "{}", json: async () => ({}) };
  };

  const insp = await inspectAccountingNonInvoiceRevenueEntries(
    { clientId, clientName: "CN & EA Check Co" },
    {
      periodYm: "2026-04",
      fetchImpl: mockXeroFetch,
      tokenOverride: { accessToken: "tok", tenantId: "xero-7210" },
    }
  );
  assert.equal(insp.entries.length, 1, "Synced CN-0042 deduped; unsynced CN-UNSYNCED preserved");
  assert.equal(insp.entries[0].reference, "CN-UNSYNCED");
  assert.equal(insp.entries[0].amount, -250);

  // Verify Payroll EA suggestion:
  // Sam salary = 2500/mo -> ER NIC = (2500 - 500) * 0.15 = 300; Pulse EA covers 300 (net 0), Xero booked 200 net -> implied actual EA = 100
  const stComp = cc.drilldownsByYm["2026-04"].staffDetail.payrollComponentComparison;
  assert.ok(stComp.eaSuggestion, "Should emit eaSuggestion when accounting Employer NI implies different EA claimed");
  assert.equal(stComp.eaSuggestion.impliedEaAmount, 100);
  assert.equal(stComp.eaSuggestion.currentPulseEaClaimed, 300);
  assert.equal(stComp.eaClaimedIsActual, false);

  // Now apply actual EA = 100 in pulse_nb_to_find.salaries_rollups and re-evaluate -> variance disappears & eaClaimedIsActual = true
  await supabase
    .from("pulse_nb_to_find")
    .update({
      salaries_rollups: {
        rowCount: 368,
        rows: {},
        eaActualsByYm: { "2026-04": { amount: 100, source: "cross_check_sync" } },
      },
    })
    .eq("client_id", clientId);
  const ccAfter = await evaluateClientAccountingCrossCheck(
    { clientId, clientName: "CN & EA Check Co" },
    { nowDate: new Date("2026-12-11T10:00:00Z") }
  );
  const stCompAfter = ccAfter.drilldownsByYm["2026-04"].staffDetail.payrollComponentComparison;
  assert.equal(stCompAfter.eaClaimedIsActual, true);
  assert.equal(stCompAfter.eaClaimed, 100);
  assert.equal(stCompAfter.eaSuggestion, null);
});

test("Cat72.4 (Stream B): salariesCalc enforces 2024/25 £5,000 vs 2025/26 £10,500 cap, non-April opening balance, and explicit £0 EA override", () => {
  const taxTbl = {
    eeNicPrimaryThreshold: 1048,
    eeNicUel: 4189,
    eeNicMaxMain: 251.28,
    eeNicRateMain: 0.08,
    eeNicRateAboveUel: 0.02,
    erNicSecondaryThreshold: 758,
    erNicRateAboveSt: 0.138,
    studentLoanThreshold: 2274,
    studentLoanRate: 0.09,
    pensionMinThreshold: 520,
    pensionMaxThreshold: 4189,
    pensionEeRate: 0.05,
    pensionErRate: 0.03,
    payePersonalAllowance: 1047.5,
    payeBasicLimit: 4189,
    payeHigherLimit: 10428,
    payeBasicRate: 0.2,
    payeHigherRate: 0.4,
    payeAdditionalRate: 0.45,
    payeBasicTaxMax: 628.3,
    payeHigherTaxMax: 2495.6,
    payeTaperStart: 8333.33,
    payeTaperEnd: 10428,
    payeTaperRate: 0.5,
    payeTaperMaxReduction: 1047.5,
  };

  const fyCalendar = computeFyCalendar("2025-02-01", { fyCount: 3 });
  const tenantKeyInfo = {
    fy_start_date: "2025-02-01",
    paye_cycle: "Monthly",
    employment_allowance_eligible: "Yes",
    employment_allowance_amount: 10500,
    key_info_extra: { employmentAllowanceOpeningBalance: 1200 },
    payroll_tax_tables: { "25": taxTbl, "26": taxTbl, "27": taxTbl },
  };
  const employees = [
    {
      sheet_row_num: 4,
      employee_name: "Alex",
      fte_salary: 60000,
      fte: 1,
      start_date: "01-Jan-2024",
      end_date: "",
      delivery_pct: 0,
      student_loan_plan: "No",
      pension_pct: "No",
    },
  ];

  const { monthlyRollups } = computeSalariesRollups({
    employees,
    tenantKeyInfo,
    fyCalendar,
    eaActualsByYm: {
      "2025-03": { amount: 0, source: "manual" },
    },
  });

  assert.equal(monthlyRollups[0].ym, "2025-02");
  assert.equal(monthlyRollups[0].eaAvailable, 1200, "M0 uses opening balance from key_info_extra for non-April FY1");
  assert.ok(monthlyRollups[0].eaClaimed > 500);
  assert.equal(monthlyRollups[0].eaClaimedIsActual, false);

  assert.equal(monthlyRollups[1].ym, "2025-03");
  assert.equal(monthlyRollups[1].eaClaimed, 0, "Explicit £0 EA override sets eaClaimed to 0");
  assert.equal(monthlyRollups[1].eaClaimedIsActual, true);
  assert.equal(monthlyRollups[1].erNicPayable, monthlyRollups[1].totals.er_nic);
  assert.ok(Math.abs(monthlyRollups[1].eaRemaining - monthlyRollups[1].eaAvailable) < 1e-9);

  assert.equal(monthlyRollups[2].ym, "2025-04");
  assert.equal(monthlyRollups[2].ukTaxYearCode, "26");
  assert.equal(monthlyRollups[2].eaAnnualReset, 10500, "2025/26 April reset uses £10,500");

  const cal24 = computeFyCalendar("2024-04-01", { fyCount: 2 });
  const r24 = computeSalariesRollups({
    employees,
    tenantKeyInfo: { ...tenantKeyInfo, fy_start_date: "2024-04-01", key_info_extra: {} },
    fyCalendar: cal24,
  });
  assert.equal(r24.monthlyRollups[0].ukTaxYearCode, "25");
  assert.equal(r24.monthlyRollups[0].eaAnnualReset, 5000, "2024/25 ('25') April reset must cap at £5,000 even when setting is £10,500");
  assert.equal(r24.monthlyRollups[12].ukTaxYearCode, "26");
  assert.equal(r24.monthlyRollups[12].eaAnnualReset, 10500, "2025/26 ('26') April reset rises to £10,500");
});

test("Cat72.6 (Stream A): buildInvCompSummary formats negative credit notes and excludes DRAFT/£0 CNs from InvComp", () => {
  // 1. Positive invoice with VAT
  const posRes = buildInvCompSummary({
    data: {
      accounting: ["Five Create LTD", "Klaviyo Support", "1800", "1500", "300", "2012", "12-Dec-26", "9-Jan-27", "", "Sent", "GBP"],
    },
  });
  assert.equal(posRes.amount, 1500);
  assert.equal(posRes.isCreditNote, false);
  assert.equal(
    posRes.summary,
    "Invoice 2012 • GBP1,500.00 + VAT • Five Create LTD • Klaviyo Support • Sent 12-Dec-26 • Sent"
  );

  // 2. Negative Xero credit note with VAT
  const negVatRes = buildInvCompSummary({
    data: {
      accounting: ["Transform UK", "Crediting erroneous INV-0062", "-3540", "-2950", "-590", "CN-0065", "15-May-26", "15-May-26", "15-May-26", "Paid", "GBP"],
    },
  });
  assert.equal(negVatRes.amount, -2950);
  assert.equal(negVatRes.isCreditNote, true);
  assert.equal(
    negVatRes.summary,
    "Credit note CN-0065 • -GBP2,950.00 + VAT • Transform UK • Crediting erroneous INV-0062 • Sent 15-May-26 • Paid"
  );

  // 3. Negative QBO CreditMemo without CN- prefix and zero VAT
  const negQboRes = buildInvCompSummary({
    data: {
      accounting: ["Whitehall Resources", "Credit note ref error", "-9", "-9", "0", "2164-1", "16-Jun-26", "16-Jun-26", "16-Jun-26", "Paid", "GBP"],
    },
  });
  assert.equal(negQboRes.amount, -9);
  assert.equal(negQboRes.isCreditNote, true);
  assert.equal(
    negQboRes.summary,
    "Credit note 2164-1 • -GBP9.00 • Whitehall Resources • Credit note ref error • Sent 16-Jun-26 • Paid"
  );

  // 4. Zero-amount invoice still renders unknown amount
  const zeroRes = buildInvCompSummary({
    data: {
      accounting: ["Acme", "Job", "0", "0", "0", "9999", "01-Jul-26", "", "", "Sent", "GBP"],
    },
  });
  assert.equal(zeroRes.amount, 0);
  assert.equal(zeroRes.isCreditNote, false);
  assert.ok(zeroRes.summary.includes("Invoice 9999 • unknown amount • Acme"));

  // 5. buildInvCompLeftRows excludes DRAFT/£0 ACCRECCREDIT but keeps PAID non-zero CN and DRAFT regular ACCREC
  const rawInvHeaders = [
    "ExternalID", "Contact", "InvNo", "Reference", "Type",
    "Date", "DueDate", "Status", "AmountDue", "AmountPaid",
    "Total", "PaidDate", "SentToContact", "SubTotal", "TotalTax",
    "CurrencyCode", "CurrencyRate",
  ];
  const invAppListSeed = [
    ["", "", "", "", "", "Full"],
    [
      "Contact", "Type", "", "", "", "InvNo", "Date", "DueDate", "", "",
      "ExternalID", "Reference", "CurrencyRate", "", "PaidDate", "Status",
      "SentToContact", "Total", "SubTotal", "TotalTax",
    ],
    [
      ...new Array(72).fill(""),
      "Client", "Job", "Gross", "Net", "VAT", "InvNo", "SentDate", "DueDate", "PaidDate", "Status", "Type", "Reference",
    ],
  ];
  const invCompSeed = [
    [],
    ["All", "Sent date", "", "", true],
    [],
    [],
    ["Client", "Job", "Gross", "Net", "VAT", "InvNo", "SentDate", "DueDate", "PaidDate", "Status", "Type"],
  ];
  const todayIso = new Date().toISOString().slice(0, 10);
  const leftRes = buildInvCompLeftRows({
    tenantKeyInfo: { accounting_tool: "Xero", fy_start_date: "2026-01-01" },
    invAppListSeed,
    invCompSeed,
    masterBundle: {
      config: { inv_headers: rawInvHeaders },
      accountingInvoices: [
        {
          id: "cn-draft-zero",
          external_id: "x-cn-draft",
          record_kind: "invoice",
          sort_order: 1,
          invoice_type: "ACCRECCREDIT",
          raw_row: [
            "x-cn-draft", "Magic Scoop", "CN-1685", "", "ACCRECCREDIT",
            todayIso, todayIso, "DRAFT", 0, 0,
            0, "", false, 0, 0,
            "GBP", 1,
          ],
        },
        {
          id: "cn-paid-val",
          external_id: "x-cn-paid",
          record_kind: "invoice",
          sort_order: 2,
          invoice_type: "ACCRECCREDIT",
          raw_row: [
            "x-cn-paid", "Acme Ltd", "CN-1700", "Credit for INV-1", "ACCRECCREDIT",
            todayIso, todayIso, "PAID", 0, -120,
            -120, todayIso, true, -100, -20,
            "GBP", 1,
          ],
        },
        {
          id: "inv-draft-pos",
          external_id: "x-inv-draft",
          record_kind: "invoice",
          sort_order: 3,
          invoice_type: "ACCREC",
          raw_row: [
            "x-inv-draft", "Beta Co", "INV-1701", "Retainer", "ACCREC",
            todayIso, todayIso, "DRAFT", 600, 0,
            600, "", false, 500, 100,
            "GBP", 1,
          ],
        },
      ],
    },
  });

  const keptInvNos = leftRes.leftBaseObjs.map((o) => o.mapped[5]);
  assert.equal(keptInvNos.includes("CN-1685"), false, "DRAFT £0 credit note must be excluded from InvComp");
  assert.equal(keptInvNos.includes("CN-1700"), true, "PAID non-zero credit note must remain in InvComp");
  assert.equal(keptInvNos.includes("INV-1701"), true, "Regular DRAFT ACCREC invoice must still remain in InvComp");
});

test("Cat72.7 (Stream A): resolveLiveInvoiceSlot_ places CN on fixed retainer child slot 2 without clobbering future placeholders, and updateInvoiceSlotDirect preserves daysToPay=0", async () => {
  clearCaches();
  const makeRetRow = (amt, ref, sent, days, status) => {
    const r = new Array(108).fill("");
    r[0] = "Whitehall Resources";
    r[1] = "RMO Outsourcing (US-only)";
    r[32] = 1154.97;
    r[35] = "Retainer";
    r[41] = amt;
    r[42] = ref;
    r[43] = sent;
    r[44] = days;
    r[45] = status;
    return r;
  };
  const header = new Array(108).fill("");
  header[0] = "Client";
  header[1] = "Job";
  header[32] = "Revenue";
  header[35] = "Project / Retainer";

  const parentRow = new Array(108).fill("");
  parentRow[0] = "Whitehall Resources";
  parentRow[1] = "RMO Outsourcing (US-only)";
  parentRow[32] = 1154.97;
  parentRow[35] = "Retainer";
  parentRow[37] = "1-Feb-26";
  parentRow[38] = "31-Jan-27";

  const cachedAllRows = [
    header,
    parentRow, // Row 2 (parent)
    makeRetRow(1154.97, "2141-1", "01-May-26", 14, "Paid"), // Row 3 (May-26)
    makeRetRow(1159.47, "2155-1", "03-Jun-26", 9, "Paid"),  // Row 4 (Jun-26)
    makeRetRow(1154.97, "2170-1", "05-Jul-26", 10, "Paid"), // Row 5 (Jul-26)
    makeRetRow(1154.97, "", "10-Jan-27", 30, ""),           // Row 6 (Jan-27 future placeholder)
  ];

  // Auto-match (preferRequestedIfValid: false): must match June child row 4 slot 2, never Jan-27 placeholder row 6 slot 1
  const autoSlot = await resolveLiveInvoiceSlot_(
    null,
    "sheet-ret-cn",
    "Confirmed",
    [2, 3, 4, 5, 6],
    2,
    1,
    { amount: -9, invoiceNo: "2164-1", sentDate: "16-Jun-26", status: "Paid" },
    { preferRequestedIfValid: false, cachedAllRows, inMemoryOnly: true }
  );
  assert.equal(autoSlot.rowNum, 4, "CN must match June child row");
  assert.equal(autoSlot.slotNum, 2, "CN must use empty slot 2 on June child row");
  assert.notEqual(autoSlot.rowNum, 6, "CN must NEVER overwrite future Jan-27 placeholder");

  // Explicit request (row 4 slot 2): must respect row 4 slot 2
  const explicitSlot = await resolveLiveInvoiceSlot_(
    null,
    "sheet-ret-cn",
    "Confirmed",
    [2, 3, 4, 5, 6],
    4,
    2,
    { amount: -9, invoiceNo: "2164-1", sentDate: "16-Jun-26", status: "Paid" },
    { preferRequestedIfValid: true, cachedAllRows, inMemoryOnly: true }
  );
  assert.equal(explicitSlot.rowNum, 4);
  assert.equal(explicitSlot.slotNum, 2);

  // Also test updateInvoiceSlotDirect preserves daysToPay: 0 instead of defaulting to 30
  const clientId = makeSyntheticUuid(72701);
  const jobId = makeSyntheticUuid(72702);
  const invId = makeSyntheticUuid(72703);
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        {
          id: clientId,
          client_name: "DaysToPay Zero Tenant",
          master_sheet_id: "m-dtp-zero",
          client_sheet_id: "c-dtp-zero",
          status: "live",
          phase9_calc_mode: "pure_relational",
          stage2_write_mode: "pure_entity",
          metadata: {},
        },
      ],
      tenant_key_info: [
        {
          client_id: clientId,
          client_name: "DaysToPay Zero Tenant",
          normalized_key: "daystopay_zero_tenant",
          accounting_tool: "Xero",
          invoice_method: "Whole",
          fy_start_date: "2026-04-01",
          fy_count: 3,
          vat_rate: 0.2,
          sheet_bridge_mode: "live",
        },
      ],
      pulse_jobs: [
        {
          id: jobId,
          client_id: clientId,
          client_name: "DaysToPay Zero Tenant",
          tab_type: "confirmed",
          sheet_row_num: 2,
          sheet_child_row_count: 0,
          customer_name: "Frekkel",
          job_name: "Replacement",
          revenue: 0,
          direct_costs: 0,
          recharged_expenses: 0,
          vat_applicable: "Yes",
          job_type: "Project",
          start_date: "1-Feb-26",
          end_date: "28-Feb-26",
          raw_scalars: { "0": "Frekkel", "1": "Replacement", "32": 0, "34": "Yes", "35": "Project", "37": "1-Feb-26", "38": "28-Feb-26" },
          field_formulas: {},
          custom_formulas: {},
          extra_fields: {},
          cell_notes: {},
          field_notes: {},
        },
      ],
      pulse_job_invoices: [
        {
          id: invId,
          client_id: clientId,
          client_name: "DaysToPay Zero Tenant",
          job_id: jobId,
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          amount: 0,
          invoice_ref: "1168",
          send_date: "28-Feb-26",
          days_to_pay: 0,
          status: "Paid",
          raw_cells: [0, "1168", 46081, 0, "Paid", "", ""],
          field_formulas: {},
          cell_notes: {},
        },
      ],
    },
    supabaseOptions: { strictSchema: true },
    controlPlaneSource: "supabase",
  });

  const updRes = await updateInvoiceSlotDirect({
    clientSheetId: "c-dtp-zero",
    masterSheetId: "m-dtp-zero",
    clientName: "DaysToPay Zero Tenant",
    targetTab: "Confirmed",
    rowNum: 2,
    slotNum: 1,
    jobUuid: jobId,
    invoiceUuid: invId,
    invoice: {
      amount: 10400,
      invoiceNo: "1168",
      sentDate: "28-Feb-26",
      daysToPay: 0,
      status: "Paid",
    },
    updateJobRevenue: true,
    newJobRevenue: 10400,
  });
  assert.equal(updRes.handled, true);
  assert.equal(updRes.success, true);

  const rowAfter = supabase.__getRows("pulse_job_invoices").find((i) => i.id === invId);
  assert.equal(rowAfter.invoice_ref, "1168");
  assert.equal(rowAfter.amount, 10400);
  assert.equal(rowAfter.send_date, "28-Feb-26");
  assert.equal(rowAfter.days_to_pay, 0, "daysToPay: 0 must be preserved, not coerced to 30");
  assert.equal(rowAfter.status, "Paid");
});

test("Cat72.8 (Stream A): checkJobStructureErrors_ exempts first-class negative credit notes in retainer slot 2 while still flagging multiple positive invoices", async () => {
  clearCaches();
  const hdr = new Array(108).fill("");
  hdr[0] = "Client";
  hdr[1] = "Job Name";
  hdr[32] = "Revenue";
  hdr[35] = "Project / Retainer";
  hdr[37] = "Start Date";
  hdr[38] = "End Date";

  const parent = new Array(108).fill("");
  parent[0] = "Whitehall Resources";
  parent[1] = "RMO Outsourcing (US-only)";
  parent[32] = 1154.97;
  parent[35] = "Retainer";
  parent[37] = "1-Feb-26";
  parent[38] = "31-Dec-26";

  const childWithCn = new Array(108).fill("");
  childWithCn[0] = "Whitehall Resources";
  childWithCn[1] = "RMO Outsourcing (US-only)";
  childWithCn[41] = 1159.47;
  childWithCn[42] = "2155-1";
  childWithCn[43] = "3-Jun-26";
  childWithCn[44] = 9;
  childWithCn[45] = "Paid";
  childWithCn[48] = -9;
  childWithCn[49] = "2164-1";
  childWithCn[50] = "16-Jun-26";
  childWithCn[51] = 0;
  childWithCn[52] = "Paid";

  const alertsWithCn = await checkJobStructureErrors_("Thrive Recruitment Marketing", "sheet-thr", {
    confirmedDataWide: [hdr, parent, childWithCn],
  });
  assert.equal(alertsWithCn.length, 0, "Fixed retainer child row with positive invoice + negative credit note must not trigger job_structure_error");

  const childWithTwoPositive = [...childWithCn];
  childWithTwoPositive[48] = 500;
  childWithTwoPositive[49] = "9999";
  const alertsWithDupPos = await checkJobStructureErrors_("Thrive Recruitment Marketing", "sheet-thr", {
    confirmedDataWide: [hdr, parent, childWithTwoPositive],
  });
  assert.equal(alertsWithDupPos.length, 1, "Fixed retainer child row with two positive non-part-paid invoices must still trigger job_structure_error");
  assert.ok(alertsWithDupPos[0].detail.includes("multiple invoices"));
});
