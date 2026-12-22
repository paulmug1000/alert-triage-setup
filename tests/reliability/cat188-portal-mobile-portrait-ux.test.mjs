import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { SYSTEM_VERSION } from "../../config/version.js";
import {
  findAutoScrollMonthIndex,
  formatConciseMobileFinLabel,
} from "../../hooks/useMobilePortrait.js";

const appRoot = fs.existsSync(path.join(process.cwd(), "components"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");
const readRel = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");

test("Cat188.1: SYSTEM_VERSION bumped to >= 3.056", () => {
  assert.match(SYSTEM_VERSION, /^\d+\.\d{3}$/);
  assert.ok(
    Number.parseFloat(SYSTEM_VERSION) >= 3.056,
    `Expected SYSTEM_VERSION >= 3.056, got ${SYSTEM_VERSION}`
  );
});

test("Cat188.2: useMobilePortrait helpers compute auto-scroll month index and concise labels", () => {
  const now = new Date();
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const curLabel = `${months[now.getMonth()]} ${String(now.getFullYear()).slice(-2)}`;
  const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevLabel = `${months[prevDate.getMonth()]} ${String(prevDate.getFullYear()).slice(-2)}`;
  const twoBackDate = new Date(now.getFullYear(), now.getMonth() - 2, 1);
  const twoBackLabel = `${months[twoBackDate.getMonth()]} ${String(twoBackDate.getFullYear()).slice(-2)}`;
  const nextDate = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const nextLabel = `${months[nextDate.getMonth()]} ${String(nextDate.getFullYear()).slice(-2)}`;

  assert.equal(findAutoScrollMonthIndex([twoBackLabel, prevLabel, curLabel, nextLabel]), 1);
  assert.equal(findAutoScrollMonthIndex([curLabel, nextLabel]), 0);
  assert.equal(
    findAutoScrollMonthIndex(
      ["M1", "M2", "M3", "M4"],
      ["Actual", "Actual", "Forecast", "Forecast"]
    ),
    1
  );
  assert.equal(findAutoScrollMonthIndex([]), 0);

  assert.equal(formatConciseMobileFinLabel("Staff costs - delivery"), "Delivery staff");
  assert.equal(formatConciseMobileFinLabel("Other expenses – delivery"), "Delivery expenses");
  assert.equal(formatConciseMobileFinLabel("Staff costs - non-delivery"), "Non-delivery staff");
  assert.equal(formatConciseMobileFinLabel("Other expenses - non-delivery"), "Non-delivery expenses");
  assert.equal(formatConciseMobileFinLabel("Overheads as % of revenue"), "Overheads % of rev");
  assert.equal(formatConciseMobileFinLabel("Gross profit margin %"), "Gross margin %");
  assert.equal(formatConciseMobileFinLabel("Operating profit"), "Operating profit");
});

test("Cat188.3: Salaries fixes 3-line Show former employees checkbox and adds mobile drawers & matrix polish", () => {
  const salSrc = readRel("components/portal/PortalSalariesView.jsx");
  assert.ok(
    salSrc.includes('.portal-salaries-toolbar :global(input:not([type="checkbox"]))'),
    "PortalSalariesView must exclude checkboxes from width: 100% mobile rule"
  );
  assert.ok(
    !salSrc.includes(".portal-salaries-toolbar :global(input) {"),
    "PortalSalariesView must not retain bare :global(input) mobile width rule"
  );
  assert.ok(
    salSrc.includes('className="portal-salaries-desktop-filter portal-salaries-former-label"') &&
      salSrc.includes('whiteSpace: "nowrap"'),
    "Show former employees pill must keep whiteSpace: nowrap"
  );
  assert.ok(
    salSrc.includes('title="Filter employees"') && salSrc.includes('title="Manage payroll"'),
    "PortalSalariesView must render Filter employees and Manage payroll mobile drawers"
  );

  const matSrc = readRel("components/salaries/SalariesMonthlyMatrix.jsx");
  assert.ok(
    matSrc.includes("findAutoScrollMonthIndex") &&
      matSrc.includes("salaries-empty-row-note") &&
      matSrc.includes("hideMobileManageActions"),
    "SalariesMonthlyMatrix must auto-scroll, hide empty row notes on mobile, and hide inline manage actions on mobile"
  );
});

test("Cat188.4: Performance & Cash breakdown pages convert wide transaction tables into 100%-width mobile lists", () => {
  const perfBd = readRel("components/portal/PerformanceBreakdownView.jsx");
  assert.ok(
    perfBd.includes("perf-bd-desktop-txn-table") && perfBd.includes("breakdown-mobile-txn-list"),
    "PerformanceBreakdownView must swap desktop txn table for mobile stacked list"
  );

  const cashBd = readRel("components/portal/CashflowBreakdownView.jsx");
  assert.equal(
    (cashBd.match(/className="cash-bd-mobile-list"/g) || []).length,
    4,
    "CashflowBreakdownView must provide .cash-bd-mobile-list for all 4 wide table layouts (invoices sent, notes contractors, job cash table, outgoings txns)"
  );
  assert.ok(
    cashBd.includes("grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr);"),
    "CashflowBreakdownView mobile controls must sit on one compact grid row"
  );
});

test("Cat188.5: BudgetVarianceView adds mobile summary-only layout and all other Portal screens wire mobile improvements", () => {
  const bv = readRel("components/portal/BudgetVarianceView.jsx");
  assert.ok(
    bv.includes("isSummaryOnlyLayout") &&
      bv.includes("Show monthly breakdown") &&
      bv.includes("Hide monthly breakdown"),
    "BudgetVarianceView must default to 100%-width summary columns on mobile with monthly breakdown toggle"
  );

  const jobs = readRel("components/portal/PortalJobsView.jsx");
  assert.ok(
    jobs.includes('title="Filters & sort"') && jobs.includes("portal-jobs-mobile-bar-btns"),
    "PortalJobsView must wire mobile Filters & sort drawer"
  );

  const cf = readRel("components/portal/CashflowView.jsx");
  assert.ok(
    cf.includes('title="Forecast view options"') &&
      cf.includes('title="Manage cashflow"') &&
      cf.includes("white-space: normal !important;"),
    "CashflowView must wire mobile Options/Manage drawers and wrap sticky row labels"
  );

  const comm = readRel("components/portal/PortalCommissionsView.jsx");
  assert.ok(
    comm.includes("comm-section-switcher") &&
      comm.includes("comm-label-mobile") &&
      comm.includes("openMobileMenuAgrId"),
    "PortalCommissionsView must provide 1-line mobile tabs and card overflow menu"
  );

  const vat = readRel("components/VATView.jsx");
  assert.ok(
    vat.includes("taxes-regime-subtitle-mobile") &&
      vat.includes("taxes-vat-scroll") &&
      vat.includes("findAutoScrollMonthIndex"),
    "VATView must provide quiet mobile regime subtitle and active-quarter auto-scroll"
  );

  const scenPanels = readRel("components/portal/ScenariosHorizonPanels.jsx");
  const scenView = readRel("components/portal/ScenariosView.jsx");
  assert.ok(
    scenPanels.includes("scen-btn-mobile") && scenView.includes("formatConciseMobileFinLabel"),
    "Scenarios must use compact mobile buttons and concise non-truncating labels"
  );

  const ls = readRel("components/portal/LeadSourceAnalysisView.jsx");
  assert.ok(
    ls.includes("ls-ctrl-left-group") &&
      ls.includes("ls-mobile-ranked-sources") &&
      ls.includes("fitMobilePortrait") &&
      ls.includes("effectiveChartView"),
    "LeadSourceAnalysisView must wire 2-row CSS-ordered controls, full-width 12-bar mobile chart, and ranked top-5 sources"
  );
});

test("Cat188.6: All new and modified mobile portrait files contain zero decorative emojis and obey Rule 13", () => {
  const files = [
    "hooks/useMobilePortrait.js",
    "components/portal/PortalMobileDrawer.jsx",
    "components/portal/PortalSalariesView.jsx",
    "components/salaries/SalariesMonthlyMatrix.jsx",
    "components/portal/PerformanceBreakdownView.jsx",
    "components/portal/CashflowBreakdownView.jsx",
    "components/portal/BudgetVarianceView.jsx",
    "components/portal/PortalJobsView.jsx",
    "components/portal/CashflowView.jsx",
    "components/portal/PortalCommissionsView.jsx",
    "components/VATView.jsx",
    "components/portal/ScenariosHorizonPanels.jsx",
    "components/portal/ScenariosView.jsx",
    "components/portal/LeadSourceAnalysisView.jsx",
  ];
  const emojiRe = /[\u{1F300}-\u{1FAFF}]/u;
  for (const rel of files) {
    const src = readRel(rel);
    assert.equal(emojiRe.test(src), false, `${rel} must not contain decorative emojis`);
  }

  // Strictly check new mobile primitives for zero spreadsheet jargon
  const drawerSrc = readRel("components/portal/PortalMobileDrawer.jsx");
  assert.equal(
    /\b(spreadsheet|google sheet|sheet|tab|cell|workbook|importrange)\b/i.test(drawerSrc),
    false,
    "PortalMobileDrawer.jsx must contain zero Rule 13 spreadsheet terms"
  );
});

test("Cat188.7: Wave 2 mobile portrait optimisations across Invoices, Contractors, Expenses, Taxes, Scenarios, and FY/YTD Performance", () => {
  // Extended concise labels
  assert.equal(formatConciseMobileFinLabel("Corporation tax (modelled)"), "Corp tax (modelled)");
  assert.equal(formatConciseMobileFinLabel("Corporation tax (actual)"), "Corp tax (actual)");
  assert.equal(formatConciseMobileFinLabel("Addl. non-delivery staff costs"), "Addl. non-del. staff");
  assert.equal(formatConciseMobileFinLabel("Dividends as salary (non-deductible)"), "Dividends as salary");

  // Invoices
  const invSrc = readRel("components/portal/PortalInvoicesView.jsx");
  assert.ok(
    invSrc.includes("is-portal-invoices") &&
      invSrc.includes("PortalMobileDrawer") &&
      invSrc.includes('title="Filters & sort"') &&
      invSrc.includes("PortalHeaderMobileOverflow") &&
      invSrc.includes('id="portal-invoices-mobile-sort"'),
    "PortalInvoicesView must wire mobile Filters & sort drawer, header overflow, and preserve #portal-invoices-mobile-sort"
  );

  // Direct costs (job-based contractors & pass-through)
  const dcSrc = readRel("components/portal/PortalDirectCostsView.jsx");
  assert.ok(
    dcSrc.includes("is-portal-dc") &&
      dcSrc.includes("PortalMobileDrawer") &&
      dcSrc.includes('title="Filters & sort"') &&
      dcSrc.includes("PortalHeaderMobileOverflow"),
    "PortalDirectCostsView must wire mobile Filters & sort drawer and header overflow"
  );

  // Outgoings (monthly contractors & expenses)
  const outSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.ok(
    outSrc.includes("is-portal-outgoings") &&
      outSrc.includes('"Manage contractors"') &&
      outSrc.includes('"Manage expenses"') &&
      outSrc.includes(".is-portal-outgoings .portal-table-scroll-hint") &&
      outSrc.includes("findAutoScrollMonthIndex"),
    "PortalOutgoingsView must wire Manage drawers, hide scroll hint on mobile, and auto-scroll"
  );

  // Taxes
  const vatSrc = readRel("components/VATView.jsx");
  assert.ok(
    vatSrc.includes(".is-portal-taxes :global(.portal-table-scroll-hint)") &&
      vatSrc.includes("taxes-matrix-table") &&
      vatSrc.includes("taxes-pot-summary-grid") &&
      vatSrc.includes("taxes-ct-settings-toggle-mobile") &&
      vatSrc.includes("taxes-bills-transfers-pill"),
    "VATView must hide scroll hint on mobile, use matrix column sizing, 2x2 pot grid, and mobile bill cards"
  );

  // Scenarios
  const scenSrc = readRel("components/portal/ScenariosView.jsx");
  const scenPanelsSrc = readRel("components/portal/ScenariosHorizonPanels.jsx");
  assert.ok(
    scenSrc.includes("scenario-pipeline-mobile-list") &&
      scenSrc.includes("scenario-pipeline-desktop-wrap") &&
      scenSrc.includes("width: max-content !important;") &&
      scenPanelsSrc.includes("scen-planner-mobile-list") &&
      scenPanelsSrc.includes("scen-planner-desktop-table"),
    "Scenarios must convert pipeline table and planners into mobile cards and fit 3 complete months"
  );

  // FY & YTD Performance + Trajectory chart
  const fySrc = readRel("components/portal/PerformanceFYView.jsx");
  const ytdSrc = readRel("components/portal/PerformanceYTDView.jsx");
  const trajSrc = readRel("components/portal/PerformanceTrajectoryChartRow.jsx");
  assert.ok(
    fySrc.includes("PortalHeaderMobileOverflow") &&
      fySrc.includes("formatConciseMobileFinLabel") &&
      fySrc.includes("findAutoScrollMonthIndex") &&
      fySrc.includes(".fy-col-first") &&
      fySrc.includes(".fy-period-summary-table"),
    "PerformanceFYView must wire header overflow, concise labels, auto-scroll, and mobile column classes"
  );
  assert.ok(
    ytdSrc.includes("PortalHeaderMobileOverflow") &&
      ytdSrc.includes("formatConciseMobileFinLabel") &&
      ytdSrc.includes("ytd-period-badge-desktop") &&
      ytdSrc.includes(".ytd-col-month"),
    "PerformanceYTDView must wire header overflow, concise labels, single-row subbar, and mobile column classes"
  );
  assert.ok(
    trajSrc.includes("perf-traj-table") &&
      trajSrc.includes("traj-col-first") &&
      trajSrc.includes("months.length * 76"),
    "PerformanceTrajectoryChartRow must align mobile column geometry with 136px + 76px tables"
  );

  // Emoji & Rule 11 check across all Wave 2 modified files
  const wave2Files = [
    "components/portal/PortalInvoicesView.jsx",
    "components/portal/PortalDirectCostsView.jsx",
    "components/portal/PortalOutgoingsView.jsx",
    "components/VATView.jsx",
    "components/portal/ScenariosView.jsx",
    "components/portal/ScenariosHorizonPanels.jsx",
    "components/portal/PerformanceFYView.jsx",
    "components/portal/PerformanceYTDView.jsx",
    "components/portal/PerformanceTrajectoryChartRow.jsx",
  ];
  const emojiRe = /[\u{1F300}-\u{1FAFF}]/u;
  for (const rel of wave2Files) {
    const src = readRel(rel);
    assert.equal(emojiRe.test(src), false, `${rel} must not contain decorative emojis`);
    assert.equal(src.includes("Sort By "), false, `${rel} must use sentence-case "Sort by"`);
  }
});
