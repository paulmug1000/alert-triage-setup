import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const {
  assembleUnifiedPortalInvoices,
  computePortalInvoicesKpis,
  computePortalJobsKpis,
  evaluatePortalJobCompletion,
  filterAndSortPortalInvoices,
  findAllTimeJobsTodayAnchorIndex,
  findAllTimeMonthStartAnchorIndex,
  matchesJobActiveInPeriod,
  parseInvoiceDateToYmd,
  formatInvoiceDateDdMmmYy,
  formatJobDateRangeLabel,
  isAllDatesActionFilter,
  resolveKeyDataCurrentFyBounds,
} = await import("../../utils/portalInvoicesHelpers.js");

const { VIEW_ALLOWED_PARAM_KEYS } = await import("../../utils/portalUrlState.js");

const appRoot = path.resolve(process.cwd());
const readRel = (rel) => readModuleFamilySource(appRoot, rel);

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
  assert.equal(inv1001.attachedJobs[0].dateRangeLabel, "01-Dec-26 – 31-Jan-27");
  assert.equal(inv1001.attachedJobs[0].monthLabel, "");

  const phJan = rows.find((r) => r.isPlaceholder);
  assert.ok(phJan);
  assert.equal(phJan.status, "None");
  assert.equal(phJan.displayRef, "Placeholder");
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
  // Overdue uses accountingDueDate (2026-12-10) rather than expected payment date (2026-12-25)
  assert.equal(row.daysToPay, 45);
  assert.equal(row.paymentDate, "2026-12-25");
  assert.equal(row.accountingDueDate, "2026-12-10");
  assert.equal(row.isOverdue, true);
  assert.equal(row.overdueDays, 2);

  // Sent invoice without accounting due date falls back to expected payment date for overdue calculation
  const fallbackRows = assembleUnifiedPortalInvoices({
    confirmedJobs: [
      {
        id: "confirmed-fallback",
        jobUuid: "job-fb",
        rowNumber: 12,
        type: "Confirmed",
        client: "Fallback Ltd",
        jobName: "Audit",
        projectRetainer: "Project",
        vat: "No",
        revenue: "1000",
        directCosts: "0",
        rechargedExpenses: "0",
        startDate: "2026-11-01",
        endDate: "2026-11-30",
        invoices: [{ amount: "1000", ref: "INV-2099", sendDate: "2026-11-01", days: "30", status: "Sent" }],
      },
    ],
    pipelineJobs: [],
    accountingInvoices: [],
    tenantVatRate: 0.2,
    todayYmd: "2026-12-12",
  });
  assert.equal(fallbackRows[0].paymentDate, "2026-12-01");
  assert.equal(fallbackRows[0].isOverdue, true);
  assert.equal(fallbackRows[0].overdueDays, 11);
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

  // Default thisMonth keeps only 2026-12-01..2026-12-31 (excludes Nov r1 and Jan r4) and sorts sendDateAsc
  const def = filterAndSortPortalInvoices(sampleRows, {
    filter: "all",
    period: "thisMonth",
    sort: "sendDateAsc",
    todayYmd: "2026-12-12",
  });
  assert.deepEqual(def.map((r) => r.id), ["r2", "r3"]);

  // All time includes all dates sorted sendDateAsc, and anchor finder points to 1st of current month (r2: 2026-12-02)
  const allTimeAsc = filterAndSortPortalInvoices(sampleRows, {
    filter: "all",
    period: "all",
    sort: "sendDateAsc",
    todayYmd: "2026-12-12",
  });
  assert.deepEqual(allTimeAsc.map((r) => r.id), ["r1", "r2", "r3", "r4"]);
  assert.equal(
    findAllTimeMonthStartAnchorIndex(allTimeAsc, { sort: "sendDateAsc", todayYmd: "2026-12-12" }),
    1
  );

  // When sorted descending by sendDate, anchor points to latest row within current month (r3)
  const allTimeDesc = filterAndSortPortalInvoices(sampleRows, {
    filter: "all",
    period: "all",
    sort: "sendDateDesc",
    todayYmd: "2026-12-12",
  });
  assert.equal(
    findAllTimeMonthStartAnchorIndex(allTimeDesc, { sort: "sendDateDesc", todayYmd: "2026-12-12" }),
    1
  );
  // If no rows exist on or after 1st of month, anchor falls back cleanly to latest row
  assert.equal(
    findAllTimeMonthStartAnchorIndex([sampleRows[0]], { sort: "sendDateAsc", todayYmd: "2026-12-12" }),
    0
  );

  // Overdue filter automatically looks across ALL dates (includes r1 from Nov)
  assert.equal(isAllDatesActionFilter("overdue"), true);
  const overdueRows = filterAndSortPortalInvoices(sampleRows, {
    filter: "overdue",
    period: "thisMonth",
    sort: "sendDateAsc",
    todayYmd: "2026-12-12",
  });
  assert.deepEqual(overdueRows.map((r) => r.id), ["r1"]);

  // Option A KPI cards: Invoiced this month strictly includes Dec raised (r2 = 3000),
  // strictly excludes Nov (r1) and future Jan (r4), and shows Dec scheduled (r3 = 1500)
  const kpis = computePortalInvoicesKpis(sampleRows, {
    period: "thisMonth",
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
  assert.ok(apiSrc.includes("p._schemaV === 6") && apiSrc.includes("getTodayLocalIsoDate()"), "API route must validate _schemaV === 6 and same-day todayYmd freshness");

  const svcSrc = readRel("services/portalInvoicesService.js");
  const svcSchemaMatch = svcSrc.match(/_schemaV:\s*(\d+)/);
  assert.ok(svcSchemaMatch, "services/portalInvoicesService.js must declare _schemaV");
  const expectedSchemaV = svcSchemaMatch[1];
  const portalIdxSrc = readRel("pages/portal/index.jsx");
  const useInvoicesSrc = readRel("hooks/useInvoices.js");
  assert.ok(apiSrc.includes(`p._schemaV === ${expectedSchemaV}`), `pages/api/portal/invoices.js must match _schemaV === ${expectedSchemaV}`);
  assert.ok(portalIdxSrc.includes(`invoicesData._schemaV !== ${expectedSchemaV}`), `pages/portal/index.jsx must match invoicesData._schemaV !== ${expectedSchemaV}`);
  assert.ok(
    useInvoicesSrc.includes(`cached?.data?._schemaV === ${expectedSchemaV}`) && !useInvoicesSrc.includes("_schemaV === 5"),
    `hooks/useInvoices.js must match cached?.data?._schemaV === ${expectedSchemaV} with zero stale _schemaV === 5 checks`
  );

  const viewSrc = readRel("components/portal/PortalInvoicesView.jsx");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(viewSrc), "PortalInvoicesView must not contain decorative emojis");
  assert.ok(!viewSrc.includes("{filteredInvoices.length} shown"), "PortalInvoicesView must not render the 'xx shown' pill");
  assert.ok(!viewSrc.includes("<PlaceholderPill"), "PortalInvoicesView main list must show plain 'Placeholder' instead of auto/manual");
  assert.ok(viewSrc.includes(">\n                              Placeholder\n"), "PortalInvoicesView must render 'Placeholder' pill for placeholders");
  assert.ok(viewSrc.includes("formatJobDateRangeLabel("), "PortalInvoicesView must include client-side fallback for job dateRangeLabel");
  assert.ok(!viewSrc.includes("aj.monthLabel"), "PortalInvoicesView must not display single-month aj.monthLabel under job names");
  assert.ok(viewSrc.includes("Time period:"), "PortalInvoicesView dropdown label must be 'Time period:'");
  assert.ok(!viewSrc.includes("From 1st of month"), "PortalInvoicesView must remove 'From 1st of month' option");
  assert.ok(viewSrc.includes("All time"), "PortalInvoicesView must include 'All time' option");
  assert.ok(viewSrc.includes('|| "all"'), "PortalInvoicesView must default period to all");
  assert.ok(viewSrc.includes("Blank status"), "PortalInvoicesView must label none filter pill as Blank status");
  assert.ok(viewSrc.includes("Show paid invoices"), "PortalInvoicesView must expose Show paid invoices toggle");
  assert.ok(viewSrc.includes("nextMonth"), "PortalInvoicesView must include Next month option");
  assert.ok(
    /canAssignInvoices\s*=\s*Boolean\([\s\S]*role\s*===\s*"ClientManager"/.test(viewSrc) &&
      /showUnassignedPill\s*=\s*Boolean\(\s*canAssignInvoices\s*&&/.test(viewSrc) &&
      viewSrc.includes("return canAssignInvoices ? raw : raw.filter((inv) => !inv?.isUnassigned);"),
    "PortalInvoicesView must gate Unassigned pill and unassigned items by Admin/ClientManager role rather than embedded URL"
  );
  assert.ok(!/Needs attention[\s\S]{0,1600}Unassigned \(/.test(viewSrc), "PortalInvoicesView KPI Card 4 must not render Unassigned button");
  assert.ok(viewSrc.includes("data-month-start-anchor"), "PortalInvoicesView must wire month-start scroll anchor");
  assert.ok(viewSrc.includes("findAllTimeMonthStartAnchorIndex"), "PortalInvoicesView must use findAllTimeMonthStartAnchorIndex");
  const periodCtrlIdx = viewSrc.indexOf('id="portal-invoices-period"');
  const filterContainerIdx = viewSrc.indexOf('className="portal-filter-container"');
  assert.ok(periodCtrlIdx > 0 && filterContainerIdx > periodCtrlIdx, "Time period selector must be positioned prominently above filter pills on the left");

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

test("Cat94.5: Applies Pulse invFormatRule (StripPre/Right4), placeholder convention, and Variable Retainer series date ranges", () => {
  const confirmedJobs = [
    {
      id: "confirmed-var-1",
      jobUuid: "job-var-apr",
      rowNumber: 20,
      type: "Confirmed",
      client: "Omega Ltd",
      jobName: "SEO Retainer - Apr 2026",
      projectRetainer: "Retainer",
      isVariableRetainer: true,
      varRetainerMeta: { seriesName: "SEO Retainer", noEndDate: true },
      vat: "Yes",
      revenue: "2000",
      directCosts: "0",
      rechargedExpenses: "0",
      startDate: "2026-04-01",
      endDate: "2026-04-30",
      noEndDate: false,
      invoices: [
        { amount: "2000", ref: "0849", sendDate: "2026-04-28", days: "30", status: "Paid" },
      ],
    },
    {
      id: "confirmed-var-2",
      jobUuid: "job-var-may",
      rowNumber: 21,
      type: "Confirmed",
      client: "Omega Ltd",
      jobName: "SEO Retainer - May 2026",
      projectRetainer: "Retainer",
      isVariableRetainer: true,
      varRetainerMeta: { seriesName: "SEO Retainer", noEndDate: true },
      vat: "Yes",
      revenue: "2000",
      directCosts: "0",
      rechargedExpenses: "0",
      startDate: "2026-05-01",
      endDate: "2026-05-31",
      noEndDate: false,
      invoices: [
        { amount: "2000", ref: "", sendDate: "2026-05-28", days: "30", status: "" },
      ],
    },
  ];

  const accountingInvoices = [
    {
      id: "acct-849",
      invoiceNumber: "INV-0849",
      contactName: "Omega Ltd",
      reference: "SEO Apr",
      invoiceType: "ACCREC",
      issueDate: "2026-04-28",
      dueDate: "2026-05-28",
      fullyPaidDate: "2026-05-10",
      status: "PAID",
      currencyCode: "GBP",
      currencyRate: 1,
      subTotalGbp: 2000,
      taxTotalGbp: 400,
      totalGbp: 2400,
      amountPaidGbp: 2400,
      amountDueGbp: 0,
    },
    {
      id: "acct-850",
      invoiceNumber: "INV-0850",
      contactName: "Omega Ltd",
      reference: "Extra audit",
      invoiceType: "ACCREC",
      issueDate: "2026-05-15",
      dueDate: "2026-06-14",
      status: "AUTHORISED",
      currencyCode: "GBP",
      currencyRate: 1,
      subTotalGbp: 1000,
      taxTotalGbp: 200,
      totalGbp: 1200,
      amountPaidGbp: 0,
      amountDueGbp: 1200,
    },
  ];

  const rowsStripPre = assembleUnifiedPortalInvoices({
    confirmedJobs,
    pipelineJobs: [],
    accountingInvoices,
    invFormatRule: "StripPre",
    todayYmd: "2026-06-01",
  });

  const paid849 = rowsStripPre.find((r) => r.invoiceNo === "0849");
  assert.ok(paid849, "StripPre must format INV-0849 to 0849");
  assert.equal(paid849.displayRef, "0849");
  assert.ok(paid849._searchText.includes("inv-0849"), "Search must still match raw accounting number INV-0849");
  assert.equal(paid849.attachedJobs[0].displayJobName, "SEO Retainer");
  assert.equal(paid849.attachedJobs[0].dateRangeLabel, "01-Apr-26 – No end date");

  const unassigned850 = rowsStripPre.find((r) => r.invoiceNo === "0850");
  assert.ok(unassigned850, "Unassigned invoice must also follow StripPre rule (0850)");
  assert.equal(unassigned850.displayRef, "0850");

  const manualPh = rowsStripPre.find((r) => r.isPlaceholder);
  assert.ok(manualPh);
  assert.equal(manualPh.isAutoPlaceholder, false);
  assert.equal(manualPh.displayRef, "Placeholder");
  assert.equal(manualPh.attachedJobs[0].dateRangeLabel, "01-Apr-26 – No end date");

  const rowsRight4 = assembleUnifiedPortalInvoices({
    confirmedJobs,
    pipelineJobs: [],
    accountingInvoices,
    invFormatRule: "Right4",
    todayYmd: "2026-06-01",
  });
  assert.ok(rowsRight4.some((r) => r.displayRef === "0850"));
  assert.equal(formatJobDateRangeLabel({ startDate: "2026-10-01", endDate: "2027-03-31" }), "01-Oct-26 – 31-Mar-27");
  assert.equal(formatJobDateRangeLabel({ startDate: "2026-04-01", noEndDate: true }), "01-Apr-26 – No end date");
});

test("Cat94.6: Hydration safety — single-node <title> children across pages/components and post-mount URL hydration in PortalInvoicesView", () => {
  const roots = ["pages", "components"];
  const jsxFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(js|jsx|ts|tsx)$/.test(entry.name)) jsxFiles.push(full);
    }
  };
  for (const r of roots) walk(path.join(appRoot, r));

  const violations = [];
  const titleRe = /<title\b[^>]*>([\s\S]*?)<\/title>/g;
  for (const filePath of jsxFiles) {
    const src = fs.readFileSync(filePath, "utf8");
    let m;
    while ((m = titleRe.exec(src)) !== null) {
      const inner = m[1].trim();
      if (!inner.includes("{")) continue;
      const isSingleExpr = inner.startsWith("{") && inner.endsWith("}") && !inner.slice(1, -1).includes("}{");
      if (!isSingleExpr) {
        violations.push(`${path.relative(appRoot, filePath)} => ${JSON.stringify(inner)}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `No JSX <title> may pass array children (React 19 SSR/client hydration mismatch): ${violations.join("; ")}`
  );

  const viewSrc = readRel("components/portal/PortalInvoicesView.jsx");
  assert.ok(!/useState\s*\(\s*\(\)\s*=>[\s\S]{0,120}readPortalSearchParams\s*\(/.test(viewSrc), "PortalInvoicesView must hydrate URL search params post-mount to avoid SSR mismatch");
  assert.ok(viewSrc.includes("urlHydratedKey"), "PortalInvoicesView must guard URL sync behind urlHydratedKey");
});

test("Cat94.7: Pre-Pulse cutoff excludes Year 0 invoices by default and surfaces Pre-Pulse badge when enabled", () => {
  const rows = assembleUnifiedPortalInvoices({
    confirmedJobs: [],
    pipelineJobs: [],
    accountingInvoices: [
      {
        id: "pre-1",
        invoiceNumber: "INV-0100",
        contactName: "Legacy Client",
        reference: "Year 0 retainer",
        invoiceType: "ACCREC",
        issueDate: "2025-02-15",
        dueDate: "2025-03-17",
        fullyPaidDate: "2025-03-01",
        status: "PAID",
        currencyCode: "GBP",
        currencyRate: 1,
        subTotalGbp: 1200,
        taxTotalGbp: 240,
        totalGbp: 1440,
        amountPaidGbp: 1440,
        amountDueGbp: 0,
      },
      {
        id: "pre-2",
        invoiceNumber: "INV-0101",
        contactName: "Legacy Unpaid",
        reference: "Year 0 old debt",
        invoiceType: "ACCREC",
        issueDate: "2025-03-01",
        dueDate: "2025-03-31",
        status: "AUTHORISED",
        currencyCode: "GBP",
        currencyRate: 1,
        subTotalGbp: 500,
        taxTotalGbp: 100,
        totalGbp: 600,
        amountPaidGbp: 0,
        amountDueGbp: 600,
      },
      {
        id: "live-1",
        invoiceNumber: "INV-0200",
        contactName: "Live Client",
        reference: "Pulse work",
        invoiceType: "ACCREC",
        issueDate: "2026-04-10",
        dueDate: "2026-05-10",
        status: "AUTHORISED",
        currencyCode: "GBP",
        currencyRate: 1,
        subTotalGbp: 2500,
        taxTotalGbp: 500,
        totalGbp: 3000,
        amountPaidGbp: 0,
        amountDueGbp: 3000,
      },
    ],
    pulseStartYmd: "2025-04-01",
    todayYmd: "2026-12-12",
  });

  const pre1 = rows.find((r) => r.invoiceNo === "INV-0100");
  const pre2 = rows.find((r) => r.invoiceNo === "INV-0101");
  const live1 = rows.find((r) => r.invoiceNo === "INV-0200");
  assert.equal(pre1.isPrePulse, true);
  assert.equal(pre2.isPrePulse, true);
  assert.equal(live1.isPrePulse, false);

  // Excluded by default across All time, Overdue, Unassigned, and KPIs
  const defaultAllTime = filterAndSortPortalInvoices(rows, { period: "all", todayYmd: "2026-12-12" });
  assert.deepEqual(defaultAllTime.map((r) => r.invoiceNo), ["INV-0200"]);

  const defaultOverdue = filterAndSortPortalInvoices(rows, { filter: "overdue", todayYmd: "2026-12-12" });
  assert.deepEqual(defaultOverdue.map((r) => r.invoiceNo), ["INV-0200"]);

  const defaultKpis = computePortalInvoicesKpis(rows, { period: "all", todayYmd: "2026-12-12" });
  assert.equal(defaultKpis.awaitingPayment.count, 1);
  assert.equal(defaultKpis.needsAttention.unassignedCount, 1);

  // Included when includePrePulse: true, without polluting actionable Unassigned count
  const withPreAllTime = filterAndSortPortalInvoices(rows, {
    period: "all",
    includePrePulse: true,
    todayYmd: "2026-12-12",
  });
  assert.equal(withPreAllTime.length, 3);

  const withPreUnassignedOnly = filterAndSortPortalInvoices(rows, {
    filter: "unassigned",
    includePrePulse: true,
    todayYmd: "2026-12-12",
  });
  assert.deepEqual(withPreUnassignedOnly.map((r) => r.invoiceNo), ["INV-0200"]);

  const withPreKpis = computePortalInvoicesKpis(rows, {
    period: "all",
    includePrePulse: true,
    todayYmd: "2026-12-12",
  });
  assert.equal(withPreKpis.needsAttention.unassignedCount, 1);
});

test("Cat94.8: Jobs helpers evaluate completion, active-period overlap, KPIs, and today anchor index", () => {
  const completedProject = {
    id: "j-comp",
    type: "Confirmed",
    client: "Alpha Ltd",
    jobName: "Finished & paid website",
    projectRetainer: "Project",
    revenue: "5000",
    directCosts: "1000",
    rechargedExpenses: "0",
    startDate: "2026-06-01",
    endDate: "2026-08-31",
    invoices: [{ ref: "INV-1", amount: "5000", status: "Paid", sendDate: "2026-08-15" }],
  };
  const endedUnpaidProject = {
    id: "j-unpaid",
    type: "Confirmed",
    client: "Beta Ltd",
    jobName: "Finished but awaiting payment",
    projectRetainer: "Project",
    revenue: "3000",
    directCosts: "0",
    rechargedExpenses: "0",
    startDate: "2026-09-01",
    endDate: "2026-10-31",
    invoices: [{ ref: "INV-2", amount: "3000", status: "Sent", sendDate: "2026-10-31" }],
  };
  const endedToInvoiceProject = {
    id: "j-to-inv",
    type: "Confirmed",
    client: "Gamma Ltd",
    jobName: "Finished with remaining invoice",
    projectRetainer: "Project",
    revenue: "4000",
    directCosts: "500",
    rechargedExpenses: "0",
    startDate: "2026-11-01",
    endDate: "2026-11-30",
    invoices: [{ ref: "INV-3", amount: "2000", status: "Paid", sendDate: "2026-11-01" }],
  };
  const openEndedSeries = {
    id: "j-var-open",
    type: "Confirmed",
    client: "Delta Ltd",
    jobName: "Ongoing retainer",
    projectRetainer: "Retainer",
    revNum: 1500,
    startDate: "2026-01-01",
    endDate: "No end date",
    noEndDate: true,
    isVariableRetainerSeries: true,
    varSeriesMonths: [
      { startDate: "2026-11-01", revNum: 1500, rechargedExpenses: 0, invoices: [{ ref: "INV-4", amount: "1500", status: "Paid", sendDate: "2026-11-28" }] },
      { startDate: "2026-12-01", revNum: 1500, rechargedExpenses: 0, invoices: [{ ref: "PLACE-1", amount: "1500", status: "None", sendDate: "2026-12-28" }] },
      { startDate: "2027-01-01", revNum: 1500, rechargedExpenses: 0, invoices: [] },
    ],
  };
  const futurePipeline = {
    id: "j-pipe",
    type: "Pipeline",
    client: "Epsilon Ltd",
    jobName: "Upcoming pitch",
    projectRetainer: "Project",
    revNum: 10000,
    likelihoodNum: 50,
    weightedRevenue: 5000,
    startDate: "2026-12-18",
    endDate: "2027-02-28",
  };

  assert.equal(evaluatePortalJobCompletion(completedProject, { todayYmd: "2026-12-12" }).isCompleted, true);
  const compUnpaid = evaluatePortalJobCompletion(endedUnpaidProject, { todayYmd: "2026-12-12" });
  assert.equal(compUnpaid.isCompleted, false);
  assert.equal(compUnpaid.incompleteReason, "awaitingPayment");

  const compToInv = evaluatePortalJobCompletion(endedToInvoiceProject, { todayYmd: "2026-12-12" });
  assert.equal(compToInv.isCompleted, false);
  assert.equal(compToInv.leftToInvoice, 2000);
  assert.equal(compToInv.incompleteReason, "toInvoice");

  const compSeries = evaluatePortalJobCompletion(openEndedSeries, { todayYmd: "2026-12-12" });
  assert.equal(compSeries.isCompleted, false);
  assert.equal(compSeries.leftToInvoice, 1500);

  // Active in period overlap check
  assert.equal(matchesJobActiveInPeriod(completedProject, { period: "thisMonth", todayYmd: "2026-12-12" }), false);
  assert.equal(matchesJobActiveInPeriod(openEndedSeries, { period: "thisMonth", todayYmd: "2026-12-12" }), true);
  assert.equal(matchesJobActiveInPeriod(futurePipeline, { period: "thisMonth", todayYmd: "2026-12-12" }), true);

  // KeyData FY bounds
  const fyBounds = resolveKeyDataCurrentFyBounds({ outgoings: { currentYear: 1, monthYms: { 1: ["2026-04", "2026-05", "2027-03"] } } }, "2026-12-12");
  assert.deepEqual(fyBounds, { fyStartYmd: "2026-04-01", fyEndYmd: "2027-03-31" });

  // Jobs KPIs
  const kpis = computePortalJobsKpis(
    [completedProject, endedUnpaidProject, endedToInvoiceProject, openEndedSeries, futurePipeline],
    { period: "all", todayYmd: "2026-12-12" }
  );
  assert.equal(kpis.activeConfirmed.count, 1);
  assert.equal(kpis.activeConfirmed.revenue, 1500);
  assert.equal(kpis.openPipeline.weightedRevenue, 5000);
  assert.equal(kpis.leftToInvoice.amount, 3500);
  assert.equal(kpis.leftToInvoice.endedToInvoiceCount, 1);
  assert.equal(kpis.leftToInvoice.endedAwaitingPaymentCount, 1);

  // 1st-of-current-month anchor index on All time ascending
  const earlyDecemberProject = {
    id: "j-dec-early",
    type: "Confirmed",
    client: "Zeta Ltd",
    jobName: "Early December kickoff",
    projectRetainer: "Project",
    startDate: "2026-12-03",
    endDate: "2026-12-30",
  };
  const ordered = [endedUnpaidProject, endedToInvoiceProject, earlyDecemberProject, futurePipeline];
  assert.equal(findAllTimeJobsTodayAnchorIndex(ordered, { sort: "startDateAsc", todayYmd: "2026-12-12" }), 2);
});

test("Cat94.9: PortalJobsView and PortalInvoicesView share unified controls, URL keys, and synchronous positioning", () => {
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.jobs.includes("period"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.jobs.includes("type"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.jobs.includes("completed"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.jobs.includes("from"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.jobs.includes("to"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.jobs.includes("leftToInv"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.invoices.includes("prePulse"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.invoices.includes("paid"));

  const invSrc = readRel("components/portal/PortalInvoicesView.jsx");
  assert.ok(invSrc.includes("Show pre-Pulse invoices"), "PortalInvoicesView must expose Option A pre-Pulse checkbox");
  assert.ok(invSrc.includes("Show paid invoices"), "PortalInvoicesView must expose Show paid invoices checkbox");
  assert.ok(invSrc.includes('"Pre-Pulse"'), "PortalInvoicesView must label pre-Pulse unlinked rows with Pre-Pulse pill");
  assert.ok(invSrc.includes("useIsomorphicLayoutEffect"), "PortalInvoicesView must position scroll synchronously via layout effect");
  assert.ok(!invSrc.includes('behavior: "smooth"'), "PortalInvoicesView must position instantaneously without smooth scroll animation");

  const jobsSrc = (readModuleFamilySource(process.cwd(), "components/portal/PortalJobsView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(jobsSrc), "PortalJobsView must not contain decorative emojis");
  assert.ok(jobsSrc.includes("portal-jobs-period"), "PortalJobsView must render Time period dropdown");
  assert.ok(jobsSrc.includes("Show completed jobs"), "PortalJobsView must include Show completed jobs checkbox");
  assert.ok(
    jobsSrc.includes("const [showCompletedJobs, setShowCompletedJobs] = useState(false)"),
    "PortalJobsView must default showCompletedJobs to false"
  );
  assert.ok(jobsSrc.includes('"startDateAsc"'), "PortalJobsView must default sort to startDateAsc");
  assert.ok(jobsSrc.includes('useState("all")'), "PortalJobsView must default periodPreset to all");
  assert.ok(jobsSrc.includes("Status:") && jobsSrc.includes("Type:"), "PortalJobsView must render additive Status and Type pill groups");
  assert.ok(jobsSrc.includes("data-search-outside-divider"), "PortalJobsView must render global search outside-filter divider");
  assert.ok(jobsSrc.includes("usePortalTableViewportMaxHeight"), "PortalJobsView must use shared viewport maxHeight hook");
  assert.ok(!jobsSrc.includes('behavior: "smooth"'), "PortalJobsView must position instantaneously without smooth scroll animation");
  assert.ok(jobsSrc.includes("View in invoices →"), "PortalJobsView modal must offer View in invoices cross-navigation");
});

test("Cat94.10: Invoice numbers omit '#', Jobs/Invoices share matching tall table height, and modal Days-to-pay/Invoices-on-this-job UX is aligned", () => {
  const rows = assembleUnifiedPortalInvoices({
    confirmedJobs: [],
    pipelineJobs: [],
    accountingInvoices: [
      {
        id: "inv-clean-1",
        invoiceNumber: "#0845",
        contactName: "Alpha Client",
        invoiceType: "ACCREC",
        issueDate: "2026-09-11",
        status: "PAID",
        subTotalGbp: 1500,
        taxTotalGbp: 300,
        totalGbp: 1800,
        amountPaidGbp: 1800,
        amountDueGbp: 0,
      },
      {
        id: "cn-clean-1",
        invoiceNumber: "CN-0012",
        contactName: "Alpha Client",
        invoiceType: "ACCRECCREDIT",
        issueDate: "2026-09-15",
        status: "PAID",
        subTotalGbp: -250,
        taxTotalGbp: -50,
        totalGbp: -300,
        amountPaidGbp: -300,
        amountDueGbp: 0,
      },
    ],
    todayYmd: "2026-12-12",
  });
  for (const r of rows) {
    assert.ok(!r.displayRef.startsWith("#"), `Invoice displayRef must not start with '#': ${r.displayRef}`);
  }
  assert.equal(rows[0].displayRef, "0845");
  assert.equal(rows[1].displayRef, "CN-0012");

  const hookSrc = readRel("hooks/usePortalTableViewportMaxHeight.js");
  assert.ok(
    hookSrc.includes("PORTAL_TABLE_SHARED_MAX_HEIGHT") &&
      hookSrc.includes("clamp(560px, calc(100vh - 180px), 840px)") &&
      hookSrc.includes("export function measureOutsideTableScrollbarWidth") &&
      hookSrc.includes("outsideScrollbarWidth") &&
      !hookSrc.includes("topInDoc"),
    "usePortalTableViewportMaxHeight must use shared clamp(560px, calc(100vh - 180px), 840px), export measureOutsideTableScrollbarWidth, return outsideScrollbarWidth, and avoid topInDoc starvation"
  );

  const invSrc = readRel("components/portal/PortalInvoicesView.jsx");
  const jobsSrc = (readModuleFamilySource(process.cwd(), "components/portal/PortalJobsView.jsx") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  const pmaJobsSrc = readRel("components/JobsView.jsx");
  assert.ok(invSrc.includes("usePortalTableViewportMaxHeight"), "PortalInvoicesView must use shared viewport maxHeight hook");
  assert.ok(jobsSrc.includes("usePortalTableViewportMaxHeight"), "PortalJobsView must use shared viewport maxHeight hook");
  assert.ok(
    invSrc.includes('overflowY: isTableScrollEnabled ? "auto" : undefined') &&
      invSrc.includes("pulse-outside-table-scroll") &&
      invSrc.includes("outsideScrollbarWidth"),
    "PortalInvoicesView must enable scrollable container conditionally outside the table width when paid invoices are shown"
  );
  assert.ok(
    jobsSrc.includes('overflowY: isTableScrollEnabled ? "auto" : undefined') &&
      jobsSrc.includes("pulse-outside-table-scroll") &&
      jobsSrc.includes("outsideScrollbarWidth"),
    "PortalJobsView must enable scrollable container conditionally outside the table width when completed jobs are shown"
  );
  assert.ok(
    pmaJobsSrc.includes("<PortalJobsView") && pmaJobsSrc.includes("embedded={true}"),
    "PMA JobsView must embed unified PortalJobsView (which places conditional scrollbar outside table width)"
  );
  assert.ok(invSrc.includes("measureAndApplyMaxHeight()"), "PortalInvoicesView must measure viewport maxHeight before synchronous anchor positioning");
  assert.ok(jobsSrc.includes("measureAndApplyMaxHeight()"), "PortalJobsView must measure viewport maxHeight before synchronous anchor positioning");

  const modalSrc = readRel("components/portal/PortalInvoiceDetailModal.jsx");
  assert.ok(!modalSrc.includes("Edit days to pay"), "Edit days to pay must no longer appear in Attached job header");
  assert.ok(modalSrc.includes("portal-invoice-edit-days"), "Focused Days to pay editor must render inline below metadata strip");
  assert.ok(modalSrc.includes("are synced from your accounting software"), "Focused Days to pay editor must explain synced fields");
  assert.ok(modalSrc.includes("invoice.accountingDueDate") && modalSrc.includes(">Due date<"), "PortalInvoiceDetailModal must display accounting Due date");
  assert.ok(!modalSrc.includes('isCurrent ? "#eff6ff"'), "Invoices on this job rows must not apply confusing blue shading");
  assert.ok(modalSrc.includes("tabular-nums"), "Invoices on this job amount column must align cleanly with tabular-nums");
});

test("Cat94.11: PMA Invoices 'By invoice no.' tab embeds PortalInvoicesView cleanly with PulseNotesProvider and /api/portal/invoices", () => {
  const pmaInvSrc = readRel("components/InvoicesView.jsx");
  assert.ok(pmaInvSrc.includes('import PortalInvoicesView from "./portal/PortalInvoicesView"'), "InvoicesView must import PortalInvoicesView");
  assert.ok(pmaInvSrc.includes("<PortalInvoicesView"), "InvoicesView must render PortalInvoicesView in byInvoiceNo subtab");
  assert.ok(pmaInvSrc.includes("embedded={true}"), "InvoicesView must pass embedded={true} to PortalInvoicesView");
  assert.ok(pmaInvSrc.includes("syncUrl={false}"), "InvoicesView must pass syncUrl={false} to PortalInvoicesView");
  assert.ok(pmaInvSrc.includes("showKpis={false}"), "InvoicesView must pass showKpis={false} to hide top KPI cards in PMA");
  assert.ok(pmaInvSrc.includes("<PulseNotesProvider"), "InvoicesView must wrap PortalInvoicesView in PulseNotesProvider");
  assert.ok(pmaInvSrc.includes("onNavigateToView={null}"), "InvoicesView PulseNotesProvider must pass onNavigateToView={null}");

  const useInvSrc = readRel("hooks/useInvoices.js");
  assert.ok(useInvSrc.includes("loadPortalInvoices"), "useInvoices must expose loadPortalInvoices");
  assert.ok(useInvSrc.includes("/api/portal/invoices"), "useInvoices must fetch /api/portal/invoices");

  const portalInvSrc = readRel("components/portal/PortalInvoicesView.jsx");
  assert.ok(portalInvSrc.includes("embedded = false"), "PortalInvoicesView must expose embedded prop");
  assert.ok(portalInvSrc.includes("syncUrl = true"), "PortalInvoicesView must expose syncUrl prop");
  assert.ok(portalInvSrc.includes("showKpis = true"), "PortalInvoicesView must expose showKpis prop");
  assert.ok(portalInvSrc.includes("useViewportTop = false"), "PortalInvoicesView must expose useViewportTop prop");
  assert.ok(portalInvSrc.includes('viewInJobsLabel = "View in jobs →"'), "PortalInvoicesView must expose viewInJobsLabel prop");

  const notesCtxSrc = readRel("contexts/PulseNotesContext.jsx");
  assert.ok(
    /onNavigateToView=\{[\s\S]{0,160}onNavigateToView\s*\?/.test(notesCtxSrc),
    "PulseNotesContext must pass null onNavigateToView to PulseNotesDrawer when no handler is provided"
  );
});
