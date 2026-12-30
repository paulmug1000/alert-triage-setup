import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";
import {
  CLIENT_SETTINGS_SEARCH_INDEX,
  searchClientSettings,
} from "../../config/clientSettingsSearchIndex.js";

const {
  extractTypedKeyInfoFromGrids,
  invalidateTenantKeyInfoCache,
} = await import("../../services/tenantKeyInfoService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { getClientSettings, saveClientSettings } = await import("../../services/clientSettingsService.js");
const {
  buildDeepDiveData,
  formatAdjustmentLabel,
  normalizeMakingUpCosText,
  normalizeContractorCashTransaction,
} = await import("../../services/deepDiveHelper.js");
const {
  extractEntitiesFromDeepDive,
} = await import("../../services/figureComparisonHelper.js");
const {
  buildPortalHomeAndPerformanceFromSeries,
  buildPortalCashPayloadFromSeries,
} = await import("../../services/metricSeriesService.js");

const {
  resolveJobProductLineLabel,
  getAvailableGroupDimensions,
  getDefaultGroupByForExpansion,
  resolveLikelihoodBucketLabel,
  getPerformanceRowExpansionType,
  isGroupingExpansionType,
  buildDimensionFolderNodes,
  buildPerformanceExpansionNodes,
  bucketExpansionNodesByPeriods,
  buildSummarySectionExpansionNodes,
  buildBudgetExpansionNodes,
  buildBudgetVarianceExpansionNodes,
  buildCashflowExpansionNodes,
  flattenExpandedNodesForCsv,
  hasNodeCellPopoverBreakdown,
  buildNodeCellPopoverData,
} = await import("../../services/performanceExpansionHelper.js");

const HEADER_MONTHS_12 = [
  "Apr 25", "May 25", "Jun 25", "Jul 25", "Aug 25", "Sep 25",
  "Oct 25", "Nov 25", "Dec 25", "Jan 26", "Feb 26", "Mar 26",
];

function buildSampleKeyData({ includeProductLines = true, includeLeadSources = true } = {}) {
  const mk12 = (fn) => Array.from({ length: 12 }, (_, m) => fn(m));
  return {
    currencySymbol: "£",
    thousandsSeparator: ",",
    vatRate: 0.2,
    splitEnabled: true,
    formOptions: {
      productLines: includeProductLines ? ["Advisory", "Delivery"] : [],
    },
    jobs: {
      all: [
        {
          id: 1,
          jobUuid: "job-1",
          client: "Acme Ltd",
          jobName: "Retainer A",
          type: "confirmed",
          projectRetainer: "Retainer",
          startDate: "2025-04-01",
          endDate: "2025-06-30",
          revenue: 3000,
          directCosts: 300,
          productLine: includeProductLines ? "PL1" : "",
          leadSource: includeLeadSources ? "Referral" : "",
        },
        {
          id: 2,
          jobUuid: "job-2",
          client: "Beta Co",
          jobName: "Website Build",
          type: "confirmed",
          projectRetainer: "Project",
          startDate: "2025-04-10",
          endDate: "2025-05-20",
          revenue: 6000,
          directCosts: 1000,
          productLine: includeProductLines ? "PL2" : "",
          leadSource: includeLeadSources ? "Inbound" : "",
        },
        {
          id: 3,
          jobUuid: "job-3",
          client: "Gamma PLC",
          jobName: "Discovery Sprint",
          type: "pipeline",
          projectRetainer: "Project",
          startDate: "2025-07-01",
          endDate: "2025-08-31",
          revenue: 4000,
          directCosts: 0,
          likelihood: "50%",
          productLine: includeProductLines ? "Advisory" : "",
          leadSource: includeLeadSources ? "Outbound" : "",
        },
      ],
    },
    salaries: {
      staff: [
        { name: "Alice Smith", role: "Lead Consultant", deliveryPct: "80%", actualAnnualCost: 60000 },
        { name: "Bob Jones", role: "Ops Manager", deliveryPct: "0%", actualAnnualCost: 48000 },
      ],
    },
    outgoings: {
      headers: { 1: HEADER_MONTHS_12 },
      contractors: [
        {
          name: "Freelance Dev",
          deliveryPct: "100%",
          rawAllocations: { 1: mk12((m) => (m === 0 ? 1500 : 0)) },
        },
      ],
      dividends: [
        {
          name: "Dividends as salary",
          deliveryPct: "50%",
          rawAllocations: { 1: mk12(() => 1000) },
        },
      ],
      expenses: [
        {
          name: "Software",
          isDelivery: false,
          rawAllocations: { 1: mk12((m) => (m === 0 ? 1000 : m === 1 ? 500 : 0)) },
        },
        {
          name: "Travel",
          isDelivery: false,
          rawAllocations: { 1: mk12((m) => (m === 0 ? 250 : 0)) },
        },
        {
          name: "Hosting",
          isDelivery: true,
          rawAllocations: { 1: mk12((m) => (m === 0 ? 300 : 0)) },
        },
      ],
      transactionsByMonth: {
        1: {
          0: [
            { c: "Software", d: "05 Apr 25", s: "Figma", r: "FIG-01", n: 400 },
            { c: "Software", d: "18 Apr 25", s: "Figma", r: "FIG-02", n: 200 },
            { c: "Software", d: "22 Apr 25", s: "AWS", r: "AWS-01", n: 150, u: true },
            { c: "Hosting", d: "10 Apr 25", s: "Cloudflare", r: "CF-01", n: 300 },
          ],
          1: [
            { c: "Software", d: "05 May 25", s: "Figma", r: "FIG-03", n: 500 },
          ],
        },
      },
      reconciledMonths: { 1: { 0: true, 1: true } },
    },
    outgoingsMeta: {
      mode: "Revenue",
      directCostsMode: "Contractors",
      makingUpCosBase: { 0: mk12((m) => (m === 0 ? 500 : 0)) },
      profitShareBaseDel: { 0: mk12((m) => (m === 0 ? 200 : 0)) },
      profitShareBaseNonDel: { 0: mk12((m) => (m === 0 ? 100 : 0)) },
    },
  };
}

test("cat63: resolveJobProductLineLabel and getAvailableGroupDimensions detect client metadata", () => {
  assert.equal(resolveJobProductLineLabel("PL1", ["Advisory", "Build"]), "Advisory");
  assert.equal(resolveJobProductLineLabel("PL1", [], { strictUsedCheck: true }), "");
  assert.equal(resolveJobProductLineLabel("Custom PL", [], { strictUsedCheck: true }), "Custom PL");

  const fullDims = getAvailableGroupDimensions(buildSampleKeyData(), {
    includeLineOption: true,
    includeLikelihoodOption: true,
  }).map((d) => d.id);
  assert.deepEqual(fullDims, ["jobType", "client", "job", "likelihood", "productLine", "leadSource", "line"]);

  const minimalDims = getAvailableGroupDimensions(
    buildSampleKeyData({ includeProductLines: false, includeLeadSources: false }),
    { includeLineOption: false }
  ).map((d) => d.id);
  assert.deepEqual(minimalDims, ["jobType", "client", "job"]);

  assert.equal(getDefaultGroupByForExpansion("confRev"), "jobType");
  assert.equal(getDefaultGroupByForExpansion("pipeRev"), "jobType");
  assert.equal(getDefaultGroupByForExpansion("totalRev"), "jobType");
  assert.equal(getDefaultGroupByForExpansion("cashPipeInflow"), "jobType");
  assert.equal(getDefaultGroupByForExpansion("dirCosts"), "client");

  assert.equal(resolveLikelihoodBucketLabel("10%"), "0-24%");
  assert.equal(resolveLikelihoodBucketLabel("25%"), "25-49%");
  assert.equal(resolveLikelihoodBucketLabel("60%"), "50-74%");
  assert.equal(resolveLikelihoodBucketLabel("80%"), "75%+");
});

test("cat63: getPerformanceRowExpansionType and isGroupingExpansionType map rows and enforce redaction", () => {
  assert.equal(getPerformanceRowExpansionType("Confirmed revenue"), "confRev");
  assert.equal(getPerformanceRowExpansionType("Pipeline income"), "pipeRev");
  assert.equal(getPerformanceRowExpansionType("Total revenue"), "totalRev");
  assert.equal(getPerformanceRowExpansionType("Pass-through costs"), "dirCosts");
  assert.equal(getPerformanceRowExpansionType("Staff costs - delivery"), "staffDel");
  assert.equal(getPerformanceRowExpansionType("Staff costs - non-delivery"), "staffNonDel");
  assert.equal(getPerformanceRowExpansionType("Other expenses - delivery"), "expDel");
  assert.equal(getPerformanceRowExpansionType("Other expenses - non-delivery"), "expNonDel");

  assert.equal(getPerformanceRowExpansionType("Gross profit"), null);
  assert.equal(getPerformanceRowExpansionType("Operating profit"), null);
  assert.equal(getPerformanceRowExpansionType("Gross profit margin %"), null);
  assert.equal(getPerformanceRowExpansionType("Staff costs - delivery", { isRestricted: true }), null);
  assert.equal(getPerformanceRowExpansionType("Confirmed revenue", { isRowRedacted: true }), null);

  assert.equal(isGroupingExpansionType("confRev"), true);
  assert.equal(isGroupingExpansionType("pipeRev"), true);
  assert.equal(isGroupingExpansionType("totalRev"), true);
  assert.equal(isGroupingExpansionType("dirCash_excl"), true);
  assert.equal(isGroupingExpansionType("cashDirCosts"), true);
  assert.equal(isGroupingExpansionType("expNonDel"), false);
});

test("cat63: buildPerformanceExpansionNodes groups confRev, pipeRev, totalRev across dimensions and includes NB", () => {
  const keyData = buildSampleKeyData();

  const byClient = buildPerformanceExpansionNodes({
    expType: "confRev",
    groupBy: "client",
    headerMonths: HEADER_MONTHS_12,
    yearIdx: 1,
    keyData,
  });
  const acme = byClient.find((n) => n.label === "Acme Ltd");
  const beta = byClient.find((n) => n.label === "Beta Co");
  assert.ok(acme, "Expected Acme Ltd client node");
  assert.ok(beta, "Expected Beta Co client node");
  assert.equal(acme.depth, 1);
  assert.equal(acme.children[0]?.depth, 2);
  assert.equal(acme.children[0]?.label, "Retainer A");

  const byProductLine = buildPerformanceExpansionNodes({
    expType: "totalRev",
    groupBy: "productLine",
    headerMonths: HEADER_MONTHS_12,
    yearIdx: 1,
    keyData,
    nbMonthlyValues: [0, 0, 0, 1200, 0, 0, 0, 0, 0, 0, 0, 0],
  });
  assert.ok(byProductLine.some((n) => n.label === "Advisory"), "Expected Advisory product line");
  assert.ok(byProductLine.some((n) => n.label === "Delivery"), "Expected Delivery product line");
  const nbNode = byProductLine.find((n) => n.label === "New business to find");
  assert.ok(nbNode, "Expected New business to find series under totalRev");
  assert.equal(nbNode.monthlyValues[3], 1200);

  const byLine = buildPerformanceExpansionNodes({
    expType: "totalRevSummary",
    groupBy: "line",
    headerMonths: HEADER_MONTHS_12,
    yearIdx: 1,
    keyData,
    parentMonthlyValues: Array(12).fill(1750),
    parentTotalValue: 1750 * 12,
    confMonthlyValues: Array(12).fill(1000),
    pipeMonthlyValues: Array(12).fill(500),
    nbMonthlyValues: Array(12).fill(250),
  });
  assert.deepEqual(
    byLine.map((n) => n.label),
    ["Confirmed revenue", "Pipeline revenue", "New business to find"]
  );
  assert.equal(byLine[0].totalValue, 12000);
});

test("cat63: Option A 3-level expense expansion aggregates Category -> Supplier + Forecast residual -> Transactions", () => {
  const keyData = buildSampleKeyData();
  const expNodes = buildPerformanceExpansionNodes({
    expType: "expNonDel",
    headerMonths: HEADER_MONTHS_12,
    yearIdx: 1,
    keyData,
  });

  const software = expNodes.find((n) => n.label === "Software");
  assert.ok(software, "Expected Software category");
  assert.equal(software.totalValue, 1500);
  assert.equal(software.monthlyValues[0], 1000);
  assert.equal(software.monthlyValues[1], 500);

  const figma = software.children.find((c) => c.label === "Figma");
  const aws = software.children.find((c) => c.label === "AWS");
  const residual = software.children.find((c) => c.label === "Forecast / unallocated");
  assert.ok(figma && aws && residual, "Expected Figma, AWS, and Forecast / unallocated");
  assert.equal(figma.monthlyValues[0], 600);
  assert.equal(figma.monthlyValues[1], 500);
  assert.equal(figma.totalValue, 1100);
  assert.equal(aws.monthlyValues[0], 150);
  // Apr Software alloc = 1000, Figma(600) + AWS(150) = 750 -> Forecast / unallocated = 250
  assert.equal(residual.monthlyValues[0], 250);
  assert.equal(residual.isAdjustment, true);
  // Level 3 dated transactions under Figma
  assert.equal(figma.children.length, 3);
  assert.equal(figma.children[0].depth, 3);
  assert.equal(figma.children[0].isTransaction, true);

  // Travel has 250 alloc and 0 transactions -> Level 1 only (no empty supplier residual)
  const travel = expNodes.find((n) => n.label === "Travel");
  assert.ok(travel);
  assert.equal(travel.children.length, 0);
});

test("cat63: 2-level staff expansion respects Senior restriction redaction", () => {
  const keyData = buildSampleKeyData();

  const restricted = buildPerformanceExpansionNodes({
    expType: "staffDel",
    headerMonths: HEADER_MONTHS_12,
    yearIdx: 1,
    keyData,
    isRestricted: true,
  });
  assert.deepEqual(restricted, []);

  const staffDel = buildPerformanceExpansionNodes({
    expType: "staffDel",
    headerMonths: HEADER_MONTHS_12,
    yearIdx: 1,
    keyData,
    isRestricted: false,
  });
  const sal = staffDel.find((n) => n.label === "Salaries");
  const con = staffDel.find((n) => n.label === "Contractors");
  const div = staffDel.find((n) => n.label === "Dividends as salary");
  const cos = staffDel.find((n) => n.label === "Making up CoS");
  const ps = staffDel.find((n) => n.label === "Profit share");
  assert.ok(sal && con && div && cos && ps, "Expected all 5 staff categories");
  assert.ok(sal.children.some((c) => c.label.includes("Alice Smith")), "Expected Alice under Salaries");
  assert.ok(con.children.some((c) => c.label.includes("Freelance Dev")), "Expected contractor under Contractors");
  assert.equal(con.children.some((c) => c.label.includes("Acme Ltd")), true, "Expected job direct costs in Contractors mode");
});

test("cat63: Summary Quarters/Halves bucketing and Senior restrictions", () => {
  const keyData = buildSampleKeyData();
  const periods = [
    { key: "Q1", label: "Q1", startIdx: 0, endIdx: 2 },
    { key: "Q2", label: "Q2", startIdx: 3, endIdx: 5 },
  ];
  const monthlyNodes = [
    {
      key: "c1",
      label: "Client A",
      depth: 1,
      monthlyValues: [100, 200, 300, 400, 500, 600],
      totalValue: 2100,
      children: [],
    },
  ];
  const bucketed = bucketExpansionNodesByPeriods(monthlyNodes, periods);
  assert.deepEqual(bucketed[0].monthlyValues, [600, 1500]);
  assert.equal(bucketed[0].totalValue, 2100);

  const blockedCos = buildSummarySectionExpansionNodes({
    summaryKey: "totalCos",
    periods,
    headerMonths: HEADER_MONTHS_12,
    yearIdx: 1,
    keyData,
    isRestricted: true,
    subRows: [],
  });
  assert.deepEqual(blockedCos, []);
});

test("cat63: Scenario toggles update scenario expansion nodes immediately", () => {
  const keyData = buildSampleKeyData();
  const withPipeline = buildPerformanceExpansionNodes({
    expType: "pipeRev",
    groupBy: "job",
    headerMonths: HEADER_MONTHS_12,
    yearIdx: 1,
    keyData,
    isScenarioView: true,
    scenariosConfig: { confirmedJobs: new Set(), disabledJobs: new Set() },
  });
  assert.ok(withPipeline.some((n) => n.label.includes("Discovery Sprint")));

  const disabledPipeline = buildPerformanceExpansionNodes({
    expType: "pipeRev",
    groupBy: "job",
    headerMonths: HEADER_MONTHS_12,
    yearIdx: 1,
    keyData,
    isScenarioView: true,
    scenariosConfig: { confirmedJobs: new Set(), disabledJobs: new Set([3]) },
  });
  assert.equal(disabledPipeline.some((n) => n.label.includes("Discovery Sprint")), false);
});

test("cat63: Budget, BudgetVariance, Cashflow expansions and CSV flattening work deterministically", () => {
  const keyData = buildSampleKeyData();
  const breakdown = {
    useGpMethod: true,
    isIncomeMode: false,
    directCostsMode: "Contractors",
    salaries: [{ name: "Alice Smith", delPct: 1, months: Array(24).fill(4000) }],
    contractors: [{ name: "Freelance Dev", delPct: 1, months: Array(24).fill(500) }],
    directCosts: [{ name: "Acme Job DC", months: Array(24).fill(100) }],
    expenses: [{ name: "Software", delPct: 0, months: Array(24).fill(300) }],
  };

  assert.deepEqual(buildBudgetExpansionNodes({ ddType: "staffDel", selectedYearIdx: 0, breakdown, isRestricted: true }), []);
  const budStaff = buildBudgetExpansionNodes({ ddType: "staffDel", selectedYearIdx: 0, breakdown, isRestricted: false });
  assert.equal(budStaff.find((n) => n.label === "Salaries")?.totalValue, 48000);

  const bvExp = buildBudgetVarianceExpansionNodes({
    metricKey: "expNonDel",
    viewMode: "ytd",
    limit: 2,
    selectedYearIdx: 0,
    headerMonths: HEADER_MONTHS_12,
    actParentMonthly: [1250, 500, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    budParentMonthly: Array(12).fill(300),
    keyData,
    budgetBreakdown: breakdown,
  });
  const bvSoftware = bvExp.find((n) => n.label === "Software");
  assert.ok(bvSoftware, "Expected merged Actual + Budget Software row");
  assert.equal(bvSoftware.actTotal, 1500);
  assert.equal(bvSoftware.budTotal, 600);

  const cfFlat = buildCashflowExpansionNodes({
    ddType: "cashTaxes",
    rollingMonths: ["Apr 25", "May 25"],
    parentValues: [1000, 500],
    getBreakdown: (m) => ({
      baseItems: [{ title: "Corporation tax", amount: m === 0 ? 1000 : 0 }, { title: "VAT", amount: m === 1 ? 500 : 0 }],
      adjTotal: 0,
    }),
    keyData: null,
  });
  assert.equal(cfFlat.length, 2);

  const flatRows = flattenExpandedNodesForCsv(
    [
      {
        key: "k1",
        label: "ParentCat",
        depth: 1,
        children: [{ key: "k2", label: "ChildSup", depth: 2, children: [] }],
      },
    ],
    { k1: true },
    (n) => `${n.depth}:${n.label}`
  );
  assert.deepEqual(flatRows, ["1:ParentCat", "2:ChildSup"]);

  const pop = buildNodeCellPopoverData({
    node: { label: "Software", children: [{ label: "Figma", subLabel: "", monthlyValues: [600], totalValue: 1100 }] },
    mIdx: 0,
    periodLabel: "Apr 25",
    cellVal: 1000,
  });
  assert.equal(pop.title, "Software");
  assert.equal(pop.items[0].amount, 600);
});

test("cat63: Unassigned sorts last, client/job lists sort alphabetically, and pipeline % likelihood buckets work", () => {
  const mkJob = (id, client, jobName, rev, opts = {}) => ({
    id,
    jobUuid: `j-${id}`,
    client,
    jobName,
    type: opts.type || "pipeline",
    projectRetainer: opts.projectRetainer || "Project",
    startDate: "2025-04-01",
    endDate: "2025-04-30",
    revenue: rev,
    directCosts: 0,
    likelihood: opts.likelihood || "50%",
    productLine: opts.productLine ?? "",
    leadSource: opts.leadSource ?? "",
  });

  const keyData = {
    currencySymbol: "£",
    thousandsSeparator: ",",
    vatRate: 0.2,
    splitEnabled: true,
    formOptions: { productLines: ["Zebra PL", "Alpha PL"] },
    jobs: {
      all: [
        mkJob(1, "Zed Ltd", "Zulu Task", 500, { type: "confirmed", productLine: "Zebra PL", leadSource: "Web" }),
        mkJob(2, "Alpha Ltd", "Bespoke", 200, { type: "confirmed", productLine: "Alpha PL", leadSource: "Referral" }),
        mkJob(3, "Alpha Ltd", "Audit", 100, { type: "confirmed", productLine: "", leadSource: "" }),
        mkJob(4, "Huge Corp", "Giant Unassigned", 99000, { type: "confirmed", productLine: "", leadSource: "" }),
        mkJob(10, "Zed Pipe", "Likely High", 1000, { likelihood: "90%" }),
        mkJob(11, "Alpha Pipe", "Likely Mid", 2000, { likelihood: "50%" }),
        mkJob(12, "Mid Pipe", "Likely LowMid", 3000, { likelihood: "30%" }),
        mkJob(13, "Low Pipe", "Likely Low", 4000, { likelihood: "10%" }),
      ],
    },
  };

  const confParentMonthly = [99800, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const pipeParentMonthly = [3200, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

  // Alphabetical client and job sorting
  const confByClient = buildPerformanceExpansionNodes({
    expType: "confRev",
    groupBy: "client",
    headerMonths: HEADER_MONTHS_12,
    parentMonthlyValues: confParentMonthly,
    parentTotalValue: 99800,
    yearIdx: 1,
    keyData,
  });
  assert.deepEqual(
    confByClient.map((n) => n.label),
    ["Alpha Ltd", "Huge Corp", "Zed Ltd"]
  );
  assert.deepEqual(
    confByClient[0].children.map((c) => c.label),
    ["Audit", "Bespoke"]
  );

  const confByJob = buildPerformanceExpansionNodes({
    expType: "confRev",
    groupBy: "job",
    headerMonths: HEADER_MONTHS_12,
    parentMonthlyValues: confParentMonthly,
    parentTotalValue: 99800,
    yearIdx: 1,
    keyData,
  });
  assert.deepEqual(
    confByJob.map((n) => n.label),
    ["Alpha Ltd – Audit", "Alpha Ltd – Bespoke", "Huge Corp – Giant Unassigned", "Zed Ltd – Zulu Task"]
  );

  // "Unassigned" forced last even when it has the highest £99k total
  const byPl = buildPerformanceExpansionNodes({
    expType: "confRev",
    groupBy: "productLine",
    headerMonths: HEADER_MONTHS_12,
    parentMonthlyValues: confParentMonthly,
    parentTotalValue: 99800,
    yearIdx: 1,
    keyData,
  });
  assert.deepEqual(
    byPl.map((n) => n.label),
    ["Alpha PL", "Zebra PL", "Unassigned"]
  );

  const byLs = buildPerformanceExpansionNodes({
    expType: "confRev",
    groupBy: "leadSource",
    headerMonths: HEADER_MONTHS_12,
    parentMonthlyValues: confParentMonthly,
    parentTotalValue: 99800,
    yearIdx: 1,
    keyData,
  });
  assert.deepEqual(
    byLs.map((n) => n.label),
    ["Referral", "Web", "Unassigned"]
  );

  // Pipeline % likelihood ordering
  const pipeByLik = buildPerformanceExpansionNodes({
    expType: "pipeRev",
    groupBy: "likelihood",
    headerMonths: HEADER_MONTHS_12,
    parentMonthlyValues: pipeParentMonthly,
    parentTotalValue: 3200,
    yearIdx: 1,
    keyData,
  });
  assert.deepEqual(
    pipeByLik.map((n) => n.label),
    ["0-24%", "25-49%", "50-74%", "75%+"]
  );
  assert.equal(pipeByLik[0].children[0]?.label, "Low Pipe – Likely Low");
  assert.equal(pipeByLik[3].children[0]?.label, "Zed Pipe – Likely High");
});

test("cat63: Cashflow Net Payroll, HMRC, and Pension expand to alphabetical employees + EA while enforcing Senior redaction", () => {
  const empZ = Array(26).fill("");
  empZ[0] = "Zara Khan";
  empZ[1] = "Producer";
  // Apr 25 (col 11..17): sal=2000, eeNic=100, erNic=200, stu=0, eePen=50, erPen=40, paye=300
  empZ[11] = "£2,000.00";
  empZ[12] = "£100.00";
  empZ[13] = "£200.00";
  empZ[14] = "£0.00";
  empZ[15] = "£50.00";
  empZ[16] = "£40.00";
  empZ[17] = "£300.00";
  // May 25 (col 18..24)
  empZ[18] = "£2,000.00";
  empZ[19] = "£100.00";
  empZ[20] = "£200.00";
  empZ[21] = "£0.00";
  empZ[22] = "£50.00";
  empZ[23] = "£40.00";
  empZ[24] = "£300.00";

  const empA = Array(26).fill("");
  empA[0] = "Alice Brown";
  empA[1] = "Designer";
  empA[11] = "£3,000.00";
  empA[12] = "£150.00";
  empA[13] = "£300.00";
  empA[14] = "£20.00";
  empA[15] = "£80.00";
  empA[16] = "£60.00";
  empA[17] = "£400.00";
  empA[18] = "£3,000.00";
  empA[19] = "£150.00";
  empA[20] = "£300.00";
  empA[21] = "£20.00";
  empA[22] = "£80.00";
  empA[23] = "£60.00";
  empA[24] = "£400.00";

  const deepDive = Array.from({ length: 59 }, () => Array(26).fill(""));
  deepDive[0] = empZ;
  deepDive[1] = empA;
  // Totals row 51 (erNic sum = 500)
  deepDive[51][13] = "£500.00";
  // Row 56: Net Payroll cash (Apr: (2000-100-40-300)=1560 + (3000-150-60-400)=2390 = 3950; May: 1550+2350=3900)
  deepDive[56][11] = "£3,950.00";
  deepDive[56][18] = "£3,900.00";
  // Row 57: HMRC cash in May (Monthly lag from Apr, after £500 EA credit: (100+300)+(150+20+400) = 970)
  deepDive[57][18] = "£970.00";
  // Row 58: Pension cash in May (1-month lag from Apr: (50+40)+(80+60) = 230)
  deepDive[58][18] = "£230.00";

  const monthHeaders = Array(26).fill("");
  monthHeaders[11] = "Apr 25";
  monthHeaders[18] = "May 25";

  const salKeyData = {
    salaries: { monthHeaders, deepDive, staff: [] },
  };

  assert.deepEqual(
    buildCashflowExpansionNodes({
      ddType: "cashSalaries",
      rollingMonths: ["Apr 25", "May 25"],
      parentValues: [-3950, -5100],
      keyData: salKeyData,
      isRestricted: true,
    }),
    []
  );

  const salNodes = buildCashflowExpansionNodes({
    ddType: "cashSalaries",
    rollingMonths: ["Apr 25", "May 25"],
    parentValues: [-3950, -5100],
    keyData: salKeyData,
    isRestricted: false,
  });
  const netNode = salNodes.find((n) => n.label === "Net Payroll");
  const hmrcNode = salNodes.find((n) => n.label === "HMRC (PAYE & NICs)");
  const penNode = salNodes.find((n) => n.label === "Pension");
  assert.ok(netNode && hmrcNode && penNode, "Expected Net Payroll, HMRC, and Pension sections");

  assert.deepEqual(
    netNode.children.map((c) => c.label),
    ["Alice Brown – Designer", "Zara Khan – Producer"]
  );
  assert.deepEqual(netNode.children[0].monthlyValues, [-2390, -2350]);
  assert.deepEqual(netNode.children[1].monthlyValues, [-1560, -1550]);

  const eaChild = hmrcNode.children.find((c) => c.label === "Employment allowance");
  assert.ok(eaChild, "Expected Employment allowance credit row under HMRC");
  assert.deepEqual(eaChild.monthlyValues, [0, 500]);

  assert.deepEqual(
    penNode.children.map((c) => c.label),
    ["Alice Brown – Designer", "Zara Khan – Producer"]
  );
  assert.deepEqual(penNode.children[0].monthlyValues, [0, -140]);
  assert.deepEqual(penNode.children[1].monthlyValues, [0, -90]);
});

test("cat63: MonthView excluded, Year 0 gated, blue table text #0047AB enforced, popovers preserved, and zero forbidden tokens", () => {
  const monthViewSrc = readRel("components/portal/MonthView.jsx");
  assert.equal(monthViewSrc.includes("performanceExpansionHelper"), false, "MonthView must remain out of scope");
  assert.equal(monthViewSrc.includes("SubtleExpansionArrow"), false, "MonthView must not render expansion arrows");

  const fySrc = readRel("components/portal/PerformanceFYView.jsx");
  const ytdSrc = readRel("components/portal/PerformanceYTDView.jsx");
  const scenSrc = readRel("components/portal/ScenariosView.jsx");
  const budSrc = readRel("components/portal/BudgetView.jsx") + "\n" + readRel("components/BudgetView.jsx");
  const varSrc = readRel("components/portal/BudgetVarianceView.jsx");
  const cashSrc = readRel("components/portal/CashflowView.jsx");
  const expRowsSrc = readRel("components/portal/PerformanceExpandedRows.jsx");

  assert.match(fySrc, /!isYear0[\s\S]{0,60}getPerformanceRowExpansionType/);
  assert.match(ytdSrc, /!isYear0[\s\S]{0,60}getPerformanceRowExpansionType/);
  assert.match(scenSrc, /!isYear0[\s\S]{0,60}getPerformanceRowExpansionType/);

  for (const [name, src] of [
    ["PerformanceFYView.jsx", fySrc],
    ["PerformanceYTDView.jsx", ytdSrc],
    ["ScenariosView.jsx", scenSrc],
  ]) {
    const declIdx = src.indexOf("const activeYearIdx");
    const depIdx = src.indexOf("[activeYearIdx");
    assert.ok(declIdx !== -1 && (depIdx === -1 || declIdx < depIdx), `${name} must declare activeYearIdx before referencing it in useEffect deps`);
  }

  assert.match(fySrc, /<DeepDivePopover/);
  assert.match(ytdSrc, /<DeepDivePopover/);
  assert.match(scenSrc, /<DeepDivePopover/);
  assert.match(budSrc, /<DeepDivePopover/);
  assert.match(cashSrc, /<DeepDivePopover/);

  assert.equal(expRowsSrc.includes("#1e293b"), false, "PerformanceExpandedRows must use #0047AB blue instead of #1e293b");
  assert.equal(expRowsSrc.includes("#334155"), false, "PerformanceExpandedRows must use #0047AB blue instead of #334155");
  assert.equal(expRowsSrc.includes("#475569"), false, "PerformanceExpandedRows must use #0047AB blue instead of #475569");
  assert.ok(expRowsSrc.includes("#0047AB"), "PerformanceExpandedRows must style expanded text in #0047AB");

  const forbidden = [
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
  const budWrapSrc = readRel("components/portal/BudgetView.jsx");
  for (const [name, src] of [
    ["PerformanceExpandedRows.jsx", expRowsSrc],
    ["PerformanceFYView.jsx", fySrc],
    ["PerformanceYTDView.jsx", ytdSrc],
    ["ScenariosView.jsx", scenSrc],
    ["BudgetView wrapper", budWrapSrc],
    ["BudgetVarianceView.jsx", varSrc],
    ["CashflowView.jsx", cashSrc],
  ]) {
    for (const tok of forbidden) {
      assert.equal(src.includes(tok), false, `${name} must not contain forbidden token ${tok}`);
    }
  }
  for (const tok of forbidden.filter((t) => t !== "colIndex" && t !== "sheetRow")) {
    assert.equal(budSrc.includes(tok), false, `BudgetView.jsx must not contain forbidden token ${tok}`);
  }
  assert.match(budSrc, /const cleanSubtitle = isSysAdmin/, "BudgetView.jsx must gate coordinate subtitles behind isSysAdmin");
  assert.match(budSrc, /sanitizeSpreadsheetTerms/, "BudgetView.jsx must sanitize spreadsheet terms for non-admins");
});

test("cat63: showExpansionBreakdowns client setting defaults to Yes, round-trips Yes/No, propagates cleanly, and gates UI", async () => {
  // 1. UI + Search index checks (adminOnly inside "Pulse portal", sentence case)
  const clientSettingsViewSrc = readRel("components/ClientSettingsView.jsx");
  assert.match(clientSettingsViewSrc, /"Show expansion breakdowns\?"/);
  assert.match(clientSettingsViewSrc, /setting-pulse-showExpansionBreakdowns/);
  assert.match(clientSettingsViewSrc, /settings\.pulse\?\.showExpansionBreakdowns\s*!==\s*"No"/);

  const expSearchEntry = CLIENT_SETTINGS_SEARCH_INDEX.find(
    (item) => item.id === "setting-pulse-showExpansionBreakdowns"
  );
  assert.ok(expSearchEntry, "Expected search index entry for setting-pulse-showExpansionBreakdowns");
  assert.equal(expSearchEntry.section, "pulse");
  assert.equal(expSearchEntry.adminOnly, true);
  assert.equal(searchClientSettings("expansion breakdowns", { isAdmin: false }).length, 0);
  assert.ok(
    searchClientSettings("expansion breakdowns", { isAdmin: true }).some(
      (i) => i.id === "setting-pulse-showExpansionBreakdowns"
    )
  );

  // 2. New client provisioning (via utils/newClientDefaultsConfig.js) + extractTypedKeyInfoFromGrids default to "Yes" and preserve "No"
  const defaultsCfgSrc = readRel("utils/newClientDefaultsConfig.js");
  assert.match(defaultsCfgSrc, /showExpansionBreakdowns:\s*"Yes"/);
  const masterAdminSrc = readRel("services/masterEngineAdminService.js");
  assert.match(masterAdminSrc, /portal_feature_flags:\s*\{\s*\.\.\.profile\.portalFeatureFlags\s*\}/);

  const defaultedKeyInfo = extractTypedKeyInfoFromGrids({
    clientKeyInfoGrid: [["", "ExpDefaultCo"]],
    existingTenantKeyInfo: { portal_feature_flags: { showBudget: "Yes" } },
  });
  assert.equal(defaultedKeyInfo.portal_feature_flags.showExpansionBreakdowns, "Yes");

  const preservedNoKeyInfo = extractTypedKeyInfoFromGrids({
    clientKeyInfoGrid: [["", "ExpNoCo"]],
    existingTenantKeyInfo: { portal_feature_flags: { showExpansionBreakdowns: "No" } },
  });
  assert.equal(preservedNoKeyInfo.portal_feature_flags.showExpansionBreakdowns, "No");

  // 3. Relational saveClientSettings / getClientSettings round-trip ("Yes" default -> "No" -> "Yes")
  const fixture = buildPureRelationalPhase9TenantFixture({ clientName: "ExpansionFlagCo" });
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });

  const initialSettings = await getClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    bypassCache: true,
  });
  assert.equal(initialSettings.pulse.showExpansionBreakdowns, "Yes");

  await saveClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    deferMasterRecompute: true,
    settings: { pulse: { showExpansionBreakdowns: "No" } },
  });
  const { data: afterNo } = await supabase
    .from("tenant_key_info")
    .select("portal_feature_flags")
    .eq("client_id", fixture.clientId)
    .single();
  assert.equal(afterNo.portal_feature_flags.showExpansionBreakdowns, "No");

  const readBackNo = await getClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    bypassCache: true,
  });
  assert.equal(readBackNo.pulse.showExpansionBreakdowns, "No");

  await saveClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    deferMasterRecompute: true,
    settings: { pulse: { showExpansionBreakdowns: "Yes" } },
  });
  const readBackYes = await getClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    bypassCache: true,
  });
  assert.equal(readBackYes.pulse.showExpansionBreakdowns, "Yes");

  // 4. MetricSeries & Portal payloads default true and flip false when flag === "No"
  const calMonths = Array.from({ length: 48 }, (_, i) => {
    const dt = new Date(Date.UTC(2024, 3 + i, 1));
    const ym = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    return { ym, colIdx: 1 + i };
  });
  const mockSeries = {
    fyCount: 4,
    fyStartIso: "2024-04-01",
    bridgeOffsetYears: 0,
    tenantKeyInfo: { currency_symbol: "£", thousands_separator: ",", revenue_or_income_mode: "Revenue" },
    fyCalendar: { months: calMonths },
    scopes: {
      dashboard: { rowsByKey: {}, labelsByKey: {}, fyTotalsByFy: [{}, {}, {}, {}], statuses: [] },
      cashflow: { rowsByKey: {}, labelsByKey: {}, fyTotalsByFy: [{}, {}, {}, {}], statuses: [] },
    },
  };
  const keyInfoStub = [[], [], [], ["", "", "", "£"], ["", "", "", ","]];

  const defaultPortalBuilt = buildPortalHomeAndPerformanceFromSeries({
    series: mockSeries,
    keyInfoData: keyInfoStub,
    featureFlags: {},
    clientName: "ExpansionFlagCo",
  });
  assert.equal(defaultPortalBuilt.payload.showExpansionBreakdowns, true);
  assert.equal(defaultPortalBuilt.payload.clientInfo.showExpansionBreakdowns, true);
  assert.equal(defaultPortalBuilt.performanceData.showExpansionBreakdowns, true);

  const disabledPortalBuilt = buildPortalHomeAndPerformanceFromSeries({
    series: mockSeries,
    keyInfoData: keyInfoStub,
    featureFlags: { showExpansionBreakdowns: "No" },
    clientName: "ExpansionFlagCo",
  });
  assert.equal(disabledPortalBuilt.payload.showExpansionBreakdowns, false);
  assert.equal(disabledPortalBuilt.payload.clientInfo.showExpansionBreakdowns, false);
  assert.equal(disabledPortalBuilt.performanceData.showExpansionBreakdowns, false);

  const defaultCash = buildPortalCashPayloadFromSeries({ series: mockSeries, kiCtx: { portalFeatureFlags: {} } });
  const disabledCash = buildPortalCashPayloadFromSeries({
    series: mockSeries,
    kiCtx: { portalFeatureFlags: { showExpansionBreakdowns: "No" } },
  });
  assert.equal(defaultCash.showExpansionBreakdowns, true);
  assert.equal(disabledCash.showExpansionBreakdowns, false);

  // 5. All 6 view components, Portal page, and PMA ViewsScreen wire and gate on showExpansionBreakdowns
  const portalIdxSrc = readRel("pages/portal/index.jsx");
  const viewsScreenSrc = readRel("components/ViewsScreen.jsx");
  assert.match(portalIdxSrc, /const showExpansionBreakdowns =/);
  assert.match(viewsScreenSrc, /const showExpansionBreakdowns =/);
  for (const [name, relPath] of [
    ["PerformanceFYView.jsx", "components/portal/PerformanceFYView.jsx"],
    ["PerformanceYTDView.jsx", "components/portal/PerformanceYTDView.jsx"],
    ["ScenariosView.jsx", "components/portal/ScenariosView.jsx"],
    ["BudgetView.jsx", "components/portal/BudgetView.jsx"],
    ["BudgetVarianceView.jsx", "components/portal/BudgetVarianceView.jsx"],
    ["CashflowView.jsx", "components/portal/CashflowView.jsx"],
  ]) {
    const viewSrc = relPath === "components/portal/BudgetView.jsx"
      ? readRel(relPath) + "\n" + readRel("components/BudgetView.jsx")
      : readRel(relPath);
    assert.match(viewSrc, /showExpansionBreakdowns = true/, `${name} must accept showExpansionBreakdowns = true`);
    assert.match(viewSrc, /const expansionsEnabled = Boolean/, `${name} must compute expansionsEnabled`);
  }
});

test("cat63: Job type hidden when single-type, category-first folder expansion works lazily, and Salaries cash rows 73-75 sync cleanly", () => {
  // 1. All Project or all Retainer omits "Job type"; mixed includes it; scoped checks work
  const projectsOnlyKeyData = {
    jobs: {
      all: [
        { id: 1, client: "A", jobName: "P1", type: "confirmed", projectRetainer: "Project", leadSource: "Web" },
        { id: 2, client: "B", jobName: "P2", type: "pipeline", projectRetainer: "Project" },
      ],
    },
  };
  assert.deepEqual(
    getAvailableGroupDimensions(projectsOnlyKeyData, { jobsScope: "all" }).map((d) => d.id),
    ["client", "job", "leadSource"]
  );
  assert.equal(getDefaultGroupByForExpansion("confRev", getAvailableGroupDimensions(projectsOnlyKeyData)), "client");

  const retainersOnlyKeyData = {
    jobs: {
      all: [
        { id: 1, client: "A", jobName: "R1", type: "confirmed", projectRetainer: "Retainer" },
        { id: 2, client: "B", jobName: "R2", type: "confirmed", isRetainer: true },
      ],
    },
  };
  assert.deepEqual(
    getAvailableGroupDimensions(retainersOnlyKeyData, { jobsScope: "all" }).map((d) => d.id),
    ["client", "job"]
  );

  // sample keyData has mixed confirmed (Retainer + Project) but pipeline is Project-only
  const sampleKd = buildSampleKeyData();
  assert.equal(
    getAvailableGroupDimensions(sampleKd, { jobsScope: "confirmed" }).some((d) => d.id === "jobType"),
    true
  );
  assert.equal(
    getAvailableGroupDimensions(sampleKd, { jobsScope: "pipeline", includeLikelihoodOption: true }).some(
      (d) => d.id === "jobType"
    ),
    false
  );

  // 2. Lazy buildDimensionFolderNodes shifts expanded children +1 depth and shows empty notice cleanly
  const dims = [
    { id: "client", label: "Client" },
    { id: "job", label: "Job" },
  ];
  let buildCalls = 0;
  const collapsedFolders = buildDimensionFolderNodes({
    prefix: "conf:0",
    dimensions: dims,
    openMap: {},
    buildChildrenForDim: () => {
      buildCalls++;
      return [];
    },
  });
  assert.equal(buildCalls, 0, "Collapsed dimension folders must not compute children eagerly");
  assert.equal(collapsedFolders.length, 2);
  assert.equal(collapsedFolders[0].isDimensionGroup, true);
  assert.equal(collapsedFolders[0].hasChildren, true);
  assert.deepEqual(collapsedFolders[0].monthlyValues, []);

  const expandedFolders = buildDimensionFolderNodes({
    prefix: "conf:0",
    dimensions: dims,
    openMap: { "conf:0:dim:client": true, "conf:0:dim:job": true },
    buildChildrenForDim: (dimId) =>
      dimId === "client"
        ? [{ key: "c1", label: "Acme", depth: 1, monthlyValues: [100], totalValue: 100, children: [{ key: "j1", label: "Work", depth: 2, monthlyValues: [100], totalValue: 100, children: [] }] }]
        : [],
  });
  assert.equal(expandedFolders[0].children[0].depth, 2);
  assert.equal(expandedFolders[0].children[0].children[0].depth, 3);
  assert.equal(expandedFolders[1].children[0].isDimensionEmpty, true);
  assert.match(expandedFolders[1].children[0].label, /No breakdown items/);

  // 3. All 5 grouping views wire buildDimensionFolderNodes and omit RevenueGroupByBarRow
  for (const relPath of [
    "components/portal/PerformanceFYView.jsx",
    "components/portal/PerformanceYTDView.jsx",
    "components/portal/ScenariosView.jsx",
    "components/portal/BudgetVarianceView.jsx",
    "components/portal/CashflowView.jsx",
  ]) {
    const src = relPath === "components/portal/BudgetView.jsx"
      ? readRel(relPath) + "\n" + readRel("components/BudgetView.jsx")
      : readRel(relPath);
    assert.match(src, /buildDimensionFolderNodes/, `${relPath} must use buildDimensionFolderNodes`);
    assert.equal(src.includes("RevenueGroupByBarRow"), false, `${relPath} must not reference RevenueGroupByBarRow`);
  }

  // 4. Salaries row 73-75 sync contracts in pureRelationalCalcEngine.js & key-data.js
  const calcSrc = readRel("services/calcEngine/pureRelationalCalcEngine.js");
  assert.match(calcSrc, /\["359",\s*"netPayCash",\s*false\]/);
  assert.match(calcSrc, /\["360",\s*"hmrcCash",\s*false\]/);
  assert.match(calcSrc, /\["361",\s*"pensionCash",\s*false\]/);

  const keyDataSrc = readRel("pages/api/portal/key-data.js");
  assert.match(keyDataSrc, /_salCashV:\s*2/);
  assert.match(keyDataSrc, /startRow0:\s*72,\s*endRow0:\s*74/);
});

test("cat63: Expansion state keys stay identical across financial years and clickable cells render dashed popover underlines", () => {
  const yr1Headers = [
    "Apr 25", "May 25", "Jun 25", "Jul 25", "Aug 25", "Sep 25",
    "Oct 25", "Nov 25", "Dec 25", "Jan 26", "Feb 26", "Mar 26",
  ];
  const yr2Headers = [
    "Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26",
    "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27",
  ];

  // KeyInfo with pipeline buckets and expenses across BOTH FY1 and FY2,
  // plus extra items only present in FY1 (so array indices would shift if used in keys)
  const multiYearKd = {
    currencySymbol: "£",
    thousandsSeparator: ",",
    vatRate: 0.2,
    splitEnabled: true,
    jobs: {
      all: [
        { id: 1, jobUuid: "p1", client: "Zed Co", jobName: "Pipe Low Y1", type: "pipeline", projectRetainer: "Project", startDate: "2025-05-01", endDate: "2025-05-31", revenue: 1000, likelihood: "10%" },
        { id: 2, jobUuid: "p2", client: "Acme Ltd", jobName: "Pipe High Y1", type: "pipeline", projectRetainer: "Project", startDate: "2025-06-01", endDate: "2025-06-30", revenue: 2000, likelihood: "80%" },
        { id: 3, jobUuid: "p3", client: "Acme Ltd", jobName: "Pipe High Y2", type: "pipeline", projectRetainer: "Project", startDate: "2026-06-01", endDate: "2026-06-30", revenue: 3000, likelihood: "90%" },
      ],
    },
    salaries: { staff: [{ name: "Alice Smith", role: "Lead", deliveryPct: "100%", actualAnnualCost: 60000 }] },
    outgoings: {
      headers: { 1: yr1Headers, 2: yr2Headers },
      expenses: [
        { name: "Advertising", isDelivery: false, rawAllocations: { 1: Array(12).fill(500), 2: Array(12).fill(0) } },
        { name: "Software", isDelivery: false, rawAllocations: { 1: Array(12).fill(200), 2: Array(12).fill(300) } },
      ],
      transactionsByMonth: {
        1: { 0: [{ c: "Software", d: "05 Apr 25", s: "Zoom", r: "Z-1", n: 50 }, { c: "Software", d: "06 Apr 25", s: "Figma", r: "F-1", n: 150 }] },
        2: { 0: [{ c: "Software", d: "05 Apr 26", s: "Figma", r: "F-2", n: 300 }] },
      },
      reconciledMonths: { 1: { 0: true }, 2: { 0: true } },
    },
    outgoingsMeta: { mode: "Revenue", directCostsMode: "Contractors" },
  };

  const pipeY1 = buildPerformanceExpansionNodes({ expType: "pipeRev", groupBy: "likelihood", headerMonths: yr1Headers, yearIdx: 1, keyData: multiYearKd });
  const pipeY2 = buildPerformanceExpansionNodes({ expType: "pipeRev", groupBy: "likelihood", headerMonths: yr2Headers, yearIdx: 2, keyData: multiYearKd });
  assert.equal(pipeY1.find((n) => n.label === "75%+")?.key, pipeY2.find((n) => n.label === "75%+")?.key);
  assert.equal(pipeY1.find((n) => n.label === "75%+")?.key, "pipeRev:likelihood:grp:75%+");

  const expY1 = buildPerformanceExpansionNodes({ expType: "expNonDel", headerMonths: yr1Headers, yearIdx: 1, keyData: multiYearKd });
  const expY2 = buildPerformanceExpansionNodes({ expType: "expNonDel", headerMonths: yr2Headers, yearIdx: 2, keyData: multiYearKd });
  const swY1 = expY1.find((n) => n.label === "Software");
  const swY2 = expY2.find((n) => n.label === "Software");
  assert.equal(swY1?.key, swY2?.key);
  assert.equal(swY1?.children.find((c) => c.label === "Figma")?.key, swY2?.children.find((c) => c.label === "Figma")?.key);

  const budBd = {
    useGpMethod: true,
    salaries: [{ name: "Alice Smith", delPct: 1, months: Array(24).fill(4000) }],
  };
  const budS1 = buildBudgetExpansionNodes({ ddType: "staffDel", selectedYearIdx: 0, breakdown: budBd });
  const budS2 = buildBudgetExpansionNodes({ ddType: "staffDel", selectedYearIdx: 1, breakdown: budBd });
  assert.equal(budS1.find((n) => n.label === "Salaries")?.key, budS2.find((n) => n.label === "Salaries")?.key);

  // Views only reset expandedRows on [clientName] (not year switches) and omit year indices from dimension prefixes
  for (const [name, relPath] of [
    ["PerformanceFYView.jsx", "components/portal/PerformanceFYView.jsx"],
    ["PerformanceYTDView.jsx", "components/portal/PerformanceYTDView.jsx"],
    ["ScenariosView.jsx", "components/portal/ScenariosView.jsx"],
    ["BudgetView.jsx", "components/portal/BudgetView.jsx"],
    ["BudgetVarianceView.jsx", "components/portal/BudgetVarianceView.jsx"],
  ]) {
    const src = relPath === "components/portal/BudgetView.jsx"
      ? readRel(relPath) + "\n" + readRel("components/BudgetView.jsx")
      : readRel(relPath);
    assert.doesNotMatch(
      src,
      /setExpandedRows\(\{\}\)[\s\S]{0,160}\[(?:activeYearIdx|selectedYearIdx|userYearIdx|effectiveFyIdx)/,
      `${name} must NOT reset expandedRows on financial year changes`
    );
    assert.match(
      src,
      /setExpandedRows\(\{\}\)[\s\S]{0,160}\[(?:clientName|effectiveClient\?\.clientId,\s*effectiveClient\?\.clientName)\]/,
      `${name} must still reset expandedRows on client change`
    );
    assert.doesNotMatch(
      src,
      /prefix:\s*`[^`]*\$\{(?:activeYearIdx|selectedYearIdx)\}`/,
      `${name} must not include activeYearIdx/selectedYearIdx in dimension folder prefix`
    );
  }

  // Clickable cells in PerformanceExpandedRows have dashed underline & offset; Cashflow passes #0047AB underlineColor
  const expRowsSrc = readRel("components/portal/PerformanceExpandedRows.jsx");
  assert.match(expRowsSrc, /textDecoration:\s*canClick\s*\?\s*`underline dashed/);
  assert.match(expRowsSrc, /textDecoration:\s*canClickTotal\s*\?\s*`underline dashed/);
  assert.match(expRowsSrc, /textUnderlineOffset:\s*"2px"/);
  const cashSrc = readRel("components/portal/CashflowView.jsx");
  assert.match(cashSrc, /underlineColor="#0047AB"/);
});

test("cat63: leaf expansion rows disable popovers and dashed underlines while preserving parent breakdowns and Compare Mode", () => {
  const txnLeaf = {
    key: "exp:cat:software:sup:figma:txn:0",
    label: "1-Apr-26",
    subLabel: "Pending",
    depth: 3,
    monthlyValues: [39.78, 0],
    totalValue: 39.78,
    isTransaction: true,
    children: [],
  };
  const jobLeaf = {
    key: "exp:job:alpha",
    label: "Brand Refresh",
    subLabel: "Confirmed · Project",
    depth: 2,
    monthlyValues: [1500, 0],
    totalValue: 1500,
    children: [],
  };
  const adjLeaf = {
    key: "exp:adj",
    label: "Forecast / unallocated",
    depth: 2,
    monthlyValues: [0, 200],
    totalValue: 200,
    isAdjustment: true,
    children: [],
  };
  const dimGroupNode = {
    key: "dim:client",
    label: "Client",
    depth: 1,
    isDimensionGroup: true,
    children: [jobLeaf],
  };
  const dimEmptyNode = {
    key: "dim:client:empty",
    label: "No client items",
    depth: 2,
    isDimensionEmpty: true,
    monthlyValues: [100, 0],
    totalValue: 100,
    children: [jobLeaf],
  };

  // Leaf and dimension-holder nodes never report a popover breakdown
  assert.equal(hasNodeCellPopoverBreakdown(txnLeaf, 0), false);
  assert.equal(hasNodeCellPopoverBreakdown(txnLeaf, -1), false);
  assert.equal(hasNodeCellPopoverBreakdown(jobLeaf, 0), false);
  assert.equal(hasNodeCellPopoverBreakdown(jobLeaf, -1), false);
  assert.equal(hasNodeCellPopoverBreakdown(adjLeaf, 1), false);
  assert.equal(hasNodeCellPopoverBreakdown(dimGroupNode, 0), false);
  assert.equal(hasNodeCellPopoverBreakdown(dimEmptyNode, 0), false);

  // buildNodeCellPopoverData returns null for leaf nodes instead of echoing the row itself
  assert.equal(
    buildNodeCellPopoverData({ node: txnLeaf, mIdx: 0, periodLabel: "Apr 26", cellVal: 39.78 }),
    null
  );
  assert.equal(
    buildNodeCellPopoverData({ node: txnLeaf, mIdx: -1, periodLabel: "FY Total", cellVal: 39.78 }),
    null
  );

  // Parent node with children only in Apr (mIdx 0) and zero in May (mIdx 1)
  const supplierParent = {
    key: "exp:cat:software:sup:figma",
    label: "Figma",
    depth: 2,
    monthlyValues: [39.78, 0],
    totalValue: 39.78,
    children: [txnLeaf],
  };
  assert.equal(hasNodeCellPopoverBreakdown(supplierParent, 0), true);
  assert.equal(hasNodeCellPopoverBreakdown(supplierParent, 1), false);
  assert.equal(hasNodeCellPopoverBreakdown(supplierParent, -1), true);

  assert.equal(
    buildNodeCellPopoverData({ node: supplierParent, mIdx: 1, periodLabel: "May 26", cellVal: 0 }),
    null
  );
  const aprSupplierPopover = buildNodeCellPopoverData({
    node: supplierParent,
    mIdx: 0,
    periodLabel: "Apr 26",
    cellVal: 39.78,
  });
  assert.ok(aprSupplierPopover);
  assert.equal(aprSupplierPopover.title, "Figma");
  assert.equal(aprSupplierPopover.items.length, 1);
  assert.equal(aprSupplierPopover.items[0].name, "1-Apr-26");
  assert.equal(aprSupplierPopover.items[0].amount, 39.78);

  // Category -> Supplier -> Transaction and Client -> Job also retain parent popovers
  const categoryParent = {
    key: "exp:cat:software",
    label: "Software",
    depth: 1,
    monthlyValues: [39.78, 200],
    totalValue: 239.78,
    children: [supplierParent, adjLeaf],
  };
  assert.equal(hasNodeCellPopoverBreakdown(categoryParent, 0), true);
  assert.equal(hasNodeCellPopoverBreakdown(categoryParent, 1), true);
  assert.equal(hasNodeCellPopoverBreakdown(categoryParent, -1), true);

  // Source contract: PerformanceExpandedRows gates popovers on hasNodeCellPopoverBreakdown while keeping Compare Mode & exactTitle
  const expRowsSrc = readRel("components/portal/PerformanceExpandedRows.jsx");
  assert.match(expRowsSrc, /import\s*\{\s*hasNodeCellPopoverBreakdown\s*\}\s*from\s*"\.\.\/\.\.\/services\/performanceExpansionHelper"/);
  assert.match(expRowsSrc, /canClick\s*=\s*Boolean\([\s\S]*?hasNodeCellPopoverBreakdown\(node,\s*mIdx\)/);
  assert.match(expRowsSrc, /canClickTotal\s*=\s*Boolean\([\s\S]*?hasNodeCellPopoverBreakdown\(node,\s*-1\)/);
  assert.match(expRowsSrc, /const canInteract = canClick \|\| isCompareActive;/);
  assert.match(expRowsSrc, /title=\{exactTitle\}/);
});

test("cat63: Cashflow Contractors mode merges job direct costs into single unified list while Pass-through mode separates & labels reliably", () => {
  const mkMockCashSeries = (revMode, dcMode) => ({
    fyCount: 3,
    bridgeOffsetYears: 0,
    fyCalendar: {
      months: Array.from({ length: 36 }, (_, i) => {
        const dt = new Date(Date.UTC(2025, 3 + i, 1));
        return { ym: `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}` };
      }),
    },
    tenantKeyInfo: {
      revenue_or_income_mode: revMode,
      direct_costs_mode: dcMode,
      currency_symbol: "£",
      thousands_separator: ",",
    },
    inputs: { cashAdjustments: [] },
    scopes: {
      cashflow: {
        labelsByKey: {},
        rowsByKey: {},
      },
    },
  });

  // 1. /api/portal/cash series payload emits mode and directCostsMode cleanly (Income forces Pass-through)
  const contrCashPayload = buildPortalCashPayloadFromSeries({ series: mkMockCashSeries("Revenue", "Contractors") });
  assert.equal(contrCashPayload.mode, "Revenue");
  assert.equal(contrCashPayload.directCostsMode, "Contractors");

  const ptCashPayload = buildPortalCashPayloadFromSeries({ series: mkMockCashSeries("Revenue", "Pass-through") });
  assert.equal(ptCashPayload.mode, "Revenue");
  assert.equal(ptCashPayload.directCostsMode, "Pass-through");

  const incCashPayload = buildPortalCashPayloadFromSeries({ series: mkMockCashSeries("Income", "Contractors") });
  assert.equal(incCashPayload.mode, "Income");
  assert.equal(incCashPayload.directCostsMode, "Pass-through");

  // 2. formatAdjustmentLabel joins distinct [Note: ...] tags cleanly
  assert.equal(
    formatAdjustmentLabel("Manual adjustment", "[Note: Contractor accrual]\n[Note: Job DC timing]\n[Note: Contractor accrual]"),
    "Manual adjustment (Contractor accrual; Job DC timing)"
  );

  // 3. Build shared keyData with Outgoings contractor, Making up CoS, Confirmed job direct cost, and Pipeline job direct cost
  const buildCashKeyData = (dcMode, revMode = "Revenue") => ({
    currencySymbol: "£",
    thousandsSeparator: ",",
    vatRate: 0.2,
    outgoingsMeta: {
      mode: revMode,
      directCostsMode: dcMode,
      contractorSource: "Outgoings",
      makingUpCosTiming: "Curr",
      makingUpCosVat: "No",
      makingUpCosBase: [[200, ...Array(11).fill(0)]],
      makingUpCosBaseConf: [[200, ...Array(11).fill(0)]],
    },
    outgoings: {
      headers: { 1: HEADER_MONTHS_12 },
      contractors: [
        {
          name: "Freelance Dev",
          paymentTiming: "Curr",
          vat: "No",
          allocations: { 1: [500, ...Array(11).fill(0)] },
        },
      ],
      expenses: [],
    },
    jobs: {
      all: [
        {
          id: 101,
          jobUuid: "job-conf-1",
          client: "Acme Ltd",
          jobName: "Website Build",
          type: "confirmed",
          projectRetainer: "Project",
          startDate: "2025-04-01",
          endDate: "2025-04-30",
          revenue: 5000,
          directCosts: 300,
          directExpenses: [
            {
              amount: 300,
              vat: "No",
              sendDate: "2025-04-10",
              days: 0,
              vendor: "Studio Sub",
              desc: "Design sprint",
              status: "Received",
            },
          ],
        },
        {
          id: 102,
          jobUuid: "job-pipe-1",
          client: "Beta Co",
          jobName: "Pitch Campaign",
          type: "pipeline",
          likelihood: "50%",
          likelihoodNum: 0.5,
          projectRetainer: "Project",
          startDate: "2025-04-01",
          endDate: "2025-04-30",
          revenue: 4000,
          directCosts: 800,
          directExpenses: [
            {
              amount: 800,
              vat: "No",
              sendDate: "2025-04-12",
              days: 0,
              vendor: "Video Co",
              desc: "Shoot day",
            },
          ],
        },
      ],
    },
  });

  const contrKeyData = buildCashKeyData("Contractors");

  // 4. Deep-dive popover in Contractors mode: conCash_excl excludes pipeline; conCash_incl / cashContractors includes pipeline (no _incl false-positive)
  const ddExcl = buildDeepDiveData({
    ddType: "conCash_excl",
    periodLabel: "Apr 25",
    monthIndex: 0,
    cellValue: -1000,
    yearIndex: 1,
    targetDate: new Date(2025, 3, 1),
    keyData: contrKeyData,
  });
  assert.equal(ddExcl.title, "Contractors outgoing");
  assert.equal(ddExcl.sections, null);
  assert.deepEqual(
    ddExcl.items.map((i) => i.name),
    ["Freelance Dev", "Studio Sub", "Making up CoS amount"]
  );
  assert.equal(ddExcl.items[1].jobLabel, "Acme Ltd – Website Build");
  assert.equal(ddExcl.total, -1000);

  const ddIncl = buildDeepDiveData({
    ddType: "conCash_incl",
    periodLabel: "Apr 25",
    monthIndex: 0,
    cellValue: -1400,
    yearIndex: 1,
    targetDate: new Date(2025, 3, 1),
    keyData: contrKeyData,
  });
  assert.equal(ddIncl.title, "Contractors outgoing");
  assert.equal(ddIncl.sections, null);
  assert.deepEqual(
    ddIncl.items.map((i) => i.name),
    ["Freelance Dev", "Studio Sub", "Video Co", "Making up CoS amount"]
  );
  assert.equal(ddIncl.items[2].amount, -400);
  assert.equal(ddIncl.total, -1400);

  // extractEntitiesFromDeepDive extracts both Outgoings contractors and job-linked contractor entities
  const ents = extractEntitiesFromDeepDive(ddIncl, "Contractors");
  assert.equal(ents.length, 4);
  assert.ok(ents.some((e) => e.name === "Freelance Dev" && e.staffKind === "contractor"));
  assert.ok(ents.some((e) => e.vendor === "Studio Sub" && e.isJobDirectCost && e.jobLabel === "Acme Ltd – Website Build"));
  assert.ok(ents.some((e) => e.vendor === "Video Co" && e.amount === -400));

  // 5. Inline row expansions in Contractors mode: single unified vendor + Vendor (Client – Job) list + Making up CoS amount
  const expContrExcl = buildCashflowExpansionNodes({
    ddType: "conCash_excl",
    rollingMonths: ["Apr 25", "May 25"],
    parentValues: [-1000, 0],
    keyData: contrKeyData,
  });
  assert.deepEqual(
    expContrExcl.map((n) => n.label),
    ["Freelance Dev", "Studio Sub (Acme Ltd – Website Build)", "Making up CoS amount"]
  );
  assert.equal(expContrExcl[0].monthlyValues[0], -500);
  assert.equal(expContrExcl[1].monthlyValues[0], -300);
  assert.equal(expContrExcl[2].monthlyValues[0], -200);

  const expContrIncl = buildCashflowExpansionNodes({
    ddType: "cashContractors",
    rollingMonths: ["Apr 25", "May 25"],
    parentValues: [-1400, 0],
    keyData: contrKeyData,
  });
  assert.deepEqual(
    expContrIncl.map((n) => n.label),
    [
      "Freelance Dev",
      "Studio Sub (Acme Ltd – Website Build)",
      "Video Co (Beta Co – Pitch Campaign)",
      "Making up CoS amount",
    ]
  );
  assert.equal(expContrIncl[2].subLabel, "Pipeline (50%)");
  assert.equal(expContrIncl[2].monthlyValues[0], -400);

  // 6. Pass-through mode keeps Contractors and Pass-through costs separate and labels Pass-through cost payments
  const ptKeyData = buildCashKeyData("Pass-through");
  const ddPtContr = buildDeepDiveData({
    ddType: "cashContractors",
    periodLabel: "Apr 25",
    monthIndex: 0,
    cellValue: -700,
    yearIndex: 1,
    targetDate: new Date(2025, 3, 1),
    keyData: ptKeyData,
  });
  assert.deepEqual(
    ddPtContr.items.map((i) => i.name),
    ["Freelance Dev", "Making up CoS amount"]
  );

  const ddPtDir = buildDeepDiveData({
    ddType: "cashDirCosts",
    periodLabel: "Apr 25",
    monthIndex: 0,
    cellValue: -700,
    yearIndex: 1,
    targetDate: new Date(2025, 3, 1),
    keyData: ptKeyData,
  });
  assert.equal(ddPtDir.title, "Pass-through cost payments");
  assert.equal(ddPtDir.items[0].isPassThrough, true);

  const expPtDir = buildCashflowExpansionNodes({
    ddType: "cashDirCosts",
    groupBy: "client",
    rollingMonths: ["Apr 25", "May 25"],
    parentValues: [-700, 0],
    keyData: ptKeyData,
  });
  assert.deepEqual(expPtDir.map((n) => n.label), ["Acme Ltd", "Beta Co"]);
});

test("cat63: Notes-mode Making up CoS adjusts confirmed-only conCash_excl and normalizes % labels", () => {
  assert.equal(normalizeMakingUpCosText("Making up CoS to 55.%"), "Making up CoS to 55%");
  assert.equal(
    normalizeMakingUpCosText("Placeholder Entry - Making up CoS to 55.00000000000001%"),
    "Placeholder Entry - Making up CoS to 55%"
  );
  assert.equal(normalizeMakingUpCosText("Making up CoS to 42.5%"), "Making up CoS to 42.5%");

  const notesCosKeyData = {
    mode: "Revenue",
    directCostsMode: "Contractors",
    vatRate: 0.2,
    jobs: [],
    outgoingsMeta: {
      contractorSource: "Notes metadata",
      makingUpCosTiming: "Next",
      makingUpCosVat: "Yes",
      makingUpCosBase: [
        new Array(12).fill(0),
        new Array(12).fill(0),
        [5637.81, 0, 0, 0, 0, 345.44, 0, 0, 0, 0, 0, 0],
      ],
      makingUpCosBaseConf: [
        new Array(12).fill(0),
        new Array(12).fill(0),
        [4221.56, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      ],
      contractorTransactions: [
        {
          appId: "PLACE-CON-1",
          vendor: "Making up CoS to 55.%",
          itemDesc: "Placeholder Entry",
          rawDesc: "Placeholder Entry - Making up CoS to 55.%",
          contractorName: "Making up CoS amount",
          netAmount: 5637.81,
          vatAmount: 1127.56,
          grossAmount: 6765.37,
          amount: -6765.37,
          vatSetting: "Yes",
          payDate: "28-Feb-27",
          rowNumber: 111,
        },
        {
          appId: "PLACE-CON-2",
          vendor: "Making up CoS to 55.00000000000001%",
          itemDesc: "Placeholder Entry",
          rawDesc: "Placeholder Entry - Making up CoS to 55.00000000000001%",
          contractorName: "Making up CoS amount",
          netAmount: 345.44,
          vatAmount: 69.09,
          grossAmount: 414.53,
          amount: -414.53,
          vatSetting: "Yes",
          payDate: "31-Jul-27",
          rowNumber: 111,
        },
      ],
    },
    outgoings: {
      contractorSource: "Notes metadata",
      currentYear: 2,
      headers: {
        1: ["Jan 25", "Feb 25", "Mar 25", "Apr 25", "May 25", "Jun 25", "Jul 25", "Aug 25", "Sep 25", "Oct 25", "Nov 25", "Dec 25"],
        2: ["Jan 26", "Feb 26", "Mar 26", "Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26", "Oct 26", "Nov 26", "Dec 26"],
        3: ["Jan 27", "Feb 27", "Mar 27", "Apr 27", "May 27", "Jun 27", "Jul 27", "Aug 27", "Sep 27", "Oct 27", "Nov 27", "Dec 27"],
      },
      contractors: [],
    },
  };

  // Excluding pipeline (Feb 27): Row 111 adjusts from -6765.37 to confirmed-only -5065.87, zero rounding adj
  const ddExclFeb = buildDeepDiveData({
    ddType: "conCash_excl",
    targetDate: new Date(2027, 1, 1),
    periodLabel: "Feb 27",
    cellValue: -5065.87,
    keyData: notesCosKeyData,
  });
  assert.equal(ddExclFeb.items.length, 1);
  assert.equal(ddExclFeb.items[0].name, "Making up CoS to 55%");
  assert.equal(ddExclFeb.items[0].amount, -5065.87);
  assert.ok(!ddExclFeb.items.some((i) => /adjustment/i.test(i.name)));

  // Including pipeline (Feb 27): keeps full -6765.37 and normalized label, zero rounding adj
  const ddInclFeb = buildDeepDiveData({
    ddType: "cashContractors",
    targetDate: new Date(2027, 1, 1),
    periodLabel: "Feb 27",
    cellValue: -6765.37,
    keyData: notesCosKeyData,
  });
  assert.equal(ddInclFeb.items.length, 1);
  assert.equal(ddInclFeb.items[0].name, "Making up CoS to 55%");
  assert.equal(ddInclFeb.items[0].amount, -6765.37);
  assert.ok(!ddInclFeb.items.some((i) => /adjustment/i.test(i.name)));

  // Excluding pipeline (Jul 27): confirmed CoS is 0, so Row 111 placeholder is omitted cleanly
  const ddExclJul = buildDeepDiveData({
    ddType: "conCash_excl",
    targetDate: new Date(2027, 6, 1),
    periodLabel: "Jul 27",
    cellValue: 0,
    keyData: notesCosKeyData,
  });
  assert.equal(ddExclJul.items.length, 0);

  // Expansion tree reflects confirmed-only value without adjustment nodes
  const expExcl = buildCashflowExpansionNodes({
    ddType: "conCash_excl",
    groupBy: "client",
    rollingMonths: ["Feb 27", "Jul 27"],
    parentValues: [-5065.87, 0],
    keyData: notesCosKeyData,
  });
  assert.equal(expExcl.length, 1);
  assert.equal(expExcl[0].label, "Making up CoS to 55%");
  assert.deepEqual(expExcl[0].monthlyValues, [-5065.87, 0]);
});

test("cat63: Option 2 canonical contractor grouping collapses Eleven-style duplicates and exposes 2-level transaction drill-down", () => {
  const phParenthetical = normalizeContractorCashTransaction({
    rowNumber: 23,
    contractorName: "J1 Technology Ltd - James Bradford",
    rawDesc: "Placeholder Entry - J1 Technology Ltd (James Bradford)",
    appId: "PLACE-EXP-Dec-26-J1Te-5351",
  });
  assert.equal(phParenthetical.vendor, "J1 Technology Ltd - James Bradford");
  assert.equal(phParenthetical.itemDesc, "Forecast");
  assert.equal(phParenthetical.isPlaceholder, true);
  assert.equal(phParenthetical.contractorKey, "con_23");

  const actualJ1 = normalizeContractorCashTransaction({
    rowNumber: 23,
    contractorName: "J1 Technology Ltd - James Bradford",
    rawDesc: "J1 Technology Ltd (November Dev Hours)",
    appId: "6099d237-209a-4446-a8e9-e8b85b46816a",
  });
  assert.equal(actualJ1.vendor, "J1 Technology Ltd - James Bradford");
  assert.equal(actualJ1.itemDesc, "November Dev Hours");

  const noDescJ1 = normalizeContractorCashTransaction({
    rowNumber: 23,
    contractorName: "J1 Technology Ltd - James Bradford",
    rawDesc: "No Desc (J1 Technology Ltd)",
    appId: "4361b4d7-b889-4504-8205-f8df3c265c05",
  });
  assert.equal(noDescJ1.vendor, "J1 Technology Ltd - James Bradford");
  assert.equal(noDescJ1.itemDesc, "");

  const jdmcInvoice = normalizeContractorCashTransaction({
    rowNumber: 37,
    contractorName: "JDMC - Alex Mcliver",
    rawDesc: "JDMC Consulting – Alexander McIver time, November 2026 (49.08 hrs at £40)",
    appId: "4cd2d96e-6d9b-4721-8e98-70c54ef945c8",
  });
  assert.equal(jdmcInvoice.vendor, "JDMC - Alex Mcliver");
  assert.equal(
    jdmcInvoice.itemDesc,
    "JDMC Consulting – Alexander McIver time, November 2026 (49.08 hrs at £40)"
  );

  const bobbyInvoice = normalizeContractorCashTransaction({
    rowNumber: 15,
    contractorName: "Bobby Ashman",
    rawDesc: "Robert Ashman (Project management)",
    appId: "ab625149-181f-4383-b847-a08476dd2301",
  });
  assert.equal(bobbyInvoice.vendor, "Bobby Ashman");
  assert.equal(bobbyInvoice.itemDesc, "Project management");

  const noughtsPlaceholder = normalizeContractorCashTransaction({
    rowNumber: 85,
    contractorName: "Noughts & Ones (Tom Locke consultancy)",
    rawDesc: "Placeholder Entry - Noughts & Ones (Tom Locke consultancy)",
    appId: "PLACE-EXP-Jan-27-Nough-7037",
  });
  assert.equal(noughtsPlaceholder.vendor, "Noughts & Ones (Tom Locke consultancy)");
  assert.equal(noughtsPlaceholder.itemDesc, "Forecast");

  const elevenLikeKeyData = {
    mode: "Revenue",
    directCostsMode: "Contractors",
    vatRate: 0.2,
    jobs: [],
    outgoingsMeta: {
      contractorSource: "Notes metadata",
      contractorTransactions: [
        {
          appId: "c17e4996-e85f-4483-bf62-c9b89e50a3e3",
          contractorName: "J1 Technology Ltd - James Bradford",
          vendor: "J1 Technology Ltd",
          rawDesc: "J1 Technology Ltd (Development hours, November 2026)",
          netAmount: 2370,
          vatAmount: 0,
          grossAmount: 2370,
          amount: -2370,
          vatSetting: "No",
          status: "Paid",
          payDate: "28-Jan-27",
          rowNumber: 23,
        },
        {
          appId: "PLACE-EXP-Dec-26-J1Te-5351",
          contractorName: "J1 Technology Ltd - James Bradford",
          vendor: "Placeholder Entry - J1 Technology Ltd",
          rawDesc: "Placeholder Entry - J1 Technology Ltd (James Bradford)",
          netAmount: 4032,
          vatAmount: 0,
          grossAmount: 4032,
          amount: -4032,
          vatSetting: "No",
          status: "",
          payDate: "28-Jan-27",
          rowNumber: 23,
        },
        {
          appId: "PLACE-EXP-Jan-27-J1Te-2035",
          contractorName: "J1 Technology Ltd - James Bradford",
          vendor: "Placeholder Entry - J1 Technology Ltd",
          rawDesc: "Placeholder Entry - J1 Technology Ltd (James Bradford)",
          netAmount: 4032,
          vatAmount: 0,
          grossAmount: 4032,
          amount: -4032,
          vatSetting: "No",
          status: "",
          payDate: "28-Feb-27",
          rowNumber: 23,
        },
        {
          appId: "4cd2d96e-6d9b-4721-8e98-70c54ef945c8",
          contractorName: "JDMC - Alex Mcliver",
          vendor: "JDMC Consulting – Alexander McIver time, November 2026",
          rawDesc: "JDMC Consulting – Alexander McIver time, November 2026 (49.08 hrs at £40)",
          netAmount: 2400,
          vatAmount: 0,
          grossAmount: 2400,
          amount: -2400,
          vatSetting: "No",
          status: "",
          payDate: "28-Jan-27",
          rowNumber: 37,
        },
      ],
    },
    outgoings: {
      contractorSource: "Notes metadata",
      currentYear: 2,
      headers: {
        3: ["Jan 27", "Feb 27", "Mar 27", "Apr 27", "May 27", "Jun 27", "Jul 27", "Aug 27", "Sep 27", "Oct 27", "Nov 27", "Dec 27"],
      },
      contractors: [],
    },
  };

  // Expansion tree collapses 3 J1 transactions into 1 canonical row with 3 depth-2 children
  const expNodes = buildCashflowExpansionNodes({
    ddType: "cashContractors",
    rollingMonths: ["Jan 27", "Feb 27"],
    parentValues: [-8802, -4032],
    keyData: elevenLikeKeyData,
  });
  assert.deepEqual(
    expNodes.map((n) => n.label),
    ["J1 Technology Ltd - James Bradford", "JDMC - Alex Mcliver"]
  );
  assert.deepEqual(expNodes[0].monthlyValues, [-6402, -4032]);
  assert.equal(expNodes[0].children.length, 3);
  assert.equal(expNodes[0].children[0].depth, 2);
  assert.equal(expNodes[0].children[0].isTransaction, true);
  assert.equal(expNodes[0].children[0].label, "28-Jan-27 · Development hours, November 2026");
  assert.equal(expNodes[0].children[1].label, "28-Jan-27 · Forecast");
  assert.equal(expNodes[0].children[2].label, "28-Feb-27 · Forecast");
  assert.equal(hasNodeCellPopoverBreakdown(expNodes[0], 0), true);
  assert.equal(hasNodeCellPopoverBreakdown(expNodes[0].children[0], 0), false);
  const nodePopover = buildNodeCellPopoverData({
    node: expNodes[0],
    mIdx: 0,
    periodLabel: "Jan 27",
    cellVal: -6402,
  });
  assert.equal(nodePopover.items.length, 2);
  assert.equal(nodePopover.items[0].amount, -2370);
  assert.equal(nodePopover.items[1].amount, -4032);

  // Cell popover groups 2 same-month payments for J1 into 1 accordion item, keeping 1-payment JDMC flat
  const ddJan = buildDeepDiveData({
    ddType: "cashContractors",
    targetDate: new Date(2027, 0, 1),
    periodLabel: "Jan 27",
    cellValue: -8802,
    keyData: elevenLikeKeyData,
  });
  assert.deepEqual(
    ddJan.items.map((i) => i.name),
    ["J1 Technology Ltd - James Bradford", "JDMC - Alex Mcliver"]
  );
  assert.equal(ddJan.items[0].amount, -6402);
  assert.equal(ddJan.items[0].isCash, true);
  assert.equal(ddJan.items[0].transactions.length, 2);
  assert.equal(ddJan.items[1].transactions, undefined);
});
