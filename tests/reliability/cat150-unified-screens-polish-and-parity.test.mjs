import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "..");
const readRel = (rel) => readModuleFamilySource(ROOT, rel);

const { computeNbToFindKpis } = require(path.join(ROOT, "utils/portalKeyDataKpis.js"));
const { assembleUnifiedPortalDirectCosts } = require(path.join(ROOT, "utils/portalDirectCostsHelpers.js"));

test("Cat150.1: Split retainer card aligns inputs and Confirmed Fixed Retainers allow editing invoicing frequency when uninvoiced", () => {
  const portalJobsSrc = (fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobsView.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/jobs/RetainerLifecycleSection.jsx"), "utf8"));
  assert.ok(
    portalJobsSrc.includes('gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "8px", alignItems: "end"'),
    "Split retainer inline card must align grid inputs on bottom edge"
  );
  assert.ok(portalJobsSrc.includes("originalInvoiceFrequency"), "handleOpenEditJob must capture originalInvoiceFrequency");
  assert.ok(portalJobsSrc.includes("hasRealInvForFreq"), "Invoicing frequency must lock when real invoices exist");
  assert.ok(portalJobsSrc.includes("Locked because real invoices have already been recorded"));

  const saveJobSrc = readRel("pages/api/portal/save-job.js");
  assert.ok(saveJobSrc.includes("didFixedRetainerCadenceChange"));
  assert.ok(saveJobSrc.includes("Cannot change invoicing frequency after real invoices have been recorded"));

  const relPortalSrc = readRel("services/relationalPortalJobsService.js");
  assert.ok(relPortalSrc.includes("didFixedRetainerCadenceChange"));

  const relRetSrc = readRel("services/relationalRetainersService.js");
  assert.ok(relRetSrc.includes("valuesGrid.length > 2 + plan.rowsToCreate"));
});

test("Cat150.2: PMA nav=jobs syncs type and mode params with canonical /pma prefix", () => {
  const jobsViewSrc = readRel("components/JobsView.jsx");
  assert.ok(jobsViewSrc.includes("initialType={initialType}"));
  assert.ok(jobsViewSrc.includes("initialMode={initialMode}"));

  const portalJobsSrc = (fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobsView.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));
  assert.ok(portalJobsSrc.includes('initialType = ""') && portalJobsSrc.includes('initialMode = ""'));
  assert.ok(portalJobsSrc.includes("type: jobTypeFilter"));

  const triageSrc = readRel("pages/triage.jsx");
  assert.ok(triageSrc.includes('params.set("type", jobsDeepLink.type)'));
  assert.ok(triageSrc.includes('params.set("mode", jobsDeepLink.mode)'));
  assert.ok(triageSrc.includes("initialType={jobsDeepLink.type}"));
  assert.ok(triageSrc.includes("initialMode={jobsDeepLink.mode}"));
});

test("Cat150.3: PMA shared Data screens avoid duplicate H1/H2 headings and duplicate Refresh buttons", () => {
  const outWrap = readRel("components/OutgoingsView.jsx");
  assert.ok(!outWrap.includes("handleRefreshAll"), "OutgoingsView must not render duplicate outer Refresh button");
  assert.ok(readRel("components/portal/PortalOutgoingsView.jsx").includes('surface === "pma" ? ('));
  assert.ok(readRel("components/portal/PortalSalariesView.jsx").includes('surface === "pma" ? ('));
  assert.ok(readRel("components/portal/PortalNBToFindView.jsx").includes('surface === "pma" ? ('));
  assert.ok(readRel("components/portal/PortalCommissionsView.jsx").includes('effectiveSurface !== "pma" ? ('));
  assert.ok(readRel("components/CommissionsView.jsx").includes("hideHeader={false}"));
});

test("Cat150.4: Invoices filter pills distinguish All unpaid vs All and style hidden Paid pill", () => {
  const invSrc = readRel("components/portal/PortalInvoicesView.jsx");
  assert.ok(invSrc.includes("All unpaid (${filterCounts.all})"));
  assert.ok(invSrc.includes("isHiddenPaidPill"));
  assert.ok(invSrc.includes("Paid invoices are hidden — click to show paid invoices"));
});

test("Cat150.5: NB to find avoids transient fy=FY1 sync and matches KPI card to exact FY total", () => {
  const nbSrc = readRel("components/portal/PortalNBToFindView.jsx");
  const nbHelpersSrc = readRel("components/nbtofind/nbToFindDualModeHelpers.js");
  assert.ok(nbSrc.includes("hasRealFyLabels"));
  assert.ok(nbSrc.includes("exactFyTotal") || nbHelpersSrc.includes("exactFyTotal"));
  assert.ok(nbSrc.includes("exactMonthAmounts") || nbHelpersSrc.includes("exactMonthAmounts"));

  const kpis = computeNbToFindKpis({
    nbData: {
      allocations: { 1: ["£10,000", "£12,282"] },
      directCosts: { 1: ["£0", "£0"] },
      headers: { 1: ["Apr 26", "May 26"] },
      monthYms: { 1: ["2026-04", "2026-05"] },
      isRevenueMode: true,
    },
    selectedYear: 1,
    fyLabel: "FY27",
    exactMonthAmounts: [10000.4, 12280.6],
    exactFyTotal: 22281,
    todayYmd: "2026-04-01",
  });
  assert.equal(kpis.totalToFind.amount, 22281);
});

test("Cat150.6: BudgetVarianceView renders subtle dash + tooltip for hidden sub-row variances", () => {
  const bvSrc = readRel("components/portal/BudgetVarianceView.jsx");
  assert.ok(bvSrc.includes("HIDDEN_VARIANCE_TOOLTIP"));
  assert.ok(bvSrc.includes("Variance is measured on the section total"));
  assert.ok(bvSrc.includes("!isMargin && !r.isRedacted && r.hideVariance"));
});

test("Cat150.7: portalDirectCostsHelpers cleans generic Placeholder Entry text and disambiguates multi-slot placeholders", () => {
  const out = assembleUnifiedPortalDirectCosts({
    confirmedJobs: [
      {
        id: "proj-1",
        jobUuid: "proj-1",
        type: "Confirmed",
        client: "Rudman Enterprises",
        jobName: "Project",
        projectRetainer: "Project",
        startDate: "2026-02-01",
        endDate: "2026-02-28",
        directCosts: "50",
        directExpenses: [
          { desc: "Placeholder Entry - Project Direct Cost", amount: "25", vat: "Yes", recDate: "2026-12-05", days: "30", status: "", appId: "PLACE-EXP-Oct-26-1111", isPlaceholder: true, rowOffset: 0 },
          { desc: "Placeholder Entry - Project Direct Cost", amount: "25", vat: "Yes", recDate: "2026-12-05", days: "30", status: "", appId: "PLACE-EXP-Oct-26-2222", isPlaceholder: true, rowOffset: 0 },
        ],
      },
      {
        id: "ret-1",
        jobUuid: "ret-1",
        type: "Confirmed",
        client: "Goelz Management",
        jobName: "Development retainer",
        projectRetainer: "Retainer",
        startDate: "2025-12-01",
        endDate: "2026-02-28",
        directCosts: "910",
        directExpenses: [
          { desc: "Placeholder Entry - Retainer Direct Cost", amount: "910", vat: "Yes", recDate: "2026-12-05", days: "30", status: "", appId: "PLACE-EXP-Nov-26-1", isPlaceholder: true, rowOffset: 1 },
          { desc: "Placeholder Entry - Retainer Direct Cost", amount: "910", vat: "Yes", recDate: "2026-12-05", days: "30", status: "", appId: "PLACE-EXP-Nov-26-2", isPlaceholder: true, rowOffset: 2 },
          { desc: "Placeholder Entry - Retainer Direct Cost", amount: "910", vat: "Yes", recDate: "2026-12-05", days: "30", status: "", appId: "PLACE-EXP-Nov-26-3", isPlaceholder: true, rowOffset: 3 },
        ],
      },
    ],
    pipelineJobs: [],
    accountingDirectCosts: [],
    directCostsMode: "Contractors",
    todayYmd: "2026-12-18",
  });
  const items = out.items || [];
  assert.equal(items.length, 5, "Must preserve all 5 placeholder rows without merging or dropping any");
  assert.ok(items.every((it) => !it.displayDescription.includes("Placeholder Entry")));
  const rudman = items.filter((it) => it.attachedJobs?.[0]?.client === "Rudman Enterprises").map((it) => it.displayDescription).sort();
  assert.deepEqual(rudman, ["Placeholder cost (tranche 1 of 2)", "Placeholder cost (tranche 2 of 2)"]);
  const goelz = items.filter((it) => it.attachedJobs?.[0]?.client === "Goelz Management").map((it) => it.displayDescription).sort();
  assert.deepEqual(goelz, ["Placeholder cost (Dec 2025)", "Placeholder cost (Feb 2026)", "Placeholder cost (Jan 2026)"]);
});

test("Cat150.8: v2.912 fixes NB to find Year 3 AX column slice, Remaining £1 parity, nav=contractors alias, and BudgetVarianceView duplicate h2", () => {
  const nbSvcSrc = readRel("services/nbToFindService.js");
  assert.ok(nbSvcSrc.includes("endCol0: 49"), "nbToFindService must slice through col 49 (AX) for Year 3 total");
  assert.ok(nbSvcSrc.includes("NBtoFind!A1:AX25"), "nbToFindService Sheets fallback must include AX column");

  const kdSrc = readRel("pages/api/portal/key-data.js");
  assert.ok(kdSrc.includes("endCol0: 49"), "key-data must slice NBtoFind through col 49 (AX)");
  assert.ok(kdSrc.includes("NBtoFind!A1:AX50"), "key-data Sheets fallback must include AX column");
  assert.ok(kdSrc.includes("fyLabels: {"), "key-data nbtofind payload must expose fyLabels");

  const kpis = computeNbToFindKpis({
    nbData: {
      allocations: { 1: ["£0", "£0", "£0", "£10,000", "£12,282"] },
      directCosts: { 1: ["£0", "£0", "£0", "£0", "£0"] },
      headers: { 1: ["Apr 26", "May 26", "Jun 26", "Dec 26", "Jan 27"] },
      monthYms: { 1: ["2026-04", "2026-05", "2026-06", "2026-12", "2027-01"] },
      isRevenueMode: true,
    },
    selectedYear: 1,
    fyLabel: "FY27",
    exactMonthAmounts: [0, 0, 0, 10000.4, 12281.4],
    exactFyTotal: 22281,
    todayYmd: "2026-12-18",
  });
  assert.equal(kpis.totalToFind.amount, 22281);
  assert.equal(kpis.remaining.amount, 22281, "Remaining must match exact FY total when prior months are 0");

  const triageSrc = readRel("pages/triage.jsx");
  assert.ok(triageSrc.includes('n === "contractors" ? "outgoings"'));
  assert.ok(triageSrc.includes('activeNav === "contractors" ? "outgoings"'));

  const bvSrc = readRel("components/portal/BudgetVarianceView.jsx");
  assert.ok(bvSrc.includes('surface = "portal"') && bvSrc.includes('surface === "pma" ? ('));
  const viewsSrc = readRel("components/ViewsScreen.jsx");
  assert.ok(/<BudgetVarianceView[\s\S]*?surface="pma"/.test(viewsSrc));
});
