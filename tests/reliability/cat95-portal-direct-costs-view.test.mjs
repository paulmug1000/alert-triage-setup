import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const {
  assembleUnifiedPortalDirectCosts,
  computePortalDirectCostsKpis,
  computeMonthlyContractorsKpis,
  filterAndSortPortalDirectCosts,
  findAllTimeDirectCostMonthStartAnchorIndex,
} = await import("../../utils/portalDirectCostsHelpers.js");

const { PORTAL_VIEW_ALIAS_MAP, VIEW_ALLOWED_PARAM_KEYS } = await import("../../utils/portalUrlState.js");

const appRoot = fs.existsSync(path.join(process.cwd(), "utils"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");
const readRel = (rel) => readModuleFamilySource(appRoot, rel);

test("Cat95.1: Pass-through mode assembles Confirmed (real + None placeholders), Pipeline (real only), excludes Contractor & Outgoings unassigned bills", () => {
  const confirmedJobs = [
    {
      id: "confirmed-2",
      jobUuid: "job-uuid-dc-1",
      rowNumber: 2,
      type: "Confirmed",
      client: "Acme Corp",
      jobName: "Trade Show Stand",
      projectRetainer: "Project",
      vat: "Yes",
      directCosts: "4000",
      startDate: "2026-12-01",
      endDate: "2027-01-31",
      directExpenses: [
        {
          desc: "PrintWorks Ltd (Exhibition banners)",
          amount: "1200",
          vat: "Yes",
          recDate: "2026-12-04",
          days: "30",
          status: "Received",
          appId: "b1111111-1111-4111-8111-111111111111",
          accountingDirectCostId: "adc-1",
        },
        {
          desc: "Placeholder Entry - Stage rigging",
          amount: "800",
          vat: "Yes",
          recDate: "2026-12-01",
          days: "30",
          status: "",
          appId: "PLACE-EXP-Dec26-1234",
        },
      ],
    },
  ];

  const pipelineJobs = [
    {
      id: "pipeline-2",
      jobUuid: "job-uuid-pipe-dc-1",
      rowNumber: 2,
      type: "Pipeline",
      client: "Beta Ltd",
      jobName: "Roadshow Pitch",
      projectRetainer: "Project",
      vat: "Yes",
      directCosts: "2000",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      directExpenses: [
        {
          desc: "EventCo AV (AV hire deposit)",
          amount: "500",
          vat: "Yes",
          recDate: "2026-12-05",
          days: "14",
          status: "Received",
          appId: "b2222222-2222-4222-8222-222222222222",
        },
        {
          desc: "Placeholder Entry",
          amount: "1500",
          vat: "Yes",
          recDate: "2026-12-20",
          days: "30",
          status: "",
          appId: "PLACE-EXP-Dec26-9999",
        },
      ],
    },
  ];

  const accountingDirectCosts = [
    {
      id: "adc-1",
      externalId: "b1111111-1111-4111-8111-111111111111",
      supplierName: "PrintWorks Ltd (Exhibition banners)",
      description: "PrintWorks Ltd (Exhibition banners)",
      accountName: "5005 · Pass-through Production",
      txnDate: "2026-12-04",
      dueDate: "2026-12-10",
      status: "AUTHORISED",
      currencyCode: "GBP",
      currencyRate: 1,
      netAmountGbp: 1200,
      vatAmountGbp: 240,
      grossAmountGbp: 1440,
      amountPaidGbp: 0,
      amountDueGbp: 1440,
      lineSummary: "Exhibition pull-up banners",
    },
    {
      id: "adc-unassigned-pt",
      externalId: "b3333333-3333-4333-8333-333333333333",
      supplierName: "Courier Direct",
      description: "Same-day freight",
      accountName: "5005 · Pass-through Production",
      txnDate: "2026-12-06",
      dueDate: "2026-12-20",
      status: "AUTHORISED",
      currencyCode: "GBP",
      currencyRate: 1,
      netAmountGbp: 350,
      vatAmountGbp: 70,
      grossAmountGbp: 420,
      amountPaidGbp: 0,
      amountDueGbp: 420,
    },
    {
      id: "adc-unassigned-contractor",
      externalId: "b4444444-4444-4444-8444-444444444444",
      supplierName: "Freelance Designer",
      description: "Monthly design retainer",
      accountName: "5100 · Freelance Contractors",
      txnDate: "2026-12-06",
      dueDate: "2026-12-20",
      status: "AUTHORISED",
      currencyCode: "GBP",
      currencyRate: 1,
      netAmountGbp: 1000,
      vatAmountGbp: 0,
      grossAmountGbp: 1000,
      amountPaidGbp: 0,
      amountDueGbp: 1000,
    },
    {
      id: "adc-outgoings-assigned",
      externalId: "b5555555-5555-4555-8555-555555555555",
      supplierName: "Assigned Contractor Co",
      description: "Allocated to monthly row",
      accountName: "5005 · Pass-through Production",
      txnDate: "2026-12-06",
      status: "AUTHORISED",
      netAmountGbp: 600,
      vatAmountGbp: 0,
      grossAmountGbp: 600,
    },
    {
      id: "adc-void",
      externalId: "b6666666-6666-4666-8666-666666666666",
      supplierName: "Void Supplier",
      accountName: "5005 · Pass-through Production",
      status: "VOIDED",
      netAmountGbp: 900,
    },
  ];

  const outgoingsAppIdSet = new Set(["b5555555-5555-4555-8555-555555555555"]);

  const res = assembleUnifiedPortalDirectCosts({
    confirmedJobs,
    pipelineJobs,
    accountingDirectCosts,
    outgoingsAppIdSet,
    directCostsMode: "Pass-through",
    contractorCategories: ["5100 · Freelance Contractors"],
    passThroughCategories: ["5005 · Pass-through Production"],
    todayYmd: "2026-12-12",
  });

  // Expected items: PrintWorks (Confirmed real), Stage rigging (Confirmed placeholder), EventCo AV (Pipeline real), Courier Direct (Unassigned Pass-through)
  // Excluded: Pipeline placeholder, Contractor category bill (adc-unassigned-contractor), Outgoings bill (adc-outgoings-assigned), VOIDED bill
  assert.equal(res.items.length, 4);
  assert.equal(res.jobEntriesCount, 3);
  assert.equal(res.unassignedCount, 1);

  const printRow = res.items.find((r) => r.appId === "b1111111-1111-4111-8111-111111111111");
  assert.ok(printRow);
  assert.equal(printRow.supplier, "PrintWorks Ltd");
  assert.equal(printRow.displayDescription, "Exhibition pull-up banners");
  assert.equal(printRow.status, "Received");
  assert.equal(printRow.attachedJobs[0].committedDirectCosts, 1200);
  assert.equal(printRow.attachedJobs[0].remainingBudget, 2800);

  const phRow = res.items.find((r) => r.isPlaceholder);
  assert.ok(phRow);
  assert.equal(phRow.status, "None");
  assert.equal(phRow.isOverdueToReceive, true);
  assert.equal(phRow.overdueToReceiveDays, 11);
  assert.equal(phRow.vatAmount, 160);
  assert.equal(phRow.vatEstimated, true);
  assert.ok(!phRow.displayDescription.includes("PLACE-EXP"));

  const unassignedPt = res.items.find((r) => r.isUnassigned);
  assert.ok(unassignedPt);
  assert.equal(unassignedPt.supplier, "Courier Direct");

  const monthKpis = computePortalDirectCostsKpis(res.items, {
    period: "thisMonth",
    todayYmd: "2026-12-12",
  });
  assert.equal(monthKpis.periodSpend.billedCount, 3);
  assert.equal(monthKpis.periodSpend.placeholderCount, 1);
  assert.equal(monthKpis.periodSpend.totalCount, 4);
  assert.equal(monthKpis.periodSpend.count, 4);
  assert.equal(monthKpis.periodSpend.billedNet, 2050);
  assert.equal(monthKpis.periodSpend.placeholderNet, 800);
  assert.equal(monthKpis.periodSpend.netAmount, 2850);
  assert.equal(monthKpis.periodSpend.placeholderGross, 960);
  assert.equal(
    monthKpis.periodSpend.grossAmount,
    Math.round((monthKpis.periodSpend.billedGross + monthKpis.periodSpend.placeholderGross) * 100) / 100
  );
});

test("Cat95.2: Contractors mode keeps jobEntriesCount === 0 when 0 job entries exist even with unassigned accounting bills", () => {
  const resNoJobs = assembleUnifiedPortalDirectCosts({
    confirmedJobs: [
      {
        id: "confirmed-1",
        rowNumber: 2,
        type: "Confirmed",
        client: "Client A",
        jobName: "Advisory Retainer",
        directCosts: "0",
        directExpenses: [],
      },
    ],
    pipelineJobs: [],
    accountingDirectCosts: [
      {
        id: "adc-10",
        externalId: "c1111111-1111-4111-8111-111111111111",
        supplierName: "Contractor One",
        description: "Monthly contractor bill",
        accountName: "5100 · Contractors",
        txnDate: "2026-12-02",
        status: "AUTHORISED",
        netAmountGbp: 2000,
        vatAmountGbp: 0,
        grossAmountGbp: 2000,
      },
    ],
    outgoingsAppIdSet: new Set(),
    directCostsMode: "Contractors",
    todayYmd: "2026-12-12",
  });

  // Explicit rule: PortalOutgoingsView gates visibility on jobEntriesCount > 0 so Section 2 stays hidden!
  assert.equal(resNoJobs.jobEntriesCount, 0);
  assert.equal(resNoJobs.unassignedCount, 1);

  const resWithJob = assembleUnifiedPortalDirectCosts({
    confirmedJobs: [
      {
        id: "confirmed-2",
        rowNumber: 3,
        type: "Confirmed",
        client: "Client B",
        jobName: "Custom Build",
        directCosts: "3000",
        directExpenses: [
          {
            desc: "Dev Specialist (Backend sprint)",
            amount: "1500",
            vat: "No",
            recDate: "2026-12-03",
            days: "14",
            status: "Paid",
            appId: "c2222222-2222-4222-8222-222222222222",
          },
        ],
      },
    ],
    pipelineJobs: [],
    accountingDirectCosts: [
      {
        id: "adc-10",
        externalId: "c1111111-1111-4111-8111-111111111111",
        supplierName: "Contractor One",
        description: "Unassigned contractor bill",
        accountName: "5100 · Contractors",
        txnDate: "2026-12-02",
        status: "AUTHORISED",
        netAmountGbp: 2000,
        vatAmountGbp: 0,
        grossAmountGbp: 2000,
      },
    ],
    directCostsMode: "Contractors",
    todayYmd: "2026-12-12",
  });

  assert.equal(resWithJob.jobEntriesCount, 1);
  assert.equal(resWithJob.unassignedCount, 1);
  assert.equal(resWithJob.items.length, 2);
});

test("Cat95.3: Collapses part-paid tranches and computes overdue & KPI totals accurately", () => {
  const confirmedJobs = [
    {
      id: "confirmed-10",
      jobUuid: "job-a",
      rowNumber: 10,
      type: "Confirmed",
      client: "Delta Ltd",
      jobName: "Festival Launch",
      projectRetainer: "Project",
      vat: "No",
      directCosts: "5000",
      directExpenses: [
        {
          desc: "SoundHire (Deposit)",
          amount: "1000",
          vat: "No",
          recDate: "2026-11-01",
          days: "30",
          status: "Part-paid (paid)",
          appId: "d1111111-1111-4111-8111-111111111111",
        },
        {
          desc: "SoundHire (Balance)",
          amount: "1500",
          vat: "No",
          recDate: "2026-11-01",
          days: "35",
          status: "Part-paid (balance)",
          appId: "d1111111-1111-4111-8111-111111111111",
        },
      ],
    },
  ];

  const accountingDirectCosts = [
    {
      id: "adc-part",
      externalId: "d1111111-1111-4111-8111-111111111111",
      supplierName: "SoundHire",
      description: "PA rig",
      accountName: "5005 · Pass-through",
      txnDate: "2026-11-01",
      dueDate: "2026-12-06",
      status: "AUTHORISED",
      currencyCode: "GBP",
      currencyRate: 1,
      netAmountGbp: 2500,
      vatAmountGbp: 0,
      grossAmountGbp: 2500,
      amountPaidGbp: 1000,
      amountDueGbp: 1500,
    },
  ];

  const res = assembleUnifiedPortalDirectCosts({
    confirmedJobs,
    accountingDirectCosts,
    directCostsMode: "Pass-through",
    todayYmd: "2026-12-12",
  });

  assert.equal(res.items.length, 1);
  const row = res.items[0];
  assert.equal(row.status, "Part-paid");
  assert.equal(row.paidNetAmount, 1000);
  assert.equal(row.balanceNetAmount, 1500);
  assert.equal(row.paymentDate, "2026-12-06");
  assert.equal(row.isOverdue, true);
  assert.equal(row.overdueDays, 6);

  const kpis = computePortalDirectCostsKpis(res.items, {
    period: "all",
    todayYmd: "2026-12-12",
  });
  assert.equal(kpis.awaitingPayment.netAmount, 1500);
  assert.equal(kpis.awaitingPayment.count, 1);
  assert.equal(kpis.overdue.netAmount, 1500);
  assert.equal(kpis.overdue.count, 1);
  assert.equal(kpis.overdue.oldestDays, 6);

  const overdueRows = filterAndSortPortalDirectCosts(res.items, {
    filter: "overdue",
    period: "thisMonth",
    todayYmd: "2026-12-12",
  });
  assert.equal(overdueRows.length, 1);

  const anchor = findAllTimeDirectCostMonthStartAnchorIndex(res.items, {
    sort: "recDateAsc",
    todayYmd: "2026-12-12",
  });
  assert.equal(anchor, 0);
});

test("Cat95.4: URL state routing and Portal UI source obey Rule 11 & Stage 7B hygiene", () => {
  assert.equal(PORTAL_VIEW_ALIAS_MAP.passthrough, "passthrough");
  assert.equal(PORTAL_VIEW_ALIAS_MAP["pass-through-costs"], "passthrough");
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.passthrough.includes("filter"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.passthrough.includes("prePulse"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.contractors.includes("fy"));
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.contractors.includes("filter"));

  const viewSrc = readRel("components/portal/PortalDirectCostsView.jsx");
  const modalSrc = readRel("components/portal/PortalDirectCostDetailModal.jsx");

  const forbiddenTokens = [
    "clientSheetId",
    "masterSheetId",
    "reconSheetId",
    "automationCommanderSheetId",
    "getContractorColLetter",
    "colIdxToLetter",
    "colLetter",
    "colIndex",
    "sheetRow",
    "rowIndex",
    "Outgoings!",
    "Salaries!",
    "NBtoFind!",
  ];

  for (const tok of forbiddenTokens) {
    assert.equal(viewSrc.includes(tok), false, `PortalDirectCostsView must not contain ${tok}`);
    assert.equal(modalSrc.includes(tok), false, `PortalDirectCostDetailModal must not contain ${tok}`);
  }

  assert.ok(viewSrc.includes("Pass-through costs"));
  assert.ok(viewSrc.includes("Job-based contractors"));
  assert.equal(viewSrc.includes("Pass-Through Costs"), false);
  assert.equal(viewSrc.includes("Job-Based Contractors"), false);
});

test("Cat95.5: Monthly contractors Option A KPIs and two-view switcher obey calculation & Rule 11 hygiene rules", () => {
  assert.ok(VIEW_ALLOWED_PARAM_KEYS.contractors.includes("mode"));

  const monthYms = {
    1: [
      "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09",
      "2026-10", "2026-11", "2026-12", "2027-01", "2027-02", "2027-03",
    ],
  };
  const headers = {
    1: [
      "Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26",
      "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27",
    ],
  };
  const reconciledMonths = {
    1: [true, true, true, true, true, true, true, true, false, false, false, false],
  };

  // Today = 2026-12-12 => mIdx 8 is Dec 26, mIdx 9 is Jan 27
  const contractors = [
    {
      name: "Alice Design",
      vat: "Yes",
      deliveryPct: "100%",
      allocations: {
        1: [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 2000, 2500, 1500, 1500],
      },
      monthlyBlocks: {
        1: {
          8: [
            { appId: "xero-bill-1", amount: 1200, status: "AUTHORISED" },
            { appId: "PLACE-EXP-Dec-26-Alice-1234", amount: 800, status: "" },
          ],
          9: [
            { appId: "PLACE-EXP-Jan-27-Alice-5678", amount: 2500, status: "" },
          ],
        },
      },
    },
    {
      name: "Ops Support",
      vat: "No",
      deliveryPct: "0%",
      allocations: {
        1: [0, 0, 0, 0, 0, 0, 0, 0, 1000, 500, 500, 500],
      },
      monthlyBlocks: {
        1: {
          8: [{ appId: "PLACE-EXP-Dec-26-Ops-9999", amount: 1000, status: "" }],
        },
      },
    },
  ];

  const kpis = computeMonthlyContractorsKpis({
    contractors,
    monthYms,
    headers,
    reconciledMonths,
    selectedYear: 1,
    fyLabel: "FY27",
    vatRate: 0.2,
    thousandsSeparator: ",",
    todayYmd: "2026-12-12",
  });

  // Dec 26: 2000 (VAT Yes => 2400 gross, 1200 billed + 800 placeholder) + 1000 (VAT No => 1000 gross, 1000 placeholder)
  assert.equal(kpis.thisMonth.inWindow, true);
  assert.equal(kpis.thisMonth.label, "Dec 2026");
  assert.equal(kpis.thisMonth.netAmount, 3000);
  assert.equal(kpis.thisMonth.grossAmount, 3400);
  assert.equal(kpis.thisMonth.activeCount, 2);
  assert.equal(kpis.thisMonth.billedNet, 1200);
  assert.equal(kpis.thisMonth.placeholderNet, 1800);

  // Jan 27: 2500 + 500 = 3000 (flat delta)
  assert.equal(kpis.nextMonth.inWindow, true);
  assert.equal(kpis.nextMonth.label, "Jan 2027");
  assert.equal(kpis.nextMonth.netAmount, 3000);
  assert.equal(kpis.nextMonth.grossAmount, 3500);
  assert.equal(kpis.nextMonth.deltaNet, 0);
  assert.equal(kpis.nextMonth.deltaPct, 0);

  // Selected FY27: Alice = 8000 (reconciled actuals Apr-Nov) + 1200 (Dec billed) + 6300 (Dec PH + Jan-Mar) = 15500; Ops = 2500 => Total 18000
  assert.equal(kpis.selectedFy.fyLabel, "FY27");
  assert.equal(kpis.selectedFy.netAmount, 18000);
  assert.equal(kpis.selectedFy.grossAmount, 21100);
  assert.equal(kpis.selectedFy.avgMonthlyNet, 1500);
  assert.equal(kpis.selectedFy.actualsNet, 9200);
  assert.equal(kpis.selectedFy.forecastNet, 8800);
  assert.equal(kpis.selectedFy.activeCount, 2);

  // Delivery split: Alice 15500 (100%) vs Ops 2500 (0%)
  assert.equal(kpis.deliverySplit.deliveryNet, 15500);
  assert.equal(kpis.deliverySplit.nonDeliveryNet, 2500);
  assert.equal(kpis.deliverySplit.deliverySharePct, 86);
  assert.equal(kpis.deliverySplit.deliveryCount, 1);
  assert.equal(kpis.deliverySplit.nonDeliveryCount, 1);

  // Outside window date
  const outsideKpis = computeMonthlyContractorsKpis({
    contractors,
    monthYms,
    headers,
    reconciledMonths,
    selectedYear: 1,
    fyLabel: "FY27",
    todayYmd: "2028-06-15",
  });
  assert.equal(outsideKpis.thisMonth.inWindow, false);
  assert.equal(outsideKpis.nextMonth.inWindow, false);

  const outgoingsSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  for (const requiredText of [
    "Monthly contractors",
    "Job-based contractors",
    "Costs this month",
    "Next month forecast",
    "Selected FY total",
    "Delivery vs non-delivery",
  ]) {
    assert.ok(outgoingsSrc.includes(requiredText), `PortalOutgoingsView must include ${requiredText}`);
  }
  for (const forbiddenTitleCase of [
    "Monthly Contractors",
    "Costs This Month",
    "Next Month Forecast",
    "Selected FY Total",
    "Delivery vs Non-Delivery",
  ]) {
    assert.equal(outgoingsSrc.includes(forbiddenTitleCase), false, `Rule 11 forbids Title Case: ${forbiddenTitleCase}`);
  }
});
