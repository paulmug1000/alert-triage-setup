import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

resetOfflineHarness();

const ROOT = process.cwd();
const readRel = (rel) => readModuleFamilySource(ROOT, rel);

const {
  buildJobLinkTarget,
  buildDeepDiveData,
} = await import("../../services/deepDiveHelper.js");

const {
  buildPerformanceExpansionNodes,
  buildCashflowExpansionNodes,
  buildBudgetVarianceExpansionNodes,
  buildNodeCellPopoverData,
} = await import("../../services/performanceExpansionHelper.js");

function makeSampleKeyData() {
  return {
    currencySymbol: "£",
    thousandsSeparator: ",",
    vatRate: 0.2,
    outgoingsMeta: {
      mode: "Revenue",
      directCostsMode: "Contractors",
      contractorSource: "Notes",
      salariesDel: [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
      salariesNonDel: [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
      makingUpCosBase: [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
      profitShareBaseDel: [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
      profitShareBaseNonDel: [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
      profitShareReleaseDel: [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
      profitShareReleaseNonDel: [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
    },
    nbtofind: {
      headers: { 1: ["Apr-26", "May-26", "Jun-26", "Jul-26", "Aug-26", "Sep-26", "Oct-26", "Nov-26", "Dec-26", "Jan-27", "Feb-27", "Mar-27"] },
      directCosts: { 1: [500, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    },
    salaries: { staff: [], deepDive: [], monthHeaders: [] },
    outgoings: {
      headers: { 1: ["Apr-26", "May-26", "Jun-26", "Jul-26", "Aug-26", "Sep-26", "Oct-26", "Nov-26", "Dec-26", "Jan-27", "Feb-27", "Mar-27"] },
      contractors: [
        {
          name: "General Freelancer",
          deliveryPct: "100%",
          allocations: { 1: [800, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
        },
      ],
      contractorNotesTransactions: [
        {
          rowNumber: 13,
          contractorName: "General Freelancer",
          vendor: "General Freelancer",
          rawDesc: "Monthly support",
          payDate: "15-Apr-26",
          amount: -800,
          amountNet: -800,
          vatAmount: 0,
          status: "Forecast",
        },
      ],
      dividends: [],
      expenses: [],
      transactionsByMonth: {},
    },
    jobs: {
      all: [
        {
          id: 1,
          jobUuid: "11111111-1111-4111-8111-111111111111",
          type: "Confirmed",
          client: "Acme Ltd",
          jobName: "Brand Refresh",
          projectCode: "ACME-01",
          projectRetainer: "Project",
          revenue: "£10,000",
          revNum: 10000,
          directCosts: "£2,000",
          dcNum: 2000,
          startDate: "2026-04-01",
          endDate: "2026-04-30",
          vat: "Yes",
          invoices: [
            { amount: 10000, sendDate: "2026-04-05", days: 10, ref: "INV-1001", status: "Sent" },
          ],
          directExpenses: [
            { vendor: "Studio Partner", desc: "Design sprint", amount: 2000, recDate: "2026-04-02", days: 10, vat: "Yes" },
          ],
        },
        {
          id: 2,
          jobUuid: "22222222-2222-4222-8222-222222222222",
          type: "Pipeline",
          client: "Beta Corp",
          jobName: "Website Build",
          projectCode: "BETA-02",
          projectRetainer: "Project",
          likelihood: "50%",
          likelihoodNum: 0.5,
          revenue: "£6,000",
          revNum: 6000,
          directCosts: "£1,000",
          dcNum: 1000,
          startDate: "2026-04-01",
          endDate: "2026-04-30",
          vat: "Yes",
          invoices: [
            { amount: 6000, sendDate: "2026-04-10", days: 5, ref: "PLACE-INV-1", status: "" },
          ],
          directExpenses: [
            { vendor: "Dev Co", desc: "Frontend", amount: 1000, recDate: "2026-04-05", days: 5, vat: "Yes" },
          ],
        },
        {
          id: 3,
          jobUuid: "33333333-3333-4333-8333-333333333333",
          retainerSeriesId: "44444444-4444-4444-8444-444444444444",
          type: "Confirmed",
          client: "Gamma PLC",
          jobName: "SEO Retainer - Apr 2026",
          seriesName: "SEO Retainer",
          isVariableRetainer: true,
          projectCode: "GAMMA-RET",
          projectRetainer: "Retainer",
          revenue: "£3,000",
          revNum: 3000,
          directCosts: "£0",
          dcNum: 0,
          startDate: "2026-04-01",
          endDate: "2026-04-30",
          vat: "Yes",
          invoices: [
            { amount: 3000, sendDate: "2026-04-01", days: 14, ref: "INV-2001", status: "Paid" },
          ],
          directExpenses: [],
        },
      ],
    },
  };
}

test("Cat123.1: buildJobLinkTarget normalizes confirmed, pipeline, zero-percent, and variable retainer jobs", () => {
  const varTarget = buildJobLinkTarget({
    jobUuid: "33333333-3333-4333-8333-333333333333",
    retainerSeriesId: "44444444-4444-4444-8444-444444444444",
    type: "Confirmed",
    client: "Gamma PLC",
    jobName: "SEO Retainer - Apr 2026",
    isVariableRetainer: true,
    projectCode: "GAMMA-RET",
  });
  assert.deepEqual(varTarget, {
    jobId: "33333333-3333-4333-8333-333333333333",
    retainerSeriesId: "44444444-4444-4444-8444-444444444444",
    projectCode: "GAMMA-RET",
    customerName: "Gamma PLC",
    jobName: "SEO Retainer",
    rawJobName: "SEO Retainer - Apr 2026",
    stage: "confirmed",
    isVariableRetainer: true,
    isZeroPercent: false,
  });

  const zeroPipeTarget = buildJobLinkTarget({
    jobUuid: "55555555-5555-4555-8555-555555555555",
    type: "Pipeline",
    client: "Zero Co",
    jobName: "Paused Pitch",
    likelihood: "0%",
  });
  assert.equal(zeroPipeTarget?.stage, "pipeline");
  assert.equal(zeroPipeTarget?.isZeroPercent, true);

  assert.equal(buildJobLinkTarget(null), null);
  assert.equal(buildJobLinkTarget({ client: "Only Client" }), null);
});

test("Cat123.2: buildDeepDiveData emits jobTarget on job-backed performance & cashflow items and omits on synthetic rows", () => {
  const keyData = makeSampleKeyData();
  const aprDate = new Date(2026, 3, 1);

  const confSingle = buildDeepDiveData({
    ddType: "confRev",
    periodLabel: "Apr-26",
    monthIndex: 0,
    cellValue: "£13,500",
    yearIndex: 1,
    targetDate: aprDate,
    aggregateCount: 1,
    keyData,
  });
  const acmeItem = confSingle.items.find((i) => i.client === "Acme Ltd");
  const gammaItem = confSingle.items.find((i) => i.client === "Gamma PLC");
  const adjItem = confSingle.items.find((i) => i.name === "Rounding adjustment");
  assert.equal(acmeItem?.jobTarget?.jobId, "11111111-1111-4111-8111-111111111111");
  assert.equal(gammaItem?.jobTarget?.retainerSeriesId, "44444444-4444-4444-8444-444444444444");
  assert.equal(gammaItem?.jobTarget?.jobName, "SEO Retainer");
  assert.equal(adjItem?.jobTarget, undefined);

  const confFy = buildDeepDiveData({
    ddType: "confRev",
    periodLabel: "FY26/27 total",
    monthIndex: -1,
    cellValue: "£13,000",
    yearIndex: 1,
    targetDate: aprDate,
    aggregateCount: 12,
    keyData,
  });
  assert.equal(
    confFy.items.find((i) => i.client === "Acme Ltd")?.jobTarget?.jobId,
    "11111111-1111-4111-8111-111111111111"
  );

  // Scenario-confirmed pipeline job keeps live stage: "pipeline"
  const scenarioConf = buildDeepDiveData({
    ddType: "confRev",
    periodLabel: "Apr-26",
    monthIndex: 0,
    cellValue: "£19,000",
    yearIndex: 1,
    targetDate: aprDate,
    aggregateCount: 1,
    keyData,
    isScenarioView: true,
    scenariosConfig: {
      confirmedJobs: new Set(["22222222-2222-4222-8222-222222222222"]),
      disabledJobs: new Set(),
    },
  });
  const betaInScenario = scenarioConf.items.find((i) => i.client === "Beta Corp");
  assert.equal(betaInScenario?.jobTarget?.stage, "pipeline");

  // Pass-through / direct costs
  const passThroughKeyData = structuredClone(keyData);
  passThroughKeyData.outgoingsMeta.directCostsMode = "Pass-through";
  const dirCostsDd = buildDeepDiveData({
    ddType: "dirCosts",
    periodLabel: "Apr-26",
    monthIndex: 0,
    cellValue: "£3,000",
    yearIndex: 1,
    targetDate: aprDate,
    aggregateCount: 1,
    keyData: passThroughKeyData,
  });
  const partnerRow = dirCostsDd.items.find((i) => i.vendor === "Studio Partner");
  const nbRow = dirCostsDd.items.find((i) => i.name === "New business to find");
  assert.equal(partnerRow?.jobTarget?.jobId, "11111111-1111-4111-8111-111111111111");
  assert.equal(nbRow?.jobTarget, undefined);

  // Delivery staff costs -> Contractors accordion: job-based contractors have jobTarget, general & NB do not
  const staffDelDd = buildDeepDiveData({
    ddType: "staffDel",
    periodLabel: "Apr-26",
    monthIndex: 0,
    cellValue: "£3,800",
    yearIndex: 1,
    targetDate: aprDate,
    aggregateCount: 1,
    keyData,
  });
  const conSec = staffDelDd.sections.find((s) => s.key === "contractors");
  assert.ok(conSec, "Expected contractors section");
  const jobCon = conSec.items.find((i) => i.vendor === "Studio Partner");
  const genCon = conSec.items.find((i) => i.name === "General Freelancer");
  const nbCon = conSec.items.find((i) => i.name === "New business to find");
  assert.equal(jobCon?.jobTarget?.jobId, "11111111-1111-4111-8111-111111111111");
  assert.equal(genCon?.jobTarget, undefined);
  assert.equal(nbCon?.jobTarget, undefined);

  // Cashflow popovers
  const cashConfDd = buildDeepDiveData({
    ddType: "cashConfInflow",
    periodLabel: "Apr-26",
    monthIndex: 0,
    cellValue: "£15,600",
    yearIndex: 1,
    targetDate: aprDate,
    aggregateCount: 1,
    keyData,
  });
  assert.equal(
    cashConfDd.items.find((i) => i.client === "Acme Ltd")?.jobTarget?.jobId,
    "11111111-1111-4111-8111-111111111111"
  );

  const cashPipeDd = buildDeepDiveData({
    ddType: "cashPipeInflow",
    periodLabel: "Apr-26",
    monthIndex: 0,
    cellValue: "£3,600",
    yearIndex: 1,
    targetDate: aprDate,
    aggregateCount: 1,
    keyData,
  });
  assert.equal(
    cashPipeDd.items.find((i) => i.client === "Beta Corp")?.jobTarget?.jobId,
    "22222222-2222-4222-8222-222222222222"
  );

  const cashDirDd = buildDeepDiveData({
    ddType: "cashDirCosts",
    periodLabel: "Apr-26",
    monthIndex: 0,
    cellValue: "-£2,400",
    yearIndex: 1,
    targetDate: aprDate,
    aggregateCount: 1,
    keyData: passThroughKeyData,
  });
  assert.equal(
    cashDirDd.items.find((i) => i.vendor === "Studio Partner")?.jobTarget?.jobId,
    "11111111-1111-4111-8111-111111111111"
  );

  const cashConDd = buildDeepDiveData({
    ddType: "cashContractors",
    periodLabel: "Apr-26",
    monthIndex: 0,
    cellValue: "-£3,800",
    yearIndex: 1,
    targetDate: aprDate,
    aggregateCount: 1,
    keyData,
  });
  assert.equal(
    cashConDd.items.find((i) => i.vendor === "Studio Partner")?.jobTarget?.jobId,
    "11111111-1111-4111-8111-111111111111"
  );
  assert.equal(
    cashConDd.items.find((i) => i.name === "General Freelancer")?.jobTarget,
    undefined
  );
});

test("Cat123.3: Expansion trees and node cell popovers preserve jobTarget on leaf job rows only", () => {
  const keyData = makeSampleKeyData();
  const headers = ["Apr-26", "May-26"];

  const clientGrouped = buildPerformanceExpansionNodes({
    expType: "confRev",
    groupBy: "client",
    headerMonths: headers,
    parentMonthlyValues: [13000, 0],
    parentTotalValue: 13000,
    yearIdx: 1,
    keyData,
  });
  const acmeGroup = clientGrouped.find((n) => n.label === "Acme Ltd");
  assert.equal(acmeGroup?.jobTarget, undefined);
  assert.equal(acmeGroup?.children?.[0]?.jobTarget?.jobId, "11111111-1111-4111-8111-111111111111");

  const cellPopover = buildNodeCellPopoverData({
    node: acmeGroup,
    mIdx: 0,
    periodLabel: "Apr-26",
    cellVal: 10000,
  });
  assert.equal(cellPopover?.items?.[0]?.jobTarget?.jobId, "11111111-1111-4111-8111-111111111111");

  const staffNodes = buildPerformanceExpansionNodes({
    expType: "staffDel",
    headerMonths: headers,
    parentMonthlyValues: [3800, 0],
    parentTotalValue: 3800,
    yearIdx: 1,
    keyData,
  });
  const conFolder = staffNodes.find((n) => n.label === "Contractors");
  const dcLeaf = conFolder?.children?.find((c) => c.label.includes("Studio Partner"));
  const genLeaf = conFolder?.children?.find((c) => c.label === "General Freelancer");
  const nbLeaf = conFolder?.children?.find((c) => c.label === "New business to find");
  assert.equal(dcLeaf?.jobTarget?.jobId, "11111111-1111-4111-8111-111111111111");
  assert.equal(genLeaf?.jobTarget, undefined);
  assert.equal(nbLeaf?.jobTarget, undefined);

  const cfNodes = buildCashflowExpansionNodes({
    ddType: "cashContractors",
    rollingMonths: headers,
    parentValues: [-3800, 0],
    keyData,
  });
  const cfJobCon = cfNodes.find((n) => n.label.includes("Studio Partner"));
  const cfGenCon = cfNodes.find((n) => n.label === "General Freelancer");
  assert.equal(cfJobCon?.jobTarget?.jobId, "11111111-1111-4111-8111-111111111111");
  assert.equal(cfGenCon?.jobTarget, undefined);

  const varNodes = buildBudgetVarianceExpansionNodes({
    metricKey: "conf",
    groupBy: "job",
    viewMode: "ytd",
    limit: 2,
    selectedYearIdx: 0,
    headerMonths: headers,
    actParentMonthly: [13000, 0],
    budParentMonthly: [13000, 0],
    keyData,
  });
  const varAcme = varNodes.find((n) => n.label.includes("Brand Refresh"));
  assert.equal(varAcme?.jobTarget?.jobId, "11111111-1111-4111-8111-111111111111");
});

test("Cat123.4: Portal modal host wiring, Scenarios/Budget opt-out, View in jobs link, and UI hygiene", () => {
  const portalIdx = readRel("pages/portal/index.jsx");
  const portalJobs = (fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobsView.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  const scenariosSrc = readRel("components/portal/ScenariosView.jsx");
  const budgetSrc = readRel("components/portal/BudgetView.jsx") + "\n" + readRel("components/BudgetView.jsx");
  const popoverSrc = readRel("components/portal/DeepDivePopover.jsx");
  const perfBdSrc = readRel("components/portal/PerformanceBreakdownView.jsx");
  const cfBdSrc = readRel("components/portal/CashflowBreakdownView.jsx");
  const expRowsSrc = readRel("components/portal/PerformanceExpandedRows.jsx");

  assert.ok(portalIdx.includes("PortalJobModalProvider"), "pages/portal/index.jsx must mount PortalJobModalProvider");
  assert.ok(portalIdx.includes("onViewInJobs={navigateToJobsScreen}"), "PortalJobsView modal host must wire onViewInJobs");
  assert.ok(portalIdx.includes("getViewInJobsHref={buildViewInJobsHref}"), "PortalJobsView modal host must wire getViewInJobsHref");
  assert.equal(
    (portalIdx.match(/modalOnly=\{true\}/g) || []).length,
    1,
    "pages/portal/index.jsx must render a single portal-wide modalOnly PortalJobsModalHost"
  );
  assert.ok(
    portalIdx.includes("const PortalJobsModalHost = dynamic") &&
      portalIdx.includes("<PortalJobsModalHost"),
    "pages/portal/index.jsx must use PortalJobsModalHost (loading: () => null) for modalOnly"
  );
  assert.match(
    portalJobs,
    /if\s*\(\s*editingJob\s*\)\s*\{\s*externalModalWasOpenedRef\.current\s*=\s*true;/,
    "PortalJobsView must only mark externalModalWasOpenedRef after editingJob commits"
  );
  assert.equal(
    (portalJobs.match(/externalModalWasOpenedRef\.current\s*=\s*true/g) || []).length,
    1,
    "PortalJobsView must not set externalModalWasOpenedRef.current = true synchronously before editingJob commits"
  );

  // Scenarios & Budget overview opt-out on both popovers and expanded rows
  assert.equal(
    (scenariosSrc.match(/disableJobLinks=\{true\}/g) || []).length,
    2,
    "ScenariosView must pass disableJobLinks={true} to both DeepDivePopover and PerformanceExpandedRows"
  );
  assert.ok(
    (budgetSrc.match(/disableJobLinks=\{true\}/g) || []).length >= 2,
    "BudgetView must pass disableJobLinks={true} to both DeepDivePopover and PerformanceExpandedRows"
  );

  // View in jobs header link & emoji-free check
  assert.ok(portalJobs.includes("View in jobs →"), "PortalJobsView must render 'View in jobs →' header link");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(portalJobs), "PortalJobsView must not contain decorative emojis");

  // Rule 13: zero spreadsheet jargon in non-comment UI code/copy across new & modified portal job-link files
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const SPREADSHEET_JARGON_RE = /\b(spreadsheet|workbook|keyinfo|importrange|google sheets)\b/i;
  for (const [label, src] of [
    ["PortalJobModalContext.jsx", readRel("contexts/PortalJobModalContext.jsx")],
    ["DeepDivePopover.jsx", popoverSrc],
    ["PerformanceBreakdownView.jsx", perfBdSrc],
    ["CashflowBreakdownView.jsx", cfBdSrc],
    ["PerformanceExpandedRows.jsx", expRowsSrc],
  ]) {
    assert.equal(SPREADSHEET_JARGON_RE.test(stripComments(src)), false, `${label} must not contain spreadsheet jargon`);
  }
});
