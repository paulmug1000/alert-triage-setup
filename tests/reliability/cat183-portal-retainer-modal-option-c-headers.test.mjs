import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assembleUnifiedPortalDirectCosts } from "../../utils/portalDirectCostsHelpers.js";
import { assembleUnifiedPortalInvoices } from "../../utils/portalInvoicesHelpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function buildOpenEnded18MonthFixedRetainer({ withPeriod0Bill = true } = {}) {
  const childRowNumbers = [];
  const invoices = [];
  const directExpenses = [];

  for (let i = 0; i < 18; i++) {
    const rn = 95 + i;
    const rOff = i + 1;
    const dt = new Date(Date.UTC(2026, 10 + i, 9)); // Nov 2026 .. Apr 2028
    const sendDate = dt.toISOString().slice(0, 10);
    const expDt = new Date(Date.UTC(2026, 10 + i, 28));
    const recDate = expDt.toISOString().slice(0, 10);
    childRowNumbers.push(rn);

    if (i === 0) {
      invoices.push({
        amount: "12316.25",
        ref: "9584",
        sendDate,
        status: "Paid",
        isChild: true,
        childRowNum: rn,
        rowOffset: rOff,
      });
      if (withPeriod0Bill) {
        directExpenses.push({
          desc: "Megan McDonough",
          amount: "6490",
          vat: "No",
          recDate: "2026-11-30",
          days: "30",
          status: "Paid",
          appId: "7556-L0001",
          isChild: true,
          childRowNum: rn,
          rowOffset: rOff,
        });
        directExpenses.push({
          desc: "Placeholder - auto",
          amount: "885",
          vat: "Yes",
          recDate: "2026-12-28",
          days: "30",
          status: "",
          appId: "PLACE-EXP-Dec-26-3886",
          isChild: true,
          childRowNum: rn,
          rowOffset: rOff,
        });
      }
    } else if (i === 1) {
      invoices.push({
        amount: "12316.25",
        ref: "9588",
        sendDate,
        status: "Sent",
        isChild: true,
        childRowNum: rn,
        rowOffset: rOff,
      });
      directExpenses.push({
        desc: "Placeholder - auto",
        amount: "7375",
        vat: "No",
        recDate,
        days: "30",
        status: "",
        appId: "PLACE-EXP-Dec-26-6516",
        isChild: true,
        childRowNum: rn,
        rowOffset: rOff,
      });
    } else {
      invoices.push({
        amount: "12316.25",
        ref: `PLACE-INV-${i}`,
        sendDate,
        status: "",
        isChild: true,
        childRowNum: rn,
        rowOffset: rOff,
      });
      directExpenses.push({
        desc: "Placeholder - auto",
        amount: "7375",
        vat: "No",
        recDate,
        days: "30",
        status: "",
        appId: `PLACE-EXP-FUT-${i}`,
        isChild: true,
        childRowNum: rn,
        rowOffset: rOff,
      });
    }
  }

  return {
    id: "confirmed-94",
    jobUuid: "23cb2119-820f-493c-9cc5-11d1b58c75d2",
    retainerSeriesId: "780ab033-1d7f-4415-b2a2-0d978c61f1ec",
    rowNumber: 94,
    childRowNumbers,
    type: "Confirmed",
    client: "Judilica UK LTD",
    jobName: "Megan McDonough",
    projectRetainer: "Retainer",
    isVariableRetainer: false,
    startDate: "2026-11-09",
    endDate: "No end date",
    noEndDate: true,
    revenue: "12316.25",
    revNum: 12316.25,
    directCosts: "7375",
    dcNum: 7375,
    vat: "Yes",
    invoices,
    directExpenses,
  };
}

test("Cat183.1: 18-month open-ended Fixed Retainer direct costs modal summary scopes primary bar to clicked month and secondary line to elapsed months only", () => {
  const job = buildOpenEnded18MonthFixedRetainer();
  const assembled = assembleUnifiedPortalDirectCosts({
    confirmedJobs: [job],
    todayYmd: "2026-12-21",
  });

  const novPh = assembled.items.find((it) => it.appId === "PLACE-EXP-Dec-26-3886");
  assert.ok(novPh, "Nov 2026 placeholder should exist");
  const attJob = novPh.attachedJobs[0];

  // Primary bar = Nov 2026 only
  assert.equal(attJob.matchedPeriodSummary.periodLabel, "Nov 2026");
  assert.equal(attJob.matchedPeriodSummary.effectivePeriodBudget, 7375);
  assert.equal(attJob.matchedPeriodSummary.periodCommittedDirectCosts, 6490);
  assert.equal(attJob.matchedPeriodSummary.periodRemainingBudget, 885);

  // Secondary bar = Retainer to date (Nov–Dec 2026, 2 months — excludes 16 future rolling months!)
  assert.ok(attJob.retainerToDateSummary);
  assert.equal(attJob.retainerToDateSummary.periodCount, 2);
  assert.equal(attJob.retainerToDateSummary.monthCount, 2);
  assert.equal(attJob.retainerToDateSummary.rangeLabel, "Nov–Dec 2026");
  assert.equal(attJob.retainerToDateSummary.budgetToDate, 14750);
  assert.equal(attJob.retainerToDateSummary.committedToDate, 6490);
  assert.equal(attJob.retainerToDateSummary.remainingToDate, 8260);
});

test("Cat183.2: 18-month open-ended Fixed Retainer invoice modal summary scopes primary bar to clicked period (including future placeholder) and secondary line to elapsed months only", () => {
  const job = buildOpenEnded18MonthFixedRetainer();
  const assembled = assembleUnifiedPortalInvoices({
    confirmedJobs: [job],
    todayYmd: "2026-12-21",
  });

  // Real Nov 2026 invoice
  const novInv = assembled.find((it) => it.invoiceNo === "9584");
  assert.ok(novInv, "Nov 2026 invoice #9584 should exist");
  const novJob = novInv.attachedJobs[0];
  assert.equal(novJob.matchedPeriodRevenueSummary.periodLabel, "Nov 2026");
  assert.equal(novJob.matchedPeriodRevenueSummary.effectivePeriodRevenue, 12316.25);
  assert.equal(novJob.matchedPeriodRevenueSummary.periodInvoicedTotal, 12316.25);
  assert.equal(novJob.matchedPeriodRevenueSummary.periodLeftToInvoice, 0);
  assert.equal(novJob.matchedPeriodRevenueSummary.periodDirectCosts, 7375);

  assert.ok(novJob.retainerToDateRevenueSummary);
  assert.equal(novJob.retainerToDateRevenueSummary.monthCount, 2);
  assert.equal(novJob.retainerToDateRevenueSummary.rangeLabel, "Nov–Dec 2026");
  assert.equal(novJob.retainerToDateRevenueSummary.billableToDate, 24632.5);
  assert.equal(novJob.retainerToDateRevenueSummary.invoicedToDate, 24632.5);
  assert.equal(novJob.retainerToDateRevenueSummary.leftToInvoiceToDate, 0);

  // Future Jan 2027 placeholder still shows Jan 2027 as primary bar while to-date remains Nov–Dec 2026
  const janPh = assembled.find(
    (it) => it.isPlaceholder && it.attachedJobs?.[0]?.matchedPeriodRevenueSummary?.periodYm === "2027-01"
  );
  assert.ok(janPh, "Jan 2027 placeholder should exist");
  const janJob = janPh.attachedJobs[0];
  assert.equal(janJob.matchedPeriodRevenueSummary.periodLabel, "Jan 2027");
  assert.equal(janJob.matchedPeriodRevenueSummary.effectivePeriodRevenue, 12316.25);
  assert.equal(janJob.matchedPeriodRevenueSummary.periodInvoicedTotal, 0);
  assert.equal(janJob.matchedPeriodRevenueSummary.periodLeftToInvoice, 12316.25);
  assert.equal(janJob.retainerToDateRevenueSummary.rangeLabel, "Nov–Dec 2026");
  assert.equal(janJob.retainerToDateRevenueSummary.monthCount, 2);
});

test("Cat183.3: Variable Retainer multi-month series aggregates only elapsed months in Retainer to date line across invoices and direct costs", () => {
  const varMonths = [
    {
      id: "var-nov",
      rowNumber: 10,
      type: "Confirmed",
      client: "Acme Ltd",
      jobName: "Retainer - Nov 2026",
      projectRetainer: "Retainer",
      isVariableRetainer: true,
      varRetainerMeta: { seriesName: "Retainer" },
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      revenue: "10000",
      revNum: 10000,
      directCosts: "4000",
      dcNum: 4000,
      invoices: [{ amount: "10000", ref: "V-01", sendDate: "2026-11-15", status: "Paid" }],
      directExpenses: [{ desc: "Sub A", amount: "3500", vat: "No", recDate: "2026-11-20", status: "Paid", appId: "VA-1" }],
    },
    {
      id: "var-dec",
      rowNumber: 11,
      type: "Confirmed",
      client: "Acme Ltd",
      jobName: "Retainer - Dec 2026",
      projectRetainer: "Retainer",
      isVariableRetainer: true,
      varRetainerMeta: { seriesName: "Retainer" },
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      revenue: "12000",
      revNum: 12000,
      directCosts: "5000",
      dcNum: 5000,
      invoices: [{ amount: "12000", ref: "V-02", sendDate: "2026-12-15", status: "Sent" }],
      directExpenses: [{ desc: "Sub B", amount: "5000", vat: "No", recDate: "2026-12-18", status: "Received", appId: "VA-2" }],
    },
    {
      id: "var-jan",
      rowNumber: 12,
      type: "Confirmed",
      client: "Acme Ltd",
      jobName: "Retainer - Jan 2027",
      projectRetainer: "Retainer",
      isVariableRetainer: true,
      varRetainerMeta: { seriesName: "Retainer" },
      startDate: "2027-01-01",
      endDate: "2027-01-31",
      revenue: "15000",
      revNum: 15000,
      directCosts: "6000",
      dcNum: 6000,
      invoices: [],
      directExpenses: [],
    },
  ];

  const dcRes = assembleUnifiedPortalDirectCosts({ confirmedJobs: varMonths, todayYmd: "2026-12-21" });
  const novDc = dcRes.items.find((it) => it.appId === "VA-1");
  assert.ok(novDc);
  assert.equal(novDc.attachedJobs[0].varPeriodLabel, "Nov 2026");
  assert.equal(novDc.attachedJobs[0].retainerToDateSummary.rangeLabel, "Nov–Dec 2026");
  assert.equal(novDc.attachedJobs[0].retainerToDateSummary.monthCount, 2);
  assert.equal(novDc.attachedJobs[0].retainerToDateSummary.budgetToDate, 9000);
  assert.equal(novDc.attachedJobs[0].retainerToDateSummary.committedToDate, 8500);
  assert.equal(novDc.attachedJobs[0].retainerToDateSummary.remainingToDate, 500);

  const invRes = assembleUnifiedPortalInvoices({ confirmedJobs: varMonths, todayYmd: "2026-12-21" });
  const novInv = invRes.find((it) => it.invoiceNo === "V-01");
  assert.ok(novInv);
  assert.equal(novInv.attachedJobs[0].varPeriodLabel, "Nov 2026");
  assert.equal(novInv.attachedJobs[0].retainerToDateRevenueSummary.rangeLabel, "Nov–Dec 2026");
  assert.equal(novInv.attachedJobs[0].retainerToDateRevenueSummary.monthCount, 2);
  assert.equal(novInv.attachedJobs[0].retainerToDateRevenueSummary.billableToDate, 22000);
  assert.equal(novInv.attachedJobs[0].retainerToDateRevenueSummary.invoicedToDate, 22000);
  assert.equal(novInv.attachedJobs[0].retainerToDateRevenueSummary.leftToInvoiceToDate, 0);
});

test("Cat183.4: Both Portal detail modals render Option C headers with zero spreadsheet jargon", () => {
  const dcModalSrc = readRel("components/portal/PortalDirectCostDetailModal.jsx");
  assert.ok(dcModalSrc.includes("primaryBudgetLabel"), "PortalDirectCostDetailModal must compute period-first primaryBudgetLabel");
  assert.ok(dcModalSrc.includes("Retainer to date ("), "PortalDirectCostDetailModal must render compact Retainer to date line");
  assert.ok(!dcModalSrc.includes("Retainer direct costs budget:"), "PortalDirectCostDetailModal must replace total retainer direct costs header");

  const invModalSrc = readRel("components/portal/PortalInvoiceDetailModal.jsx");
  assert.ok(invModalSrc.includes("primaryRevLabel"), "PortalInvoiceDetailModal must compute period-first primaryRevLabel");
  assert.ok(invModalSrc.includes("Retainer to date ("), "PortalInvoiceDetailModal must render compact Retainer to date line");
});
