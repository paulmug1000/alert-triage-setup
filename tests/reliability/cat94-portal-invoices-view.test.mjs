import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const {
  assembleUnifiedPortalInvoices,
  computePortalInvoicesKpis,
  filterAndSortPortalInvoices,
  parseInvoiceDateToYmd,
  formatInvoiceDateDdMmmYy,
  isAllDatesActionFilter,
} = await import("../../utils/portalInvoicesHelpers.js");

const appRoot = path.resolve(process.cwd());
const readRel = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");

test("Cat94.1: Assembles Confirmed (real + None placeholders), Pipeline (real only), Unassigned & Credit notes", () => {
  const confirmedJobs = [
    {
      id: "confirmed-2",
      jobUuid: "job-uuid-1",
      rowNumber: 2,
      type: "Confirmed",
      client: "Acme Corp",
      jobName: "Brand Refresh",
      projectRetainer: "Project",
      vat: "Yes",
      revenue: "10000",
      directCosts: "2000",
      rechargedExpenses: "0",
      startDate: "2026-12-01",
      endDate: "2027-01-31",
      invoices: [
        {
          amount: "4000",
          ref: "INV-1001",
          sendDate: "2026-12-05",
          days: "30",
          status: "Sent",
          ofWhichRechgd: "",
        },
        {
          amount: "6000",
          ref: "PLACE-INV-Jan27",
          sendDate: "2027-01-15",
          days: "30",
          status: "",
          ofWhichRechgd: "",
        },
      ],
    },
  ];

  const pipelineJobs = [
    {
      id: "pipeline-2",
      jobUuid: "job-uuid-pipe-1",
      rowNumber: 2,
      type: "Pipeline",
      client: "Beta Ltd",
      jobName: "Website Pitch",
      projectRetainer: "Project",
      vat: "Yes",
      revenue: "5000",
      directCosts: "0",
      rechargedExpenses: "0",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      invoices: [
        {
          amount: "1500",
          ref: "INV-1002",
          sendDate: "2026-12-03",
          days: "14",
          status: "Draft",
        },
        {
          amount: "3500",
          ref: "PLACE-INV-Dec26",
          sendDate: "2026-12-20",
          days: "30",
          status: "",
        },
      ],
    },
  ];

  const accountingInvoices = [
    {
      id: "acct-1",
      invoiceNumber: "INV-1001",
      contactName: "Acme Corp",
      reference: "PO-9988",
      lineSummary: "Discovery & strategy",
      lineCount: 2,
      invoiceType: "ACCREC",
      isCreditNote: false,
      issueDate: "2026-12-05",
      dueDate: "2027-01-04",
      fullyPaidDate: "",
      status: "AUTHORISED",
      currencyCode: "GBP",
      currencyRate: 1,
      subTotalGbp: 4000,
      taxTotalGbp: 800,
      totalGbp: 4800,
      amountPaidGbp: 0,
      amountDueGbp: 4800,
      rechargedAmountGbp: 0,
    },
    {
      id: "acct-2",
      invoiceNumber: "INV-1003",
      contactName: "Gamma Inc",
      reference: "Retainer Dec",
      lineSummary: "Monthly retainer",
      lineCount: 1,
      invoiceType: "ACCREC",
      isCreditNote: false,
      issueDate: "2026-11-01",
      dueDate: "2026-12-01",
      fullyPaidDate: "",
      status: "AUTHORISED",
      currencyCode: "GBP",
      currencyRate: 1,
      subTotalGbp: 2500,
      taxTotalGbp: 500,
      totalGbp: 3000,
      amountPaidGbp: 0,
      amountDueGbp: 3000,
      rechargedAmountGbp: 0,
    },
    {
      id: "acct-3",
      invoiceNumber: "CN-0010",
      contactName: "Gamma Inc",
      reference: "Credit adjustment",
      lineSummary: "Discount credit",
      lineCount: 1,
      invoiceType: "ACCRECCREDIT",
      isCreditNote: true,
      issueDate: "2026-11-15",
      dueDate: "2026-11-15",
      fullyPaidDate: "",
      status: "AUTHORISED",
      currencyCode: "GBP",
      currencyRate: 1,
      subTotalGbp: -500,
      taxTotalGbp: -100,
      totalGbp: -600,
      amountPaidGbp: 0,
      amountDueGbp: -600,
      rechargedAmountGbp: 0,
    },
    {
      id: "acct-void",
      invoiceNumber: "INV-9999",
      contactName: "Void Client",
      status: "VOIDED",
      subTotalGbp: 1000,
      taxTotalGbp: 200,
      totalGbp: 1200,
    },
  ];

  const rows = assembleUnifiedPortalInvoices({
    confirmedJobs,
    pipelineJobs,
    accountingInvoices,
    tenantVatRate: 0.2,
    todayYmd: "2026-12-12",
  });

  // Should have: INV-1001, placeholder Jan27, INV-1002 (Pipeline real), INV-1003 (Unassigned), CN-0010 (Credit note)
  // Pipeline placeholder and VOIDED accounting invoice must be excluded
  assert.equal(rows.length, 5);

  const inv1001 = rows.find((r) => r.invoiceNo === "INV-1001");
  assert.ok(inv1001);
  assert.equal(inv1001.status, "Sent");
  assert.equal(inv1001.netAmount, 4000);
  assert.equal(inv1001.vatAmount, 800);
  assert.equal(inv1001.grossAmount, 4800);
  assert.equal(inv1001.attachedJobs.length, 1);
  assert.equal(inv1001.attachedJobs[0].leftToInvoice, 6000);

  const phJan = rows.find((r) => r.isPlaceholder);
  assert.ok(phJan);
  assert.equal(phJan.status, "None");
  assert.equal(phJan.netAmount, 6000);
  assert.equal(phJan.vatAmount, 1200);
  assert.equal(phJan.grossAmount, 7200);
  assert.equal(phJan.vatEstimated, true);
  // Sibling cross-linking on Confirmed job
  assert.equal(inv1001.siblingInvoiceIdsByJob["confirmed-2"].length, 2);

  const pipeReal = rows.find((r) => r.invoiceNo === "INV-1002");
  assert.ok(pipeReal);
  assert.equal(pipeReal.status, "Draft");
  assert.equal(pipeReal.attachedJobs[0].type, "Pipeline");
  assert.equal(pipeReal.isOverdueToSend, true);
  assert.equal(pipeReal.overdueToSendDays, 9);

  const unassignedOverdue = rows.find((r) => r.invoiceNo === "INV-1003");
  assert.ok(unassignedOverdue);
  assert.equal(unassignedOverdue.isUnassigned, true);
  assert.equal(unassignedOverdue.isOverdue, true);
  assert.equal(unassignedOverdue.overdueDays, 11);

  const cn = rows.find((r) => r.invoiceNo === "CN-0010");
  assert.ok(cn);
  assert.equal(cn.isCreditNote, true);
  assert.equal(cn.isUnassigned, true);
  assert.equal(cn.isOverdue, false);
  assert.equal(cn.isOverdueToSend, false);
});

test("Cat94.2: Collapses part-paid tranches and multi-job split invoices into 1 row with all attached jobs", () => {
  const confirmedJobs = [
    {
      id: "confirmed-10",
      jobUuid: "job-a",
      rowNumber: 10,
      type: "Confirmed",
      client: "Delta Ltd",
      jobName: "Campaign A",
      projectRetainer: "Project",
      vat: "No",
      revenue: "6000",
      directCosts: "0",
      rechargedExpenses: "0",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      invoices: [
        { amount: "2000", ref: "INV-2001", sendDate: "2026-11-10", days: "30", status: "Part-paid (received)" },
        { amount: "4000", ref: "INV-2001", sendDate: "2026-11-10", days: "45", status: "Part-paid (balance)" },
      ],
    },
    {
      id: "confirmed-11",
      jobUuid: "job-b",
      rowNumber: 11,
      type: "Confirmed",
      client: "Delta Ltd",
      jobName: "Campaign B",
      projectRetainer: "Project",
      vat: "No",
      revenue: "4000",
      directCosts: "0",
      rechargedExpenses: "0",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      invoices: [
        { amount: "4000", ref: "INV-2001", sendDate: "2026-11-10", days: "45", status: "Sent" },
      ],
    },
  ];

  const accountingInvoices = [
    {
      id: "acct-2001",
      invoiceNumber: "INV-2001",
      contactName: "Delta Ltd",
      reference: "Split Master",
      invoiceType: "ACCREC",
      issueDate: "2026-11-10",
      dueDate: "2026-12-10",
      status: "AUTHORISED",
      currencyCode: "GBP",
      currencyRate: 1,
      subTotalGbp: 10000,
      taxTotalGbp: 0,
      totalGbp: 10000,
      amountPaidGbp: 2000,
      amountDueGbp: 8000,
    },
  ];

  const rows = assembleUnifiedPortalInvoices({
    confirmedJobs,
    pipelineJobs: [],
    accountingInvoices,
    tenantVatRate: 0.2,
    todayYmd: "2026-12-12",
  });

  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.invoiceNo, "INV-2001");
  assert.equal(row.status, "Part-paid");
  assert.equal(row.isMultiJobSplit, true);
  assert.equal(row.attachedJobs.length, 2);
  assert.equal(row.attachedJobs[0].allocatedNetAmount, 6000);
  assert.equal(row.attachedJobs[1].allocatedNetAmount, 4000);
  assert.equal(row.netAmount, 10000);
  assert.equal(row.paidNetAmount, 2000);
  assert.equal(row.balanceNetAmount, 8000);
  assert.equal(row.percentPaid, 20);
  // Balance tranche edited days (45d) drives expected payment date: 2026-11-10 + 45d = 2026-12-25
  assert.equal(row.daysToPay, 45);
  assert.equal(row.paymentDate, "2026-12-25");
  assert.equal(row.isOverdue, false);
});

test("Cat94.3: Default filter/sort (1st of month onwards, sendDateAsc), all-dates widening, and Option A KPIs", () => {
  const sampleRows = [
    {
      id: "r1",
      invoiceNo: "INV-01",
      client: "Alpha",
      displayDescription: "Old overdue",
      netAmount: 1000,
      vatAmount: 200,
      grossAmount: 1200,
      paidNetAmount: 0,
      balanceNetAmount: 1000,
      paidGrossAmount: 0,
      balanceGrossAmount: 1200,
      status: "Sent",
      sendDate: "2026-11-05",
      daysToPay: 30,
      paymentDate: "2026-12-05",
      paymentDateKind: "due",
      isOverdue: true,
      overdueDays: 7,
      isOverdueToSend: false,
      isUnassigned: false,
      isCreditNote: false,
      attachedJobs: [{ jobId: "j1", displayJobName: "J1" }],
      _searchText: "inv-01 alpha old overdue j1",
    },
    {
      id: "r2",
      invoiceNo: "INV-02",
      client: "Beta",
      displayDescription: "Dec paid",
      netAmount: 3000,
      vatAmount: 600,
      grossAmount: 3600,
      paidNetAmount: 3000,
      balanceNetAmount: 0,
      paidGrossAmount: 3600,
      balanceGrossAmount: 0,
      status: "Paid",
      sendDate: "2026-12-02",
      daysToPay: 8,
      paymentDate: "2026-12-10",
      paymentDateKind: "actual",
      isOverdue: false,
      overdueDays: 0,
      isOverdueToSend: false,
      isUnassigned: false,
      isCreditNote: false,
      attachedJobs: [{ jobId: "j2", displayJobName: "J2" }],
      _searchText: "inv-02 beta dec paid j2",
    },
    {
      id: "r3",
      invoiceNo: "",
      client: "Gamma",
      displayDescription: "Dec scheduled",
      netAmount: 1500,
      vatAmount: 300,
      grossAmount: 1800,
      paidNetAmount: 0,
      balanceNetAmount: 1500,
      paidGrossAmount: 0,
      balanceGrossAmount: 1800,
      status: "None",
      sendDate: "2026-12-20",
      daysToPay: 30,
      paymentDate: "2027-01-19",
      paymentDateKind: "due",
      isOverdue: false,
      overdueDays: 0,
      isOverdueToSend: false,
      isUnassigned: false,
      isCreditNote: false,
      isPlaceholder: true,
      attachedJobs: [{ jobId: "j3", displayJobName: "J3" }],
      _searchText: "scheduled gamma dec scheduled j3",
    },
    {
      id: "r4",
      invoiceNo: "",
      client: "Delta",
      displayDescription: "Future Jan scheduled",
      netAmount: 5000,
      vatAmount: 1000,
      grossAmount: 6000,
      paidNetAmount: 0,
      balanceNetAmount: 5000,
      paidGrossAmount: 0,
      balanceGrossAmount: 6000,
      status: "None",
      sendDate: "2027-01-15",
      daysToPay: 30,
      paymentDate: "2027-02-14",
      paymentDateKind: "due",
      isOverdue: false,
      overdueDays: 0,
      isOverdueToSend: false,
      isUnassigned: false,
      isCreditNote: false,
      isPlaceholder: true,
      attachedJobs: [{ jobId: "j4", displayJobName: "J4" }],
      _searchText: "scheduled delta future jan scheduled j4",
    },
  ];

  // Default fromMonthStart keeps >= 2026-12-01 (including Jan 2027) and sorts sendDateAsc
  const def = filterAndSortPortalInvoices(sampleRows, {
    filter: "all",
    period: "fromMonthStart",
    sort: "sendDateAsc",
    todayYmd: "2026-12-12",
  });
  assert.deepEqual(def.map((r) => r.id), ["r2", "r3", "r4"]);

  // Overdue filter automatically looks across ALL dates (includes r1 from Nov)
  assert.equal(isAllDatesActionFilter("overdue"), true);
  const overdueRows = filterAndSortPortalInvoices(sampleRows, {
    filter: "overdue",
    period: "fromMonthStart",
    sort: "sendDateAsc",
    todayYmd: "2026-12-12",
  });
  assert.deepEqual(overdueRows.map((r) => r.id), ["r1"]);

  // Option A KPI cards: Invoiced this month strictly includes Dec raised (r2 = 3000),
  // strictly excludes Nov (r1) and future Jan (r4), and shows Dec scheduled (r3 = 1500)
  const kpis = computePortalInvoicesKpis(sampleRows, {
    period: "fromMonthStart",
    todayYmd: "2026-12-12",
  });
  assert.equal(kpis.invoicedPeriod.title, "Invoiced this month");
  assert.equal(kpis.invoicedPeriod.netAmount, 3000);
  assert.equal(kpis.invoicedPeriod.count, 1);
  assert.equal(kpis.invoicedPeriod.scheduledNet, 1500);
  assert.equal(kpis.invoicedPeriod.scheduledCount, 1);
  assert.equal(kpis.awaitingPayment.netAmount, 1000);
  assert.equal(kpis.overdue.netAmount, 1000);
  assert.equal(kpis.overdue.count, 1);

  // Date helpers sanity
  assert.equal(parseInvoiceDateToYmd("05/12/2026"), "2026-12-05");
  assert.equal(formatInvoiceDateDdMmmYy("2026-12-05"), "05-Dec-26");
});

test("Cat94.4: PortalShell placement, API security guards, and Rule 11/13 structural checks", () => {
  const shellSrc = readRel("components/portal/PortalShell.jsx");
  const jobsDesktopIdx = shellSrc.indexOf('getPortalViewHref("jobs")');
  const invDesktopIdx = shellSrc.indexOf('getPortalViewHref("invoices")');
  const contrDesktopIdx = shellSrc.indexOf('getPortalViewHref("contractors")');
  assert.ok(jobsDesktopIdx > 0 && invDesktopIdx > jobsDesktopIdx && contrDesktopIdx > invDesktopIdx, "Invoices must sit under Jobs and above Contractors in desktop Key data menu");
  assert.ok(shellSrc.includes('"invoices"'), "Key data active group must include invoices");

  const apiSrc = readRel("pages/api/portal/invoices.js");
  assert.ok(apiSrc.includes("resolveLiveSessionUser"), "API route must verify live session");
  assert.ok(apiSrc.includes("checkRateLimit"), "API route must rate limit");
  assert.ok(apiSrc.includes("resolveAuthorizedApiTenant"), "API route must enforce tenant binding");
  assert.ok(apiSrc.includes("assertClientPortalLive"), "API route must enforce setup holding gate");
  assert.ok(apiSrc.includes("sanitizeSpreadsheetTerms"), "API route must sanitize non-admin errors");

  const viewSrc = readRel("components/portal/PortalInvoicesView.jsx");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(viewSrc), "PortalInvoicesView must not contain decorative emojis");

  // Regression guard: no hook dependency array in pages/portal/index.jsx may reference a fetch* const before its declaration
  const portalPageSrc = readRel("pages/portal/index.jsx");
  const fetchFns = [
    "fetchPayload",
    "fetchPerformance",
    "fetchCashflow",
    "fetchKeyData",
    "fetchInvoices",
    "fetchBudget",
    "fetchLeadSourceAnalysis",
  ];
  for (const fnName of fetchFns) {
    const declMatch = new RegExp(`const\\s+${fnName}\\s*=\\s*useCallback\\s*\\(`).exec(portalPageSrc);
    assert.ok(declMatch, `Expected ${fnName} declaration in pages/portal/index.jsx`);
    const beforeDecl = portalPageSrc.slice(0, declMatch.index);
    const hookDepsRe = /(?:useEffect|useCallback|useMemo)\s*\([\s\S]*?,\s*\[([^\]]*)\]\s*\)/g;
    let hm;
    while ((hm = hookDepsRe.exec(beforeDecl)) !== null) {
      assert.ok(
        !new RegExp(`\\b${fnName}\\b`).test(hm[1]),
        `Hook dependency array before ${fnName} declaration must not reference ${fnName} (TDZ crash)`
      );
    }
  }
});
