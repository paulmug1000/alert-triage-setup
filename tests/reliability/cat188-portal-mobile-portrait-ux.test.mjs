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

test("Cat188.1: SYSTEM_VERSION bumped to >= 3.055", () => {
  assert.match(SYSTEM_VERSION, /^\d+\.\d{3}$/);
  assert.ok(
    Number.parseFloat(SYSTEM_VERSION) >= 3.055,
    `Expected SYSTEM_VERSION >= 3.055, got ${SYSTEM_VERSION}`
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
