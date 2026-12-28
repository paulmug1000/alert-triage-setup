import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { SYSTEM_VERSION } from "../../config/version.js";
import {
  findAutoScrollMonthIndex,
  formatConciseMobileFinLabel,
  computeMobileMatrixColSizes,
} from "../../hooks/useMobilePortrait.js";
import {
  computePie3DLayout,
  LEAD_SOURCE_CHART_PALETTE,
} from "../../utils/leadSourceAnalysisMath.js";

const appRoot = fs.existsSync(path.join(process.cwd(), "components"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");
const readRel = (rel) => readModuleFamilySource(appRoot, rel);

test("Cat188.1: SYSTEM_VERSION bumped to >= 3.161", () => {
  assert.match(SYSTEM_VERSION, /^\d+\.\d{3}$/);
  assert.ok(
    Number.parseFloat(SYSTEM_VERSION) >= 3.161,
    `Expected SYSTEM_VERSION >= 3.161, got ${SYSTEM_VERSION}`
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
      scenSrc.includes("useMobileMatrixColSizes") &&
      scenSrc.includes("--scen-month-w") &&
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
      trajSrc.includes("calc((100% - 52px) /") &&
      trajSrc.includes("overflow-x: hidden !important;") &&
      trajSrc.includes('className="traj-x-labels"') &&
      trajSrc.includes("traj-xlbl-mobile"),
    "PerformanceTrajectoryChartRow must fit 100% full-width with zero mobile scroll and HTML X-axis labels"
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

test("Cat188.8: Wave 3 & 4 pure-CSS zero-reflow matrix sizing, HTML trajectory overlay, :global() Quarters/Halves alignment, and Contractors polish", () => {
  // Exact integer fit helper remains valid for PortalOutgoingsView & ScenariosView
  for (const cw of [343, 358, 382, 396, 398]) {
    const res3 = computeMobileMatrixColSizes(cw, { baseStickyW: 136, visibleCols: 3 });
    assert.equal(
      res3.stickyW + 3 * res3.monthColW,
      cw,
      `Expected stickyW + 3*monthColW === ${cw}, got ${res3.stickyW} + 3*${res3.monthColW}`
    );
    assert.equal(res3.totalColW, res3.monthColW);

    const res2 = computeMobileMatrixColSizes(cw, { baseStickyW: 136, visibleCols: 2 });
    assert.equal(
      res2.stickyW + 2 * res2.monthColW,
      cw,
      `Expected stickyW + 2*monthColW === ${cw}, got ${res2.stickyW} + 2*${res2.monthColW}`
    );
  }
  const fallback = computeMobileMatrixColSizes(0);
  assert.equal(fallback.monthColW, 76);

  // Trajectory chart: static legend outside scroll wrapper, HTML overlay for labels/badges/dots, zero JS resize props
  const trajSrc = readRel("components/portal/PerformanceTrajectoryChartRow.jsx");
  const scrollWrapIdx = trajSrc.indexOf('className="fy-chart-scroll-wrapper"');
  const tableCloseIdx = trajSrc.indexOf("</table>", scrollWrapIdx);
  const legendIdx = trajSrc.indexOf('className="perf-traj-legend"');
  assert.ok(scrollWrapIdx !== -1 && tableCloseIdx > scrollWrapIdx && legendIdx > tableCloseIdx,
    "PerformanceTrajectoryChartRow must render .perf-traj-legend outside and after the scrolling table wrapper");
  assert.ok(
    trajSrc.includes('className="traj-x-labels"') &&
      trajSrc.includes('className="traj-divider-badges"') &&
      trajSrc.includes('className="traj-col-total"') &&
      !trajSrc.includes("mobileMonthColW"),
    "PerformanceTrajectoryChartRow must render un-squashed HTML overlay labels/badges/dots with zero JS resize props"
  );

  // FY Performance: pure-CSS container-type sizing, CSS-toggled labels, :global() full-width Quarters/Halves aligned with each other, pre-paint layout effect
  const fySrc = readRel("components/portal/PerformanceFYView.jsx");
  assert.ok(
    !fySrc.includes("useMobileMatrixColSizes") &&
      fySrc.includes("container-type: inline-size;") &&
      fySrc.includes("100cqi") &&
      fySrc.includes("perf-lbl-desktop") &&
      fySrc.includes("perf-lbl-mobile") &&
      fySrc.includes("useIsomorphicLayoutEffect") &&
      fySrc.includes("autoScrolledKeyRef") &&
      fySrc.includes("if (typeof window !== \"undefined\" && window.innerWidth <= 640) return;") &&
      fySrc.includes(".perf-fy-view-root :global(.fy-period-summary-table)") &&
      fySrc.includes(".perf-fy-view-root :global(.fy-period-th)") &&
      fySrc.includes(".perf-fy-view-root :global(.fy-period-td)") &&
      fySrc.includes("overflow-x: hidden !important;") &&
      fySrc.includes(".perf-fy-view-root :global(.fy-period-range-lbl)") &&
      fySrc.includes(".perf-fy-view-root :global(.fy-period-margin-pill)") &&
      fySrc.includes("calc(var(--period-span, 3) * (100% - 104px) / 12)"),
    "PerformanceFYView must use zero-reflow sizing, decoupled mobile scroll, and full-width Quarters/Halves aligned to 104px + span*(100%-104px)/12"
  );

  // YTD Performance: pure-CSS container-type sizing, CSS-toggled labels, pre-paint layout effect
  const ytdSrc = readRel("components/portal/PerformanceYTDView.jsx");
  assert.ok(
    !ytdSrc.includes("useMobileMatrixColSizes") &&
      ytdSrc.includes("container-type: inline-size;") &&
      ytdSrc.includes("100cqi") &&
      ytdSrc.includes("perf-lbl-desktop") &&
      ytdSrc.includes("perf-lbl-mobile") &&
      ytdSrc.includes("useIsomorphicLayoutEffect") &&
      ytdSrc.includes("autoScrolledKeyRef") &&
      ytdSrc.includes('className="ytd-col-month"') &&
      ytdSrc.includes('className="ytd-col-total"') &&
      ytdSrc.includes("const ytdVisibleCols = displayedMonthCount <= 1 ? 2 : 3;"),
    "PerformanceYTDView must use zero-reflow pure-CSS sizing, dual-span labels, and one-shot layout scroll"
  );

  // Skeleton matches mobile layout (KPIs hidden on mobile, table above chart)
  const skelSrc = readRel("components/Skeleton.jsx");
  assert.ok(
    skelSrc.includes("perf-skel-kpi-section") && skelSrc.includes("display: none !important;"),
    "PerformanceSkeleton must hide KPI cards on mobile to prevent post-load jump"
  );

  // Contractors & Outgoings: hide inline + Add on mobile, stop mid-word breaks, drop dotted underlines, exact 3-col fit, :global switcher
  const outSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.ok(
    outSrc.includes("useMobileMatrixColSizes") &&
      outSrc.includes('className="contractor-cat-inline-add-btn"') &&
      outSrc.includes('className="contractor-cat-title"') &&
      outSrc.includes('className="outgoings-item-row-inner"') &&
      outSrc.includes('className="outgoings-item-name"') &&
      outSrc.includes(".is-portal-outgoings :global(.portal-contractors-switcher)") &&
      !outSrc.includes('.is-portal-outgoings :global(.outgoings-matrix-table tr > td:first-child span)'),
    "PortalOutgoingsView must hide inline category + Add on mobile, avoid mid-word span wrapping, and scope mobile switcher via :global()"
  );
});

test("Cat188.9: Wave 6 applies mobile portrait layouts across all shared PMA screens without adding ViewsScreen tabs", () => {
  const invSrc = readRel("components/portal/PortalInvoicesView.jsx");
  assert.ok(
    invSrc.includes("const enableMobileLayout = !isModalOverlay;") &&
      invSrc.includes('className={enableMobileLayout ? "is-portal-invoices" : undefined}'),
    "PortalInvoicesView must enable mobile portrait layout on both Portal and PMA"
  );

  const dcSrc = readRel("components/portal/PortalDirectCostsView.jsx");
  assert.ok(
    dcSrc.includes("const enableMobileLayout = !isModalOverlay;") &&
      dcSrc.includes('className={enableMobileLayout ? "is-portal-dc" : undefined}'),
    "PortalDirectCostsView must enable mobile portrait layout on both Portal and PMA"
  );

  const outSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.ok(
    outSrc.includes("const isMobileMatrixSurface = !isModalOverlay;") &&
      outSrc.includes("const isStandaloneMobileSurface = !embedded && !isModalOverlay;") &&
      outSrc.includes("extraMobileManageItems"),
    "PortalOutgoingsView must enable mobile portrait layout on both Portal and PMA"
  );

  const jobsSrc = readRel("components/portal/PortalJobsView.jsx");
  assert.ok(
    jobsSrc.includes("const isPortalJobsSurface = !modalOnly;"),
    "PortalJobsView must enable mobile portrait layout on both Portal and PMA"
  );

  const salSrc = readRel("components/portal/PortalSalariesView.jsx");
  assert.ok(
    salSrc.includes('className="is-portal-salaries"') &&
      salSrc.includes("hideMobileManageActions={true}"),
    "PortalSalariesView must enable mobile portrait layout on both Portal and PMA"
  );

  const commSrc = readRel("components/portal/PortalCommissionsView.jsx");
  assert.ok(
    commSrc.includes('className="is-portal-commissions"') &&
      commSrc.includes('effectiveSurface !== "pma" ? ('),
    "PortalCommissionsView must enable mobile portrait layout on both Portal and PMA while hiding duplicate title"
  );

  const cfSrc = readRel("components/portal/CashflowView.jsx");
  assert.ok(
    cfSrc.includes('className="is-portal-cashflow"') &&
      cfSrc.includes("extraMobileOverflowItems") &&
      cfSrc.includes('surface === "pma" && !pmaHeaderActionsEl'),
    "CashflowView must enable mobile portrait layout on both Portal and PMA"
  );

  const bvSrc = readRel("components/portal/BudgetVarianceView.jsx");
  assert.equal(
    bvSrc.includes('isMobile && surface !== "pma"'),
    false,
    "BudgetVarianceView must apply mobile portrait layout on both Portal and PMA"
  );

  const vatSrc = readRel("components/VATView.jsx");
  assert.ok(
    vatSrc.includes("taxes-view-root is-portal-taxes pma-taxes-page-container") &&
      vatSrc.includes("pma-host-header-card") &&
      !vatSrc.includes("isPortal && isMobileLabels"),
    "VATView must apply mobile portrait layout on both Portal and PMA"
  );

  const budOvSrc = readRel("components/portal/BudgetView.jsx") + "\n" + readRel("components/BudgetView.jsx");
  assert.ok(
    budOvSrc.includes("bud-ov-view-root") &&
      budOvSrc.includes("bud-ov-matrix-scope") &&
      budOvSrc.includes("PortalHeaderMobileOverflow") &&
      budOvSrc.includes("container-type: inline-size;"),
    "BudgetView (Budget overview) must apply pure-CSS mobile portrait layout and overflow menu"
  );

  const navSrc = readRel("components/NavShell.jsx");
  assert.ok(
    navSrc.includes(".pma-host-header-card") &&
      navSrc.includes(".pma-desktop-only-header-btn"),
    "NavShell global styles must compact PMA host header cards on mobile"
  );

  for (const rel of [
    "components/InvoicesView.jsx",
    "components/OutgoingsView.jsx",
    "components/ExpensesView.jsx",
    "components/JobsView.jsx",
    "components/SalariesView.jsx",
    "components/CommissionsView.jsx",
    "components/CashView.jsx",
    "components/ViewsScreen.jsx",
  ]) {
    assert.ok(
      readRel(rel).includes("pma-host-header-card"),
      `${rel} must apply pma-host-header-card for compact mobile headers`
    );
  }

  const viewsSrc = readRel("components/ViewsScreen.jsx");
  assert.ok(
    viewsSrc.includes("pma-views-outer-card") &&
      !viewsSrc.includes('id: "ytdPerformance"') &&
      !viewsSrc.includes('id: "perfBreakdown"') &&
      !viewsSrc.includes('id: "cashBreakdown"'),
    "ViewsScreen must flatten outer card on mobile and keep its existing 6 tabs unchanged"
  );
});

test("Cat188.10: Portal and PMA align mobile portrait brand/bars with unified 16px content gutters", () => {
  const portalShellSrc = readRel("components/portal/PortalShell.jsx");
  assert.ok(
    portalShellSrc.includes("padding: 0.5rem 1rem 0.5rem 0.625rem !important;") &&
      portalShellSrc.includes("padding: 0.75rem 1rem 4.5rem !important;") &&
      portalShellSrc.includes("margin-left: -5.5px !important;") &&
      portalShellSrc.includes(".portal-client-selector-btn:disabled") &&
      portalShellSrc.includes("padding-left: 6px !important;") &&
      portalShellSrc.includes("padding: 4px 0 4px 4px !important;"),
    "PortalShell must align mobile header (10px left / 16px right), logo, disabled client label, toggle, and main wrapper (16px)"
  );
  assert.ok(
    portalShellSrc.includes('padding: "0.75rem 2rem"') &&
      portalShellSrc.includes('padding: "1.5rem 2rem 6.5rem"'),
    "PortalShell must preserve 2rem desktop header and main content padding"
  );

  const monthSrc = readRel("components/portal/MonthView.jsx");
  assert.ok(
    /@media \(max-width: 768px\)\s*\{[\s\S]*?\.home-view-container\s*\{\s*padding:\s*0 0 3rem 0 !important;\s*\}/.test(
      monthSrc
    ),
    "MonthView must reset extra mobile inner horizontal padding at <= 768px"
  );

  const fySrc = readRel("components/portal/PerformanceFYView.jsx");
  const ytdSrc = readRel("components/portal/PerformanceYTDView.jsx");
  assert.ok(
    fySrc.includes("--fy-month-w: calc((100vw - 34px - 135px) / 3);") &&
      ytdSrc.includes("--fy-month-w: calc((100vw - 34px - 135px) / var(--ytd-vis-cols, 3));"),
    "FY and YTD non-cqi fallbacks must match 16px mobile gutters + 2px border (34px)"
  );

  const navSrc = readRel("components/NavShell.jsx");
  assert.ok(
    navSrc.includes("padding: calc(10px + env(safe-area-inset-top, 0px)) 16px 10px;") &&
      navSrc.includes("padding: calc(8px + env(safe-area-inset-top, 0px)) 16px 8px;") &&
      navSrc.includes("padding: calc(6px + env(safe-area-inset-top, 0px)) 16px 6px;") &&
      navSrc.includes("padding: 0 16px !important;") &&
      navSrc.includes("padding: 7px 16px !important;") &&
      navSrc.includes(".pma-navbar > .pulse-nav-item:first-child") &&
      navSrc.includes(".pma-navbar > .nav-more-btn") &&
      navSrc.includes(".pma-nbtofind-page-container") &&
      navSrc.includes(".pma-compact1400-skeleton") &&
      navSrc.includes("padding: 12px 16px calc(88px + env(safe-area-inset-bottom, 0px)) !important;"),
    "NavShell must align PMA topbar, navbar, subbars, managed banner, and all page containers/skeletons at 16px on mobile portrait"
  );
  assert.equal(
    (navSrc.match(/padding: isMobile \? "7px 16px"/g) || []).length,
    3,
    "NavShell Data, Views, and Tools subbars must use 16px horizontal padding on mobile"
  );
  assert.ok(
    navSrc.includes('padding: isMobile ? "0 16px" :'),
    "NavShell navbar inline mobile padding must be 16px"
  );

  const stylesSrc = readRel("utils/styles.js");
  assert.ok(
    stylesSrc.includes("padding: 12px 16px 88px !important;"),
    "utils/styles.js must sync .pma-page-container mobile padding to 12px 16px 88px"
  );

  const skelSrc = readRel("components/Skeleton.jsx");
  assert.ok(
    skelSrc.includes('className="pma-compact1400-skeleton"'),
    "Skeleton.jsx compact1400 wrapper must carry .pma-compact1400-skeleton without .pma-page-container"
  );
});

test("Cat188.11: Assign modals deduplicate descriptions & expanded job drawers, keep client pill & 4 direct-cost columns, and streamline mobile portrait UX", () => {
  const unassignedSrc = readRel("components/inbox/UnassignedItemsModal.jsx");
  const optionASrc = readRel("components/inbox/OptionAJobAssignModal.jsx");
  const gridSrc = readRel("components/inbox/MonthlyContractorCostsGrid.jsx");

  // 1. Behavioral test for deduplicateContextDescriptions
  const fnMatch = unassignedSrc.match(
    /export function deduplicateContextDescriptions\([\s\S]*?\n\}/
  );
  assert.ok(fnMatch, "UnassignedItemsModal must export deduplicateContextDescriptions");
  const deduplicateContextDescriptions = new Function(
    `${fnMatch[0].replace(/^export\s+/, "")}\nreturn deduplicateContextDescriptions;`
  )();
  assert.equal(
    deduplicateContextDescriptions(
      "Kirsty Noon Coaching (Final Invoice)",
      "Kirsty Noon Coaching (Final invoice for 10 session package)"
    ),
    "Kirsty Noon Coaching (Final invoice for 10 session package)"
  );
  assert.equal(
    deduplicateContextDescriptions("Monthly retainer", "monthly retainer"),
    "Monthly retainer"
  );
  assert.equal(
    deduplicateContextDescriptions("Web design", "Hosting fee"),
    "Web design · Hosting fee"
  );
  assert.equal(
    deduplicateContextDescriptions("Design sprint", "Design sprint — Phase 2 discovery and wireframes"),
    "Design sprint — Phase 2 discovery and wireframes"
  );
  assert.equal(deduplicateContextDescriptions("", "Only secondary"), "Only secondary");
  assert.equal(deduplicateContextDescriptions("Only primary", ""), "Only primary");

  // 2. UnassignedItemsModal keeps client pill, never truncates selected description, uses mobile ··· menu, segmented Monthly/Job-based toggle, and 16px mobile gutters
  const headerStart = unassignedSrc.indexOf("{/* Header */}");
  const headerEnd = unassignedSrc.indexOf("{/* Empty / loading states */}");
  assert.ok(headerStart !== -1 && headerEnd > headerStart);
  const headerSlice = unassignedSrc.slice(headerStart, headerEnd);
  assert.equal((headerSlice.match(/\{clientName\}/g) || []).length, 2, "Client name pill must remain in both mobile portrait and standard modal headers");
  assert.ok(headerSlice.includes('aria-label="More actions"'), "Mobile portrait header must include ··· More actions button");

  const descMatches = [...unassignedSrc.matchAll(/data-testid="unassigned-selected-description"[\s\S]{0,360}?\}/g)];
  assert.ok(descMatches.length >= 2, "Both mobile portrait and desktop context bars must render unassigned-selected-description");
  for (const m of descMatches) {
    assert.equal(
      /textOverflow|lineClamp|WebkitLineClamp|nowrap|maxHeight|overflow:\s*"hidden"/.test(m[0]),
      false,
      `unassigned-selected-description must never truncate: ${m[0]}`
    );
  }
  assert.ok(
    unassignedSrc.includes("Monthly") &&
      unassignedSrc.includes("Job-based") &&
      unassignedSrc.includes("Assign to monthly contractor") &&
      unassignedSrc.includes("Assign to a job"),
    "UnassignedItemsModal must provide compact Monthly/Job-based toggle on mobile portrait while retaining desktop labels"
  );
  assert.ok(
    unassignedSrc.includes('"8px 16px"') &&
      unassignedSrc.includes('"10px 16px 20px"') &&
      unassignedSrc.includes("mobileContractorFiltersOpen"),
    "UnassignedItemsModal must apply 16px mobile portrait gutters and mobile contractor filter sheet"
  );

  // 3. OptionAJobAssignModal deduplicates expanded drawer across BOTH desktop and mobile, collapses mobile portrait by default, adds mobile Filters drawer, and preserves all 4 direct-cost columns
  const drawerStart = optionASrc.indexOf("const renderExpandedJobDrawer =");
  const drawerEnd = optionASrc.indexOf("const renderVariableSeriesExpanded =");
  assert.ok(drawerStart !== -1 && drawerEnd > drawerStart);
  const drawerSlice = optionASrc.slice(drawerStart, drawerEnd);
  assert.equal(drawerSlice.includes("<strong>Dates:</strong>"), false, "Expanded job drawer must not duplicate Dates");
  assert.equal(drawerSlice.includes("<strong>Fee:</strong>"), false, "Expanded job drawer must not duplicate monthly Fee");
  assert.equal(drawerSlice.includes("<strong>Margin:</strong>"), false, "Expanded job drawer must not render Margin");
  assert.ok(
    drawerSlice.includes("{isInvoice ? (") &&
      drawerSlice.includes("<span><strong>Direct costs:</strong>") &&
      drawerSlice.includes("<span><strong>Invoiced:</strong>"),
    "Expanded job drawer must show only the complementary metric (Direct costs for invoices, Invoiced for direct costs)"
  );
  assert.ok(
    drawerSlice.includes("{isMobilePortrait && (") && drawerSlice.includes("openJobDetailHost(job)"),
    "Expanded job drawer must show Open job on mobile portrait only (omitting duplicate button on desktop)"
  );

  assert.ok(
    optionASrc.includes("if (!isMobilePortrait && topMatchKeyRef.current)"),
    "Mobile portrait job cards must start collapsed by default"
  );
  assert.ok(
    optionASrc.includes('aria-label="Filter jobs"') && optionASrc.includes("mobileFiltersOpen"),
    "Mobile portrait job search must collapse filter checkboxes into a Filters drawer"
  );
  assert.ok(
    optionASrc.includes('gridTemplateColumns: isInvoice ? "repeat(3, minmax(0, 1fr))" : "repeat(4, minmax(0, 1fr))"') &&
      optionASrc.includes(">Revenue</div>") &&
      optionASrc.includes('isInvoice ? "Revenue" : "Budget"') &&
      optionASrc.includes('isInvoice ? "Invoiced" : "Assigned"') &&
      optionASrc.includes('isInvoice ? "Remaining" : "Unassigned"'),
    "Mobile portrait direct-cost cards must preserve all 4 metric columns (Revenue, Budget, Assigned, Unassigned)"
  );

  // 4. MonthlyContractorCostsGrid mobile portrait UX
  assert.ok(
    gridSrc.includes("const MOBILE_WINDOW = isMobilePortrait ? 4 : 5;") &&
      gridSrc.includes("mobileEntriesOpenId") &&
      gridSrc.includes("View entries") &&
      gridSrc.includes("Hide entries"),
    "MonthlyContractorCostsGrid must use 4-month mobile portrait window and progressive disclosure for entries"
  );
  assert.equal(gridSrc.includes("activeMonths"), false, "MonthlyContractorCostsGrid must not introduce activeMonths");

  // 5. Hygiene checks
  const emojiRegex = /[\u{1F300}-\u{1FAFF}]/u;
  const forbiddenTokens = ["clientSheetId", "masterSheetId", "reconSheetId", "sheetRow", "colLetter"];
  for (const [label, src] of [
    ["UnassignedItemsModal.jsx", unassignedSrc],
    ["OptionAJobAssignModal.jsx", optionASrc],
    ["MonthlyContractorCostsGrid.jsx", gridSrc],
  ]) {
    assert.equal(/backdropFilter/.test(src), false, `${label} must not use backdropFilter`);
    assert.equal(emojiRegex.test(src), false, `${label} must not contain decorative emojis`);
    for (const tok of forbiddenTokens) {
      assert.equal(src.includes(tok), false, `${label} must not contain forbidden token ${tok}`);
    }
  }
});

test("Cat188.12: Tier 1 PMA mobile portrait typography tokens, proportional Pulse logo scaling, and non-16px inputs", () => {
  const appSrc = readRel("pages/_app.jsx");
  assert.ok(
    appSrc.includes("--pma-text-2xs: 10px;") &&
      appSrc.includes("--pma-text-xs: 11px;") &&
      appSrc.includes("--pma-text-sm: 12px;") &&
      appSrc.includes("--pma-text-input: 13px;") &&
      appSrc.includes("--pma-text-base: 13px;") &&
      appSrc.includes("--pma-text-md: 14px;") &&
      appSrc.includes("--pma-text-lg: 16px;") &&
      appSrc.includes("--pma-text-xl: 18px;") &&
      appSrc.includes("--pma-text-title: 20px;"),
    "pages/_app.jsx must define full desktop --pma-text-* token scale"
  );
  const mobileBlockMatch = appSrc.match(/@media\s*\(max-width:\s*768px\)\s*\{\s*:root\s*\{([\s\S]*?)\}/);
  assert.ok(mobileBlockMatch, "pages/_app.jsx must define @media (max-width: 768px) :root typography token overrides");
  assert.ok(
    mobileBlockMatch[1].includes("--pma-text-2xs: 11px;") &&
      mobileBlockMatch[1].includes("--pma-text-xs: 12px;") &&
      mobileBlockMatch[1].includes("--pma-text-sm: 13px;") &&
      mobileBlockMatch[1].includes("--pma-text-input: 13.5px;") &&
      mobileBlockMatch[1].includes("--pma-text-base: 14px;") &&
      !mobileBlockMatch[1].includes("16px"),
    "Mobile portrait tokens must retire sub-11px and keep --pma-text-input <= 13.5px (never 16px)"
  );
  assert.ok(
    /@media\s*\(orientation:\s*landscape\)\s*and\s*\(max-height:\s*520px\)\s*and\s*\(min-width:\s*560px\)\s*\{\s*:root\s*\{[\s\S]*?--pma-text-base:\s*13px;/.test(appSrc),
    "pages/_app.jsx must reset --pma-text-* tokens on true phone landscape (min-width: 560px)"
  );

  const navSrc = readRel("components/NavShell.jsx");
  assert.ok(
    /@media\s*\(max-width:\s*600px\)\s*\{[\s\S]*?\.pma-topbar-brand-logo\s*\{\s*height:\s*26px;\s*\}[\s\S]*?\.pma-topbar-title\s*\{[\s\S]*?font-size:\s*18px;/.test(navSrc),
    "NavShell must scale .pma-topbar-brand-logo to 26px proportionally alongside 18px .pma-topbar-title on <= 600px"
  );
  assert.ok(
    /@media\s*\(max-width:\s*360px\)\s*\{[\s\S]*?\.pma-topbar-brand-logo\s*\{\s*height:\s*22px;\s*\}[\s\S]*?\.pma-topbar-title\s*\{\s*font-size:\s*15px;/.test(navSrc),
    "NavShell must keep proportional 22px logo / 15px title on <= 360px"
  );
  assert.ok(
    navSrc.includes('fontSize: "var(--pma-text-md, 14px)"') &&
      navSrc.includes('fontSize: "var(--pma-text-base, 13px)"') &&
      navSrc.includes('fontSize: "var(--pma-text-sm, 12px)"'),
    "NavShell must use var(--pma-text-*) tokens for nav items, dropdowns, and controls"
  );

  const tier1Files = [
    "utils/styles.js",
    "components/HomeView.jsx",
    "components/ClientNotesView.jsx",
    "components/ClientSelectionView.jsx",
    "components/AlertSelectionView.jsx",
    "components/alerts/AlertSelectionSurfaceSection.jsx",
    "components/NonAdminAlertListView.jsx",
    "components/TriageAnalysisView.jsx",
    "components/inbox/UnassignedItemsModal.jsx",
    "components/inbox/OptionAJobAssignModal.jsx",
    "components/inbox/MonthlyContractorCostsGrid.jsx",
  ];
  const rawSub11Re = /fontSize:\s*["'](?:8\.5|9|9\.5|10|10\.5)px["']/;
  const input16Re = /<(input|select|textarea|DeferredSearchInput|DateInput)\b[^>]*?(?:fontSize:\s*["']?[^"',}]*16px|font-size:\s*16px)/i;
  for (const rel of tier1Files) {
    const src = readRel(rel);
    assert.ok(src.includes("var(--pma-text-"), `${rel} must use var(--pma-text-*) typography tokens`);
    assert.equal(rawSub11Re.test(src), false, `${rel} must not contain raw inline sub-11px fontSize literals`);
    assert.equal(input16Re.test(src), false, `${rel} must never set 16px font-size on inputs/selects/textareas`);
  }
});

test("Cat188.13: Tier 2 shared Portal/PMA views apply --pma-text-* tokens without 16px inputs or breaking mobile matrix calibration", () => {
  const allTier2Representatives = [
    "components/portal/jobs/PortalJobsSurfaceSection.jsx",
    "components/portal/PortalInvoicesView.jsx",
    "components/portal/PortalDirectCostsView.jsx",
    "components/portal/outgoings/OutgoingsSurfaceAndModals.jsx",
    "components/portal/outgoings/OutgoingsTableSection.jsx",
    "components/portal/PortalSalariesView.jsx",
    "components/portal/PortalCommissionsView.jsx",
    "components/VATView.jsx",
    "components/taxes/VATViewSurfaceSection.jsx",
    "components/portal/PortalNBToFindView.jsx",
    "components/budget/BudgetOverviewAndHeaderSection.jsx",
    "components/budget/BudgetAssumptionsBar.jsx",
    "components/portal/PerformanceFYView.jsx",
    "components/portal/PerformanceYTDView.jsx",
    "components/portal/cashflow/CashflowSurfaceSection.jsx",
    "components/cash/WeeklyCashflowView.jsx",
    "components/portal/ScenariosView.jsx",
    "components/portal/LeadSourceAnalysisView.jsx",
    "components/portal/BudgetVarianceView.jsx",
  ];
  const cardBasedTier2 = [
    "components/portal/jobs/PortalJobsSurfaceSection.jsx",
    "components/portal/PortalInvoicesView.jsx",
    "components/portal/PortalDirectCostsView.jsx",
    "components/portal/outgoings/OutgoingsTableSection.jsx",
    "components/portal/PortalSalariesView.jsx",
    "components/portal/PortalCommissionsView.jsx",
    "components/VATView.jsx",
    "components/taxes/VATViewSurfaceSection.jsx",
    "components/portal/ScenariosView.jsx",
    "components/portal/LeadSourceAnalysisView.jsx",
  ];
  const rawSub11Re = /fontSize:\s*["'](?:8\.5|9|9\.5|10|10\.5)px["']/;
  const input16Re = /<(input|select|textarea|DeferredSearchInput|DateInput)\b[^>]*?(?:fontSize:\s*["']?[^"',}]*16px|font-size:\s*16px)/i;

  for (const rel of allTier2Representatives) {
    const src = readRel(rel);
    assert.ok(src.includes("var(--pma-text-"), `${rel} must use var(--pma-text-*) typography tokens`);
    assert.equal(input16Re.test(src), false, `${rel} must never set 16px font-size on inputs/selects/textareas`);
  }
  for (const rel of cardBasedTier2) {
    const src = readRel(rel);
    assert.equal(rawSub11Re.test(src), false, `${rel} must not contain raw inline sub-11px fontSize literals`);
  }

  const fySrc = readRel("components/portal/PerformanceFYView.jsx");
  assert.ok(fySrc.includes(".fy-period-range-lbl"), "PerformanceFYView must retain mobile quarter CSS calibration");
  const trajSrc = readRel("components/portal/PerformanceTrajectoryChartRow.jsx");
  assert.ok(trajSrc.includes(".traj-x-labels span"), "PerformanceTrajectoryChartRow must retain mobile chart axis calibration");
});

test("Cat188.14: Wave 2A Pulse Home, Shell, Breakdown views, and slide-over drawers apply --pma-text-* tokens without 16px inputs", () => {
  const monthSrc = readRel("components/portal/MonthView.jsx");
  assert.equal(monthSrc.includes("font-size: 10.8px !important;"), false, "MonthView must not shrink .home-exec-title to 10.8px on mobile");
  assert.equal(monthSrc.includes("font-size: 10px !important;"), false, "MonthView must not shrink .home-chart-legend to 10px on mobile");
  assert.ok(
    monthSrc.includes("font-size: 12px !important;") &&
      monthSrc.includes("font-size: 11px !important;") &&
      monthSrc.includes('var(--pma-text-md, 14px)') &&
      monthSrc.includes('var(--pma-text-sm, 12px)') &&
      monthSrc.includes('var(--pma-text-2xs, 10px)'),
    "MonthView must lift legend to 12px, axis labels to 11px, and use --pma-text-* across P&L rows, At a glance, and DeltaRow"
  );

  const shellSrc = readRel("components/portal/PortalShell.jsx");
  assert.ok(
    shellSrc.includes("font-size: 13.5px !important;") && shellSrc.includes("var(--pma-text-"),
    "PortalShell must bump .portal-client-title to 13.5px on mobile portrait and use --pma-text-* tokens"
  );

  const wave2aFiles = [
    "components/portal/PerformanceBreakdownView.jsx",
    "components/portal/CashflowBreakdownView.jsx",
    "components/portal/DeepDivePopover.jsx",
    "components/portal/PulseNotesDrawer.jsx",
    "components/portal/PulseCompareDrawer.jsx",
    "components/cash/CashAdjustmentsDrawer.jsx",
    "components/cash/CashForecastAccuracyDrawer.jsx",
    "components/SalariesBreakdownDrawer.jsx",
    "components/TaxTransferBreakdownDrawer.jsx",
    "components/help/HelpDrawer.jsx",
  ];
  const rawSub11Re = /fontSize:\s*["'](?:8\.5|9|9\.5|10|10\.5)px["']/;
  const input16Re = /<(input|select|textarea|DeferredSearchInput|DateInput)\b[^>]*?(?:fontSize:\s*["']?[^"',}]*16px|font-size:\s*16px)/i;
  for (const rel of wave2aFiles) {
    const src = readRel(rel);
    assert.ok(src.includes("var(--pma-text-"), `${rel} must use var(--pma-text-*) typography tokens`);
    assert.equal(rawSub11Re.test(src), false, `${rel} must not contain raw inline sub-11px fontSize literals`);
    assert.equal(input16Re.test(src), false, `${rel} must never set 16px font-size on inputs/selects/textareas`);
  }
});

test("Cat188.15: PMA Alerts single-row header/compact sub-tabs and Wave 2B modals typography tokens", () => {
  const clientViewSrc = readRel("components/ClientSelectionView.jsx");
  assert.equal(
    clientViewSrc.includes("Select a client to review alert details"),
    false,
    "ClientSelectionView must remove the 'Select a client to review...' subtitle"
  );
  assert.equal(
    (clientViewSrc.match(/<div style=\{headerBarStyle\}>/g) || []).length,
    3,
    "ClientSelectionView must keep headerBarStyle across all 3 non-skeleton states"
  );
  assert.equal(
    (clientViewSrc.match(/\{headerActions\}/g) || []).length,
    3,
    "ClientSelectionView must keep headerActions across all 3 non-skeleton states"
  );
  assert.equal(
    (clientViewSrc.match(/<h1 style=\{\{ \.\.\.styles\.title, margin: 0 \}\}>/g) || []).length,
    3,
    "ClientSelectionView must center the Alerts h1 on the same row as Reload and Refresh"
  );

  const tabBarSrc = readRel("components/alerts/AlertsTopTabBar.jsx");
  assert.ok(
    tabBarSrc.includes('className="pma-alerts-top-tabs"') &&
      tabBarSrc.includes('className="pma-alerts-top-tab"') &&
      tabBarSrc.includes('className="pma-alerts-top-tab-count"') &&
      tabBarSrc.includes('className="pma-alerts-top-tabs-help"'),
    "AlertsTopTabBar must wire mobile compact sub-tab class names"
  );
  for (const [label, rel] of [
    ["components/NavShell.jsx", "components/NavShell.jsx"],
    ["utils/styles.js", "utils/styles.js"],
  ]) {
    const src = readRel(rel);
    assert.ok(
      src.includes(".pma-alerts-top-tabs {") &&
        src.includes(".pma-alerts-top-tab {") &&
        src.includes("padding: 8px 6px !important;") &&
        src.includes(".pma-alerts-top-tabs-help {"),
      `${label} must define compact @media (max-width: 640px) styles for AlertsTopTabBar`
    );
  }

  const wave2bReps = [
    "components/portal/PortalJobEditModal.jsx",
    "components/portal/PortalJobModalItemsSection.jsx",
    "components/portal/PortalInvoiceDetailModal.jsx",
    "components/portal/PortalDirectCostDetailModal.jsx",
    "components/ExpenseDetailsModal.jsx",
    "components/InvoiceDetailsModal.jsx",
    "components/OutgoingsDetailModal.jsx",
    "components/JobCommissionsModal.jsx",
    "components/salaries/SalariesPayrollModals.jsx",
    "components/salaries/OneOffBonusesModal.jsx",
    "components/ActualTaxBillModal.jsx",
    "components/budget/BudgetSalaryModals.jsx",
    "components/budget/BudgetExpensesModals.jsx",
    "components/PlaceInvoiceModal.jsx",
    "components/ToastHost.jsx",
    "components/HelpTooltip.jsx",
    "components/inbox/UnassignedInboxTray.jsx",
  ];
  const rawSub11Re = /fontSize:\s*["'](?:8\.5|9|9\.5|10|10\.5)px["']/;
  const input16Re = /<(input|select|textarea|DeferredSearchInput|DateInput)\b[^>]*?(?:fontSize:\s*["']?[^"',}]*16px|font-size:\s*16px)/i;
  for (const rel of wave2bReps) {
    const src = readRel(rel);
    assert.ok(src.includes("var(--pma-text-"), `${rel} must use var(--pma-text-*) typography tokens`);
    assert.equal(rawSub11Re.test(src), false, `${rel} must not contain raw inline sub-11px fontSize literals`);
    assert.equal(input16Re.test(src), false, `${rel} must never set 16px font-size on inputs/selects/textareas`);
  }
});

test("Cat188.16: Tier 3 Item 1 Portal sub-sections, alert helpers, and everyday PMA screens apply --pma-text-* tokens without 16px inputs", () => {
  const tier3Item1Files = [
    "components/portal/jobs/JobBookingsAdjustmentStrip.jsx",
    "components/portal/LeadSourceReductionsSection.jsx",
    "components/alerts/ProactiveFinancialComparisonTable.jsx",
    "components/alerts/AnimatedAlertExitWrapper.jsx",
    "components/ActivityView.jsx",
    "components/AppLogView.jsx",
    "components/IntegrationsView.jsx",
    "components/integrations/ExcelLinkModal.jsx",
    "components/integrations/GoogleSheetLinkModal.jsx",
    "components/ExternalSheetLinkModal.jsx",
    "components/SettingsView.jsx",
    "components/GlobalSettingsView.jsx",
    "components/AutomationSettingsPanel.jsx",
  ];
  const rawSub11Re = /fontSize:\s*["'](?:8\.5|9|9\.5|10|10\.5)px["']/;
  const input16Re = /<(input|select|textarea|DeferredSearchInput|DateInput)\b[^>]*?(?:fontSize:\s*["']?[^"',}]*16px|font-size:\s*16px)/i;
  for (const rel of tier3Item1Files) {
    const src = readRel(rel);
    assert.ok(src.includes("var(--pma-text-"), `${rel} must use var(--pma-text-*) typography tokens`);
    assert.equal(rawSub11Re.test(src), false, `${rel} must not contain raw inline sub-11px fontSize literals`);
    assert.equal(input16Re.test(src), false, `${rel} must never set 16px font-size on inputs/selects/textareas`);
  }

  const settingsSrc = readRel("components/SettingsView.jsx");
  assert.ok(
    settingsSrc.includes("font-size: var(--pma-text-sm, 12px) !important;"),
    "SettingsView mobile mode button CSS must use --pma-text-sm"
  );

  const appLogSrc = readRel("components/AppLogView.jsx");
  assert.ok(
    appLogSrc.includes("font-size: var(--pma-text-sm, 12px);") &&
      appLogSrc.includes("font-size: var(--pma-text-xs, 11px);"),
    "AppLogView table CSS must use --pma-text-sm and --pma-text-xs"
  );

  const activitySrc = readRel("components/ActivityView.jsx");
  assert.ok(
    activitySrc.includes('fontSize: compact ? "var(--pma-text-sm, 12px)" : "var(--pma-text-base, 13.5px)",'),
    "ActivityView compact ternary must use --pma-text-* tokens"
  );

  const excelSrc = readRel("components/integrations/ExcelLinkModal.jsx");
  assert.ok(
    excelSrc.includes('fontSize: isClientView ? "var(--pma-text-md, 14px)" : "var(--pma-text-sm, 12.5px)"') &&
      excelSrc.includes('fontSize: isClientView ? "var(--pma-text-base, 13px)" : "var(--pma-text-sm, 12px)"'),
    "ExcelLinkModal client-view ternaries must use --pma-text-* tokens"
  );
});

test("Cat188.17: LeadSourceAnalysisView By source pie tab constrains layout and SVG width on mobile portrait without right-hand overflow", () => {
  const lsSrc = readRel("components/portal/LeadSourceAnalysisView.jsx");

  assert.ok(
    lsSrc.includes("const isMobilePie = useIsMobileViewport(640);") &&
      lsSrc.includes("width: isMobilePie ? 360 : 860") &&
      lsSrc.includes('className="ls-pie-svg"') &&
      lsSrc.includes("min-width: 0 !important;") &&
      lsSrc.includes("!isMobilePie && layout.leftCallouts.map") &&
      lsSrc.includes("!isMobilePie && layout.rightCallouts.map"),
    "SourcePieChart must use compact mobile portrait dimensions, hide exterior callouts on mobile, and allow SVG shrinking"
  );

  assert.ok(
    lsSrc.includes('className="ls-charts-grid"') &&
      lsSrc.includes(".ls-charts-grid {\n            grid-template-columns: minmax(0, 1fr) !important;\n          }") &&
      lsSrc.includes(".ls-pie-solo-list {\n            grid-template-columns: minmax(0, 1fr);\n          }") &&
      lsSrc.includes('minWidth: 0, maxWidth: "100%", overflow: "hidden"') &&
      lsSrc.includes('width: "100%",\n                  maxWidth: "100%",\n                  minWidth: 0,'),
    "LeadSourceAnalysisView charts grid, card wrappers, and source breakdown buttons must enforce min-width: 0 and minmax(0, 1fr) on mobile portrait"
  );

  const mobileItems = [
    { key: "s1", label: "Referral (existing client)", value: 120000, sharePct: 50, color: LEAD_SOURCE_CHART_PALETTE[0] },
    { key: "s2", label: "Organic search", value: 72000, sharePct: 30, color: LEAD_SOURCE_CHART_PALETTE[1] },
    { key: "s3", label: "LinkedIn outreach", value: 48000, sharePct: 20, color: LEAD_SOURCE_CHART_PALETTE[2] },
  ];
  const layout = computePie3DLayout({
    pieItems: mobileItems,
    grandTotal: 240000,
    width: 360,
    height: 236,
    rx: 148,
    ry: 92,
    depth: 22,
  });

  assert.ok(layout.cx - layout.rx > 0, "Mobile pie left edge must stay within 360px canvas");
  assert.ok(layout.cx + layout.rx < 360, "Mobile pie right edge must stay within 360px canvas");

  const tightVbY = Math.floor(layout.cy - layout.ry - 12);
  const tightVbH = Math.ceil(layout.ry * 2 + layout.depth + 24);
  assert.ok(layout.cy - layout.ry >= tightVbY, "Mobile pie top edge must fit inside tight viewBox");
  assert.ok(layout.cy + layout.ry + layout.depth <= tightVbY + tightVbH, "Mobile pie bottom extrusion must fit inside tight viewBox");
});
