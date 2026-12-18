import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const {
  evaluateOverdueInvoicesByClient_,
  evaluateStalePipelineJobsRows_,
} = await import("../../services/alertsOperationalViewsService.js");
const {
  assembleUnifiedPortalInvoices,
  computePortalInvoicesKpis,
} = await import("../../utils/portalInvoicesHelpers.js");
const {
  normalizeAccountingInvoiceDbRow,
} = await import("../../services/sharedHelpers.js");

test("Cat135.1: evaluateOverdueInvoicesByClient_ computes Net & Gross matching assembleUnifiedPortalInvoices + computePortalInvoicesKpis", () => {
  const todayDate = new Date(2026, 11, 15); // 2026-12-15
  const todayYmd = "2026-12-15";

  const clients = [
    { id: "c-uk", client_name: "Acme UK" },
    { id: "c-manual", client_name: "Manual Co" },
    { id: "c-us", client_name: "QB Agency" },
    { id: "c-clear", client_name: "Clear Co" },
  ];

  const tenantKeyInfoById = new Map([
    [
      "c-uk",
      {
        client_id: "c-uk",
        accounting_tool: "Xero",
        primary_currency: "GBP",
        currency_symbol: "£",
        thousands_separator: ",",
        vat_rate: 0.2,
        fy_start_date: "2026-04-01",
        automation_config: { invoiceNumberFormatting: "StripPre" },
      },
    ],
    [
      "c-manual",
      {
        client_id: "c-manual",
        accounting_tool: "None",
        primary_currency: "GBP",
        currency_symbol: "£",
        thousands_separator: ",",
        vat_rate: 0.2,
        fy_start_date: "2026-01-01",
      },
    ],
    [
      "c-us",
      {
        client_id: "c-us",
        accounting_tool: "QuickBooks",
        primary_currency: "USD",
        currency_symbol: "$",
        thousands_separator: ",",
        vat_rate: 0,
        fy_start_date: "2026-01-01",
        automation_config: { invoiceNumberFormatting: "StripPre" },
      },
    ],
    [
      "c-clear",
      {
        client_id: "c-clear",
        accounting_tool: "Xero",
        primary_currency: "GBP",
        currency_symbol: "£",
        thousands_separator: ",",
        vat_rate: 0.2,
        fy_start_date: "2026-04-01",
      },
    ],
  ]);

  const jobs = [
    // Acme UK: matched overdue invoice + part-paid + pre-pulse + paid-in-accounting
    {
      id: "j-uk-1",
      client_id: "c-uk",
      tab_type: "confirmed",
      sheet_row_num: 10,
      customer_name: "Alpha Ltd",
      job_name: "Brand Retainer",
      revenue: 5000,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "2026-10-01",
      end_date: "2026-12-31",
    },
    // Manual Co: no accounting link, overdue based on sendDate + days_to_pay
    {
      id: "j-man-1",
      client_id: "c-manual",
      tab_type: "confirmed",
      sheet_row_num: 5,
      customer_name: "Beta Co",
      job_name: "Manual Build",
      revenue: 1000,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "2026-10-01",
      end_date: "2026-11-30",
    },
    // QB Agency: USD base currency with EUR foreign invoice (or USD QuickBooks rate)
    {
      id: "j-us-1",
      client_id: "c-us",
      tab_type: "confirmed",
      sheet_row_num: 8,
      customer_name: "US Customer",
      job_name: "Advisory",
      revenue: 800,
      vat_applicable: "No",
      job_type: "Project",
      start_date: "2026-09-01",
      end_date: "2026-12-01",
    },
  ];

  const jobInvoices = [
    // Acme UK Sent slot matched to Xero INV-101 (Net 1000, Gross 1200, due 2026-11-20 => 25d overdue)
    {
      id: "ji-1",
      client_id: "c-uk",
      job_id: "j-uk-1",
      accounting_invoice_id: "acct-101",
      slot_index: 0,
      amount: 1000,
      invoice_ref: "101",
      send_date: "2026-10-20",
      days_to_pay: 30,
      status: "Sent",
    },
    // Acme UK Part-paid slot matched to Xero INV-102 (Net 2000, Gross 2400, Paid 600 => Gross due 1800, Net due 1500, due 2026-10-01 => 75d overdue)
    {
      id: "ji-2",
      client_id: "c-uk",
      job_id: "j-uk-1",
      accounting_invoice_id: "acct-102",
      slot_index: 1,
      amount: 2000,
      invoice_ref: "102",
      send_date: "2026-09-01",
      days_to_pay: 30,
      status: "Part-paid",
    },
    // Acme UK job slot still says Sent, but Xero says PAID -> NOT overdue
    {
      id: "ji-3",
      client_id: "c-uk",
      job_id: "j-uk-1",
      accounting_invoice_id: "acct-103",
      slot_index: 2,
      amount: 500,
      invoice_ref: "103",
      send_date: "2026-10-01",
      days_to_pay: 30,
      status: "Sent",
    },
    // Manual Co Sent invoice (send 2026-10-01 + 30d = 2026-10-31 => 45d overdue; Net 1000, estimated 20% VAT => Gross 1200)
    {
      id: "ji-man-1",
      client_id: "c-manual",
      job_id: "j-man-1",
      slot_index: 0,
      amount: 1000,
      invoice_ref: "MAN-1",
      send_date: "2026-10-01",
      days_to_pay: 30,
      status: "Sent",
    },
    // QB Agency Sent invoice
    {
      id: "ji-us-1",
      client_id: "c-us",
      job_id: "j-us-1",
      accounting_invoice_id: "acct-us-1",
      slot_index: 0,
      amount: 800,
      invoice_ref: "901",
      send_date: "2026-09-01",
      days_to_pay: 30,
      status: "Sent",
    },
  ];

  const accountingInvoices = [
    {
      id: "acct-101",
      client_id: "c-uk",
      external_id: "x-101",
      invoice_number: "INV-101",
      contact_name: "Alpha Ltd",
      issue_date: "2026-10-21",
      due_date: "2026-11-20",
      status: "AUTHORISED",
      invoice_type: "ACCREC",
      record_kind: "invoice",
      sub_total: 1000,
      tax_total: 200,
      total: 1200,
      amount_paid: 0,
      amount_due: 1200,
      currency_code: "GBP",
      currency_rate: 1,
    },
    {
      id: "acct-102",
      client_id: "c-uk",
      external_id: "x-102",
      invoice_number: "INV-102",
      contact_name: "Alpha Ltd",
      issue_date: "2026-09-01",
      due_date: "2026-10-01",
      status: "AUTHORISED",
      invoice_type: "ACCREC",
      record_kind: "invoice",
      sub_total: 2000,
      tax_total: 400,
      total: 2400,
      amount_paid: 600,
      amount_due: 1800,
      currency_code: "GBP",
      currency_rate: 1,
    },
    {
      id: "acct-103",
      client_id: "c-uk",
      external_id: "x-103",
      invoice_number: "INV-103",
      contact_name: "Alpha Ltd",
      issue_date: "2026-10-01",
      due_date: "2026-10-31",
      fully_paid_date: "2026-11-01",
      status: "PAID",
      invoice_type: "ACCREC",
      record_kind: "invoice",
      sub_total: 500,
      tax_total: 100,
      total: 600,
      amount_paid: 600,
      amount_due: 0,
      currency_code: "GBP",
      currency_rate: 1,
    },
    // Pre-Pulse invoice (before 2026-04-01) -> excluded just like PortalInvoicesView
    {
      id: "acct-pre",
      client_id: "c-uk",
      external_id: "x-pre",
      invoice_number: "INV-050",
      contact_name: "Legacy Ltd",
      issue_date: "2026-02-01",
      due_date: "2026-03-01",
      status: "AUTHORISED",
      invoice_type: "ACCREC",
      record_kind: "invoice",
      sub_total: 900,
      tax_total: 180,
      total: 1080,
      amount_paid: 0,
      amount_due: 1080,
      currency_code: "GBP",
      currency_rate: 1,
    },
    // Credit note -> excluded
    {
      id: "acct-cn",
      client_id: "c-uk",
      external_id: "x-cn",
      invoice_number: "CN-001",
      contact_name: "Alpha Ltd",
      issue_date: "2026-09-01",
      due_date: "2026-10-01",
      status: "AUTHORISED",
      invoice_type: "ACCRECCREDIT",
      record_kind: "invoice",
      sub_total: 100,
      tax_total: 20,
      total: 120,
      amount_paid: 0,
      amount_due: 120,
      currency_code: "GBP",
      currency_rate: 1,
    },
    // QB Agency: foreign EUR invoice converted to USD @ 1.25 (QB multiplies rate: 1000 * 1.25 = 1250)
    {
      id: "acct-us-1",
      client_id: "c-us",
      external_id: "qb-901",
      invoice_number: "INV-901",
      contact_name: "US Customer",
      issue_date: "2026-09-01",
      due_date: "2026-10-01",
      status: "Open",
      invoice_type: "INVOICE",
      record_kind: "invoice",
      sub_total: 1000,
      tax_total: 0,
      total: 1000,
      amount_paid: 0,
      amount_due: 1000,
      currency_code: "EUR",
      currency_rate: 1.25,
    },
  ];

  const result = evaluateOverdueInvoicesByClient_({
    clients,
    jobs,
    jobInvoices,
    accountingInvoices,
    tenantKeyInfoById,
    todayDate,
  });

  // Clear Co has 0 overdue -> omitted from byClient
  assert.equal(result.byClient.length, 3);
  assert.equal(result.summary.clientCount, 3);

  // Sorted by maxDaysOverdue desc -> QB Agency (75d, 1250) vs Acme UK (75d, 3000) -> Acme UK first (higher gross)
  assert.deepEqual(
    result.byClient.map((r) => r.clientName),
    ["Acme UK", "QB Agency", "Manual Co"]
  );

  const uk = result.byClient[0];
  assert.equal(uk.count, 2);
  assert.equal(uk.maxDaysOverdue, 75);
  assert.equal(uk.netAmountDue, 2500); // 1000 + 1500
  assert.equal(uk.grossAmountDue, 3000); // 1200 + 1800
  assert.equal(uk.currencyCode, "GBP");
  assert.equal(uk.currencySymbol, "£");
  assert.equal("sheetRow" in uk, false);

  const us = result.byClient[1];
  assert.equal(us.count, 1);
  assert.equal(us.netAmountDue, 1250);
  assert.equal(us.grossAmountDue, 1250);
  assert.equal(us.currencyCode, "USD");
  assert.equal(us.currencySymbol, "$");

  const man = result.byClient[2];
  assert.equal(man.count, 1);
  assert.equal(man.maxDaysOverdue, 45);
  assert.equal(man.netAmountDue, 1000);
  assert.equal(man.grossAmountDue, 1200);

  // Cross-check Acme UK against direct assembleUnifiedPortalInvoices + computePortalInvoicesKpis
  const ukNormalizedAcct = accountingInvoices
    .filter((r) => r.client_id === "c-uk")
    .map((rec) => {
      const detail = normalizeAccountingInvoiceDbRow(rec, { accountingTool: "Xero", baseCurrency: "GBP" });
      return {
        id: rec.id,
        invoiceId: detail.invoiceId,
        invoiceNumber: detail.invoiceNumber,
        contactName: detail.contactName,
        reference: "",
        job: "",
        lineSummary: "",
        lineCount: 0,
        invoiceType: detail.type,
        isCreditNote: detail.isCreditNote,
        issueDate: detail.issueDate,
        dueDate: detail.dueDate,
        fullyPaidDate: detail.fullyPaidDate,
        status: detail.status,
        currencyCode: detail.currencyCode,
        currencyRate: detail.currencyRate,
        subTotal: detail.subTotal,
        taxTotal: detail.taxTotal,
        total: detail.total,
        amountPaid: detail.amountPaid,
        amountDue: detail.amountDue,
        subTotalGbp: detail.subTotalGbp,
        taxTotalGbp: detail.taxTotalGbp,
        totalGbp: detail.totalGbp,
        amountPaidGbp: detail.amountPaidGbp,
        amountDueGbp: detail.amountDueGbp,
        rechargedAmountGbp: detail.rechargedAmountGbp,
      };
    });
  const ukConfirmedJobs = [
    {
      id: "j-uk-1",
      jobUuid: "j-uk-1",
      type: "Confirmed",
      client: "Alpha Ltd",
      jobName: "Brand Retainer",
      projectRetainer: "Project",
      startDate: "2026-10-01",
      endDate: "2026-12-31",
      vat: "Yes",
      revNum: 5000,
      dcNum: 0,
      rechargedExpenses: 0,
      invoices: jobInvoices
        .filter((ji) => ji.job_id === "j-uk-1")
        .map((ji) => ({
          ref: ji.invoice_ref,
          amount: ji.amount,
          sendDate: ji.send_date,
          days: ji.days_to_pay,
          status: ji.status,
          accountingInvoiceId: ji.accounting_invoice_id,
        })),
    },
  ];
  const unified = assembleUnifiedPortalInvoices({
    confirmedJobs: ukConfirmedJobs,
    pipelineJobs: [],
    accountingInvoices: ukNormalizedAcct,
    invFormatRule: "StripPre",
    excludeDeleted: true,
    tenantVatRate: 0.2,
    tenantCurrencyCode: "GBP",
    thousandsSeparator: ",",
    todayYmd,
    pulseStartYmd: "2026-04-01",
  });
  const kpis = computePortalInvoicesKpis(unified, { todayYmd, includePrePulse: false });
  assert.equal(uk.count, kpis.overdue.count);
  assert.equal(uk.netAmountDue, kpis.overdue.netAmount);
  assert.equal(uk.grossAmountDue, kpis.overdue.grossAmount);
});

test("Cat135.2: evaluateStalePipelineJobsRows_ flags start_date < today only and aggregates byClient", () => {
  const clientMap = new Map([
    ["c1", { id: "c1", client_name: "Studio One" }],
    ["c2", { id: "c2", client_name: "Euro Studio" }],
  ]);
  const tkiMap = new Map([
    ["c1", { client_id: "c1", primary_currency: "GBP", currency_symbol: "£", thousands_separator: "," }],
    ["c2", { client_id: "c2", primary_currency: "EUR", currency_symbol: "€", thousands_separator: "." }],
  ]);

  const res = evaluateStalePipelineJobsRows_({
    pipelineJobs: [
      {
        id: "p1",
        client_id: "c1",
        tab_type: "pipeline",
        customer_name: "Client A",
        job_name: "Past Start",
        revenue: 10000,
        recharged_expenses: 500,
        likelihood_pct: 50,
        start_date: "2026-11-01",
        copied_to_confirmed: "",
        updated_at: "2026-12-10T00:00:00Z", // recently updated, still stale because start_date passed
      },
      {
        id: "p2",
        client_id: "c1",
        tab_type: "pipeline",
        customer_name: "Client B",
        job_name: "Future Untouched",
        revenue: 20000,
        likelihood_pct: 80,
        start_date: "2027-03-01", // future start -> NOT stale
        copied_to_confirmed: "",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "p3",
        client_id: "c2",
        tab_type: "pipeline",
        customer_name: "EU Client",
        job_name: "EU Deal",
        revenue: 4000,
        likelihood_pct: 25,
        start_date: "2026-10-15",
        copied_to_confirmed: "",
      },
    ],
    clientMapById: clientMap,
    tenantKeyInfoById: tkiMap,
    todayDate: new Date(2026, 11, 12),
    isAdmin: false,
  });

  assert.equal(res.summary.totalCount, 2);
  assert.equal(res.summary.clientCount, 2);
  assert.equal(res.byClient[0].clientName, "Euro Studio");
  assert.equal(res.byClient[0].currencySymbol, "€");
  assert.equal(res.byClient[0].thousandsSeparator, ".");
  assert.equal(res.byClient[0].totalWeightedRevenue, 1000);
  assert.equal(res.byClient[1].clientName, "Studio One");
  assert.equal(res.byClient[1].totalRevenue, 10500);
  assert.equal(res.byClient[1].totalWeightedRevenue, 5250);
});

test("Cat135.3: HomeView, JobsView, InvoicesView, PortalInvoicesView & PMA legacy redirects satisfy contracts", () => {
  const jobsSrc = readRel("components/JobsView.jsx");
  assert.equal(jobsSrc.includes("initialFilter={initialFilter}"), true, "JobsView must forward initialFilter to PortalJobsView");
  assert.equal(jobsSrc.includes("initialFilterSeq={initialFilterSeq}"), true, "JobsView must forward initialFilterSeq to PortalJobsView");
  assert.equal(jobsSrc.includes("onFilterChange={onFilterChange}"), true, "JobsView must forward onFilterChange to PortalJobsView");

  const portalJobsSrc = readRel("components/portal/PortalJobsView.jsx");
  const isStaleMatch = portalJobsSrc.match(/const isJobStalePipeline = useCallback\([\s\S]*?\},[\s\n]*\[todayYmd\][\s\n]*\);/);
  assert.ok(isStaleMatch, "PortalJobsView must define isJobStalePipeline");
  assert.equal(isStaleMatch[0].includes("daysOld > 30"), false, "isJobStalePipeline must not check untouched > 30d");
  assert.equal(portalJobsSrc.includes("initialFilter"), true, "PortalJobsView must support initialFilter");
  assert.equal(portalJobsSrc.includes("initialFilterSeq"), true, "PortalJobsView must support initialFilterSeq");

  const invoicesSrc = readRel("components/InvoicesView.jsx");
  assert.equal(invoicesSrc.includes("initialSubTab"), true);
  assert.equal(invoicesSrc.includes("initialFilter"), true);
  assert.equal(invoicesSrc.includes("initialNavSeq"), true);

  const portalInvoicesSrc = readRel("components/portal/PortalInvoicesView.jsx");
  assert.equal(portalInvoicesSrc.includes("initialFilter"), true);
  assert.equal(portalInvoicesSrc.includes("initialFilterSeq"), true);
  assert.equal(portalInvoicesSrc.includes("onFilterChange"), true);

  const homeSrc = readRel("components/HomeView.jsx");
  assert.equal(homeSrc.includes("Overdue invoices"), true);
  assert.equal(homeSrc.includes("Stale pipeline"), true);
  assert.equal(homeSrc.includes(">Net<"), true);
  assert.equal(homeSrc.includes(">Gross<"), true);
  assert.equal(homeSrc.includes(">Weighted<"), true);
  assert.equal(homeSrc.includes(">Unweighted<"), true);
  assert.equal(homeSrc.includes("/pma?nav=invoices&subtab=byInvoiceNo&filter=overdue&client="), true);
  assert.equal(homeSrc.includes("/pma?nav=jobs&filter=stale_pipeline&client="), true);
  assert.equal(homeSrc.includes("APPTEST"), true);

  const pmaAlertsSrc = readRel("pages/PMA/alerts.jsx");
  const pmaIndexSrc = readRel("pages/PMA/index.jsx");
  assert.equal(pmaAlertsSrc.includes('"overdue"') && pmaAlertsSrc.includes('"stale"'), true);
  assert.equal(pmaIndexSrc.includes('"overdue"') && pmaIndexSrc.includes('"stale"'), true);
});
