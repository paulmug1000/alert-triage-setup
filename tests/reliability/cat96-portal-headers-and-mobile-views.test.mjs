import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  PORTAL_NAV_SECTION_VIEWS,
  VIEW_ALLOWED_PARAM_KEYS,
  getPortalNavSectionForView,
} from "../../utils/portalUrlState.js";
import { computePortalCashflowKpis } from "../../utils/portalKeyDataKpis.js";

const appRoot = fs.existsSync(path.join(process.cwd(), "utils"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");
const readRel = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");

const TWO_ROW_HEADER_VIEWS = [
  "components/portal/PerformanceFYView.jsx",
  "components/portal/PerformanceYTDView.jsx",
  "components/portal/PerformanceBreakdownView.jsx",
  "components/portal/CashflowBreakdownView.jsx",
  "components/portal/PortalOutgoingsView.jsx",
  "components/portal/PortalNBToFindView.jsx",
  "components/portal/BudgetView.jsx",
  "components/portal/BudgetVarianceView.jsx",
  "components/portal/ScenariosView.jsx",
  "components/portal/LeadSourceAnalysisView.jsx",
];

const MOBILE_CARD_LIST_VIEWS = [
  {
    file: "components/portal/PortalInvoicesView.jsx",
    sortId: "portal-invoices-mobile-sort",
    hasScrollAnchor: true,
  },
  {
    file: "components/portal/PortalDirectCostsView.jsx",
    sortId: "portal-dc-mobile-sort-",
    hasScrollAnchor: true,
  },
  {
    file: "components/portal/PortalJobsView.jsx",
    sortId: "portal-jobs-mobile-sort",
    hasScrollAnchor: false,
  },
];

const MODAL_AND_DRAWER_TABLE_FILES = [
  "components/portal/PortalInvoiceDetailModal.jsx",
  "components/portal/PortalDirectCostDetailModal.jsx",
  "components/ExpenseDetailsModal.jsx",
  "components/portal/PulseCompareDrawer.jsx",
];

const ALL_MODIFIED_PORTAL_FILES = [
  ...TWO_ROW_HEADER_VIEWS,
  "components/portal/PortalSalariesView.jsx",
  "components/portal/PerformanceTrajectoryChartRow.jsx",
  "components/portal/PortalInvoicesView.jsx",
  "components/portal/PortalDirectCostsView.jsx",
  "components/portal/PortalJobsView.jsx",
  "components/portal/PortalInvoiceDetailModal.jsx",
  "components/portal/PortalDirectCostDetailModal.jsx",
  "components/ExpenseDetailsModal.jsx",
  "components/portal/ScenariosHorizonPanels.jsx",
  "components/portal/CashflowView.jsx",
  "components/portal/PulseCompareBar.jsx",
  "components/portal/PulseCompareDrawer.jsx",
];

test("Cat96.1: All 10 relevant Portal screens place FY and secondary controls in .portal-subbar-row after .portal-title-row (and Salaries omits top FY selector)", () => {
  for (const rel of TWO_ROW_HEADER_VIEWS) {
    const src = readRel(rel);
    assert.ok(
      src.includes("portal-page-header"),
      `${rel} must render .portal-page-header wrapper`
    );
    assert.ok(
      src.includes("portal-title-row"),
      `${rel} must render .portal-title-row for Row 1 (title + actions)`
    );
    assert.ok(
      src.includes("portal-subbar-row"),
      `${rel} must render .portal-subbar-row for Row 2 (FY selector / view controls)`
    );

    const titleIdx = src.indexOf("portal-title-row");
    const subbarIdx = src.indexOf("portal-subbar-row");
    assert.ok(
      titleIdx !== -1 && subbarIdx !== -1 && titleIdx < subbarIdx,
      `${rel} must place .portal-title-row before .portal-subbar-row`
    );
  }

  const salariesSrc = readRel("components/portal/PortalSalariesView.jsx");
  assert.ok(salariesSrc.includes("portal-page-header"), "PortalSalariesView.jsx must render .portal-page-header wrapper");
  assert.ok(salariesSrc.includes("portal-title-row"), "PortalSalariesView.jsx must render .portal-title-row");
  const salariesHeaderSlice = salariesSrc.slice(
    salariesSrc.indexOf("portal-page-header"),
    salariesSrc.indexOf("{/* 4 Summary KPI Cards */}")
  );
  assert.ok(!salariesHeaderSlice.includes("portal-subbar-row"), "PortalSalariesView.jsx must not render a top .portal-subbar-row FY selector");
  assert.ok(!salariesSrc.includes('aria-label="Previous year"'), "PortalSalariesView.jsx must not render top FY selector buttons");
});

test("Cat96.2: Invoices, Direct Costs, and Jobs views provide mobile card lists, mobile sort controls, and visible-anchor scroll guards", () => {
  for (const { file, sortId, hasScrollAnchor } of MOBILE_CARD_LIST_VIEWS) {
    const src = readRel(file);
    assert.ok(
      src.includes("portal-desktop-table"),
      `${file} must scope the desktop table under .portal-desktop-table`
    );
    assert.ok(
      src.includes("portal-mobile-card-list"),
      `${file} must provide a dedicated .portal-mobile-card-list container for <= 768px`
    );
    assert.ok(
      src.includes("portal-mobile-sort-row") && src.includes(sortId),
      `${file} must render .portal-mobile-sort-row with #${sortId}`
    );
    if (hasScrollAnchor) {
      assert.ok(
        src.includes("offsetParent !== null"),
        `${file} must filter All-time scroll anchor / thead checks by offsetParent !== null`
      );
    }
    assert.ok(
      !src.includes('behavior: "smooth"') && !src.includes("behavior: 'smooth'"),
      `${file} must avoid smooth scrolling during synchronous All-time positioning`
    );
  }
});

test("Cat96.3: Detail modals and PulseCompareDrawer wrap wide tables in touch-friendly horizontal scroll containers", () => {
  for (const rel of MODAL_AND_DRAWER_TABLE_FILES) {
    const src = readRel(rel);
    assert.ok(
      src.includes('overflowX: "auto"') && src.includes('WebkitOverflowScrolling: "touch"'),
      `${rel} must wrap wide tables with overflowX: "auto" and WebkitOverflowScrolling: "touch"`
    );
  }
});

test("Cat96.4: ScenariosHorizonPanels, CashflowView, PulseCompareBar, and PulseCompareDrawer include mobile responsive rules", () => {
  const horizonSrc = readRel("components/portal/ScenariosHorizonPanels.jsx");
  assert.ok(
    horizonSrc.includes("@media (max-width: 640px)"),
    "ScenariosHorizonPanels.jsx must define @media (max-width: 640px) responsive rules"
  );
  assert.ok(
    horizonSrc.includes("scenarios-runway-legend") && horizonSrc.includes('flexWrap: "wrap"'),
    "ScenariosHorizonPanels.jsx chart legend must wrap cleanly on narrow viewports"
  );

  const cashflowSrc = readRel("components/portal/CashflowView.jsx");
  assert.ok(
    cashflowSrc.includes("@media (max-width: 640px)") && cashflowSrc.includes("cashflow-col-first"),
    "CashflowView.jsx must shrink sticky first column and KPI grid on <= 640px screens"
  );

  const compareBarSrc = readRel("components/portal/PulseCompareBar.jsx");
  assert.ok(
    compareBarSrc.includes("@media (max-width: 640px)") && compareBarSrc.includes("pulse-compare-chips"),
    "PulseCompareBar.jsx must make compare chips single-row horizontally scrollable on <= 640px screens"
  );

  const compareDrawerSrc = readRel("components/portal/PulseCompareDrawer.jsx");
  assert.ok(
    compareDrawerSrc.includes("@media (max-width: 640px)") && compareDrawerSrc.includes("pulse-compare-pair-grid"),
    "PulseCompareDrawer.jsx must include responsive padding and pair-grid stacking rules"
  );
});

test("Cat96.5: Modified Portal views avoid decorative emojis and use sentence-case Sort labels", () => {
  const emojiRegex = /[\u{1F300}-\u{1FAFF}]/u;
  for (const rel of ALL_MODIFIED_PORTAL_FILES) {
    const src = readRel(rel);
    assert.ok(
      !emojiRegex.test(src),
      `${rel} must not contain decorative emojis`
    );
    assert.ok(
      !src.includes(">Sort By<") && !src.includes("Sort By "),
      `${rel} must use sentence-case "Sort by" rather than Title Case "Sort By"`
    );
  }
});

test("Cat96.6: Portal Outgoings and Salaries toolbar Edit buttons are icon-only matching sibling toolbar icons", () => {
  for (const rel of [
    "components/portal/PortalOutgoingsView.jsx",
    "components/portal/PortalSalariesView.jsx",
  ]) {
    const src = readRel(rel);
    assert.ok(!src.includes("<span>Edit</span>"), `${rel} must not render text inside toolbar Edit button`);
    const handlerIdx = src.indexOf("onClick={handleStartEdit}");
    assert.ok(handlerIdx !== -1, `${rel} must contain a toolbar Edit button calling handleStartEdit`);
    const btnStart = src.lastIndexOf("<button", handlerIdx);
    const btnEnd = src.indexOf("</button>", handlerIdx);
    assert.ok(btnStart !== -1 && btnEnd !== -1, `${rel} must wrap handleStartEdit in a <button> element`);
    const btnBlock = src.slice(btnStart, btnEnd + "</button>".length);
    assert.ok(btnBlock.includes("aria-label="), `${rel} toolbar Edit button must include aria-label`);
    assert.ok(btnBlock.includes('background: "transparent"'), `${rel} toolbar Edit button must have transparent background`);
    assert.ok(btnBlock.includes('border: "none"'), `${rel} toolbar Edit button must have no border`);
    assert.ok(btnBlock.includes('borderRadius: "50%"'), `${rel} toolbar Edit button must use circular 50% radius`);
    assert.ok(btnBlock.includes('width="20"'), `${rel} toolbar Edit icon must be 20px`);
    assert.ok(!btnBlock.includes(">Edit<"), `${rel} toolbar Edit button must be icon-only`);
  }
});

test("Cat96.7: Pulse mobile drawer auto-expands only the active view section when opened and removes Notes item", () => {
  const shellSrc = readRel("components/portal/PortalShell.jsx");
  assert.match(
    shellSrc,
    /const\s+\[expandedMobileSection,\s*setExpandedMobileSection\]\s*=\s*useState\(null\)/,
    "PortalShell must initialise expandedMobileSection to null when drawer is closed"
  );
  assert.match(
    shellSrc,
    /const\s+activeMobileSection\s*=\s*getPortalNavSectionForView\(activeView,\s*\{\s*hasCash\s*\}\)/,
    "PortalShell must derive activeMobileSection from getPortalNavSectionForView(activeView, { hasCash })"
  );
  assert.match(
    shellSrc,
    /useEffect\(\(\)\s*=>\s*\{\s*if\s*\(mobileMenuOpen\)\s*\{\s*setExpandedMobileSection\(activeMobileSection\);\s*\}\s*\},\s*\[mobileMenuOpen,\s*activeMobileSection\]\)/,
    "PortalShell must sync expandedMobileSection to activeMobileSection when mobileMenuOpen is true"
  );
  assert.match(
    shellSrc,
    /const\s+toggleMobileMenu\s*=\s*\(\)\s*=>\s*\{\s*if\s*\(mobileMenuOpen\)\s*\{\s*closeMobileMenu\(\);\s*\}\s*else\s*\{\s*setExpandedMobileSection\(activeMobileSection\);\s*setMobileMenuOpen\(true\);\s*\}\s*\}/,
    "toggleMobileMenu must set expandedMobileSection to activeMobileSection before opening"
  );
  assert.ok(
    !/[\u{1F300}-\u{1FAFF}]/u.test(shellSrc),
    "PortalShell.jsx must not contain decorative emojis"
  );

  const drawerMarker = "{/* Mobile Drawer Navigation Overlay */}";
  const mainMarker = "{/* Main Content Area */}";
  const drawerStart = shellSrc.indexOf(drawerMarker);
  const mainStart = shellSrc.indexOf(mainMarker);
  assert.ok(drawerStart !== -1 && mainStart > drawerStart, "Expected Mobile Drawer and Main Content markers in PortalShell.jsx");

  const headerPart = shellSrc.slice(0, drawerStart);
  const drawerPart = shellSrc.slice(drawerStart, mainStart);

  assert.ok(
    headerPart.includes("openAllNotes()") && headerPart.includes('aria-label="View all notes"'),
    "Header Notes icon button must remain intact in PortalShell.jsx"
  );
  assert.ok(
    !drawerPart.includes("openAllNotes") && !drawerPart.includes(">Notes<"),
    "Mobile drawer must not include a Notes menu item"
  );

  for (const sectionKey of ["perf", "cash", "keyData", "analysis"]) {
    assert.ok(
      drawerPart.includes(`toggleMobileSection("${sectionKey}")`),
      `Mobile drawer must toggle section "${sectionKey}" on click`
    );
    assert.ok(
      drawerPart.includes(`aria-expanded={expandedMobileSection === "${sectionKey}"}`) &&
        drawerPart.includes(`aria-controls="portal-mobile-section-${sectionKey}"`),
      `Mobile drawer section "${sectionKey}" must expose aria-expanded and aria-controls`
    );
    assert.ok(
      drawerPart.includes(`expandedMobileSection === "${sectionKey}" && (`),
      `Mobile drawer section "${sectionKey}" sub-items must only render when expanded`
    );
  }
});

test("Cat96.8: getPortalNavSectionForView maps every Portal view to its mobile section or null", () => {
  for (const v of ["dashboard", "ytd", "perfBreakdown"]) {
    assert.equal(getPortalNavSectionForView(v), "perf", `${v} should map to perf`);
  }
  for (const v of ["cash", "cashBreakdown"]) {
    assert.equal(getPortalNavSectionForView(v, { hasCash: true }), "cash", `${v} should map to cash when enabled`);
    assert.equal(getPortalNavSectionForView(v, { hasCash: false }), null, `${v} should map to null when cash is disabled`);
  }
  for (const v of [
    "jobs",
    "invoices",
    "passthrough",
    "contractors",
    "expenses",
    "salaries",
    "commissions",
    "dividends",
    "nbtofind",
  ]) {
    assert.equal(getPortalNavSectionForView(v), "keyData", `${v} should map to keyData`);
  }
  for (const v of ["scenarios", "leadSourceAnalysis", "viewBudget", "budgetVariance"]) {
    assert.equal(getPortalNavSectionForView(v), "analysis", `${v} should map to analysis`);
  }
  for (const v of ["month", "help", "", null, "unknown"]) {
    assert.equal(getPortalNavSectionForView(v), null, `${String(v)} should map to null`);
  }

  const allSectionViews = new Set(Object.values(PORTAL_NAV_SECTION_VIEWS).flat());
  for (const viewKey of Object.keys(VIEW_ALLOWED_PARAM_KEYS)) {
    if (viewKey === "month" || viewKey === "help") continue;
    assert.ok(
      allSectionViews.has(viewKey),
      `VIEW_ALLOWED_PARAM_KEYS view "${viewKey}" must be covered by PORTAL_NAV_SECTION_VIEWS`
    );
  }
});

test("Cat96.9: Top Pulse KPI grids (.portal-kpi-grid and .cashflow-kpi-strip) are hidden on mobile portrait and mobile landscape only", () => {
  const appSrc = readRel("pages/_app.jsx");
  assert.match(
    appSrc,
    /@media\s*\(\s*max-width:\s*768px\s*\)\s*,\s*\(\s*orientation:\s*landscape\s*\)\s*and\s*\(\s*max-height:\s*520px\s*\)\s*and\s*\(\s*max-width:\s*1024px\s*\)\s*\{[\s\S]*?\.portal-kpi-grid\s*,\s*\.cashflow-kpi-strip\s*\{[\s\S]*?display:\s*none\s*!important\s*;/,
    "pages/_app.jsx must globally hide .portal-kpi-grid and .cashflow-kpi-strip on <= 768px and mobile landscape (<= 520px height and <= 1024px width)"
  );

  const expectedCounts = [
    ["components/portal/PortalJobsView.jsx", 1],
    ["components/portal/PortalInvoicesView.jsx", 1],
    ["components/portal/PortalDirectCostsView.jsx", 1],
    ["components/portal/PortalOutgoingsView.jsx", 2],
    ["components/portal/PortalSalariesView.jsx", 1],
    ["components/portal/PortalCommissionsView.jsx", 1],
    ["components/portal/PortalNBToFindView.jsx", 1],
    ["components/portal/LeadSourceAnalysisView.jsx", 1],
    ["components/portal/PipelineTrendsSection.jsx", 1],
  ];

  for (const [rel, expectedCount] of expectedCounts) {
    const src = readRel(rel);
    const matches = src.match(/className="portal-kpi-grid"/g) || [];
    assert.equal(
      matches.length,
      expectedCount,
      `${rel} must render exactly ${expectedCount} .portal-kpi-grid container(s)`
    );

    const kpiCssBlocks = src.match(/\.portal-kpi-grid\s*\{[^}]*\}/g) || [];
    for (const block of kpiCssBlocks) {
      assert.ok(
        !/\bdisplay\s*:\s*(?!none\b)[a-z-]+/i.test(block),
        `${rel} must not override .portal-kpi-grid with a non-none display rule`
      );
    }
  }

  const cashflowSrc = readRel("components/portal/CashflowView.jsx");
  const cashflowKpiMatches = cashflowSrc.match(/className="cashflow-kpi-strip"/g) || [];
  assert.equal(
    cashflowKpiMatches.length,
    1,
    "components/portal/CashflowView.jsx must render exactly 1 .cashflow-kpi-strip container"
  );
  const cashflowCssBlocks = cashflowSrc.match(/\.cashflow-kpi-strip\s*\{[^}]*\}/g) || [];
  for (const block of cashflowCssBlocks) {
    assert.ok(
      !/\bdisplay\s*:\s*(?!none\b)[a-z-]+/i.test(block),
      "components/portal/CashflowView.jsx must not override .cashflow-kpi-strip with a non-none display rule"
    );
  }

  const skeletonSrc = readRel("components/Skeleton.jsx");
  const perfSkelStart = skeletonSrc.indexOf("export function PerformanceSkeleton");
  const breakdownSkelStart = skeletonSrc.indexOf("export function BreakdownViewSkeleton", perfSkelStart);
  assert.ok(perfSkelStart !== -1 && breakdownSkelStart > perfSkelStart, "PerformanceSkeleton must exist in components/Skeleton.jsx");
  const perfSkelSlice = skeletonSrc.slice(perfSkelStart, breakdownSkelStart);
  assert.ok(
    perfSkelSlice.includes('className="portal-kpi-grid"'),
    "PerformanceSkeleton must tag its 4-card placeholder row with className=\"portal-kpi-grid\""
  );

  const cashSkelStart = skeletonSrc.indexOf("export function CashflowSkeleton");
  const budgetSkelStart = skeletonSrc.indexOf("export function BudgetSkeleton", cashSkelStart);
  assert.ok(cashSkelStart !== -1 && budgetSkelStart > cashSkelStart, "CashflowSkeleton must exist in components/Skeleton.jsx");
  const cashSkelSlice = skeletonSrc.slice(cashSkelStart, budgetSkelStart);
  assert.ok(
    cashSkelSlice.includes('className="cashflow-kpi-strip"'),
    "CashflowSkeleton must tag its 4-card placeholder row with className=\"cashflow-kpi-strip\""
  );
  assert.ok(
    cashSkelSlice.includes("[1, 2, 3, 4]"),
    "CashflowSkeleton must render 4 KPI placeholder cards"
  );

  // Confirm no unexpected component or page uses portal-kpi-grid or cashflow-kpi-strip
  const allowedPortalGridSet = new Set([
    ...expectedCounts.map(([rel]) => rel),
    "components/Skeleton.jsx",
    "pages/_app.jsx",
  ]);
  const allowedCashflowStripSet = new Set([
    "components/portal/CashflowView.jsx",
    "components/Skeleton.jsx",
    "pages/_app.jsx",
  ]);
  const walkJsFiles = (dirRel) => {
    const out = [];
    const absDir = path.join(appRoot, dirRel);
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const childRel = `${dirRel}/${entry.name}`;
      if (entry.isDirectory()) {
        out.push(...walkJsFiles(childRel));
      } else if (/\.(js|jsx)$/.test(entry.name)) {
        out.push(childRel);
      }
    }
    return out;
  };
  for (const rel of [...walkJsFiles("components"), ...walkJsFiles("pages")]) {
    const src = readRel(rel);
    if (!allowedPortalGridSet.has(rel)) {
      assert.ok(
        !src.includes("portal-kpi-grid"),
        `Non-portal file ${rel} must not reference .portal-kpi-grid`
      );
    }
    if (!allowedCashflowStripSet.has(rel)) {
      assert.ok(
        !src.includes("cashflow-kpi-strip"),
        `Unexpected file ${rel} must not reference .cashflow-kpi-strip`
      );
    }
  }
});

test("Cat96.10: CashflowView 4-card KPI strip includes This month's net movement second and Lowest projected balance skips prior months", () => {
  // 1. Normal 7-month rolling window where Nov 26 (idx 0) has lowest balance overall, Feb 27 (idx 3) is lowest from Dec 26 onward
  const rollingMonths = ["Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27", "Apr 27", "May 27"];
  const rollingMonthKeys = ["2026-11", "2026-12", "2027-01", "2027-02", "2027-03", "2027-04", "2027-05"];
  const exclClosingNums = [10000, 42000, 38000, 25000, 31000, 65000, 50000];
  const exclRawNet = [-5000, 32000, -4000, -13000, 6000, 34000, -15000];
  const exclDetailRawSeries = [
    [12000, 50000, 18000, 10000, 25000, 54000, 12000],
    [-10000, -12000, -14000, -15000, -12000, -13000, -18000],
    [-7000, -6000, -8000, -8000, -7000, -7000, -9000],
  ];

  const normalKpis = computePortalCashflowKpis({
    rollingMonths,
    rollingMonthKeys,
    currentMonth: "Dec 26",
    currentMonthIdx: 1,
    exclClosingNums,
    inclClosingNums: exclClosingNums.map((v) => v + 5000),
    exclRawNet,
    inclRawNet: exclRawNet,
    exclDetailRawSeries,
    todayYmd: "2026-12-18",
  });
  assert.equal(normalKpis.basisLabel, "excl. pipeline");
  assert.equal(normalKpis.currentIdx, 1);
  assert.deepEqual(normalKpis.latestClosing, { amount: 10000, monthLabel: "Nov 26", index: 0 });
  assert.deepEqual(normalKpis.thisMonthNet, {
    amount: 32000,
    inflows: 50000,
    outflows: 18000,
    hasInflowOutflow: true,
    monthLabel: "Dec 26",
    index: 1,
  });
  assert.deepEqual(normalKpis.lowestProjected, { amount: 25000, monthLabel: "Feb 27", index: 3 });
  assert.deepEqual(normalKpis.peakProjected, { amount: 65000, monthLabel: "Apr 27", index: 5 });

  // Peak projected balance continues scanning full rolling window (including prior month idx 0 if highest)
  const priorPeakKpis = computePortalCashflowKpis({
    rollingMonths,
    rollingMonthKeys,
    currentMonth: "Dec 26",
    currentMonthIdx: 1,
    exclClosingNums: [90000, 42000, 38000, 25000, 31000, 65000, 50000],
    exclRawNet,
    exclDetailRawSeries,
    todayYmd: "2026-12-18",
  });
  assert.deepEqual(priorPeakKpis.peakProjected, { amount: 90000, monthLabel: "Nov 26", index: 0 });
  assert.deepEqual(priorPeakKpis.lowestProjected, { amount: 25000, monthLabel: "Feb 27", index: 3 });

  // 2. Brand-new client whose rolling window starts in the current month (Dec 26 at idx 0)
  const newClientKpis = computePortalCashflowKpis({
    rollingMonths: ["Dec 26", "Jan 27", "Feb 27"],
    rollingMonthKeys: ["2026-12", "2027-01", "2027-02"],
    currentMonth: "Dec 26",
    currentMonthIdx: 0,
    exclClosingNums: [12000, 20000, 18000],
    exclRawNet: [-2000, 8000, -2000],
    exclDetailRawSeries: [[10000, 18000, 8000], [-12000, -10000, -10000]],
    todayYmd: "2026-12-18",
  });
  assert.equal(newClientKpis.currentIdx, 0);
  assert.deepEqual(newClientKpis.lowestProjected, { amount: 12000, monthLabel: "Dec 26", index: 0 });
  assert.equal(newClientKpis.thisMonthNet.monthLabel, "Dec 26");

  // 3. Stale SWR cache window crossing a month boundary (Oct 26, Nov 26, Dec 26, Jan 27)
  const staleKpis = computePortalCashflowKpis({
    rollingMonths: ["Oct 26", "Nov 26", "Dec 26", "Jan 27"],
    rollingMonthKeys: ["2026-10", "2026-11", "2026-12", "2027-01"],
    currentMonth: "Nov 26",
    currentMonthIdx: 1,
    exclClosingNums: [5000, 3000, 19000, 14000],
    exclRawNet: [-1000, -2000, 16000, -5000],
    todayYmd: "2026-12-18",
  });
  assert.equal(staleKpis.currentIdx, 2);
  assert.deepEqual(staleKpis.lowestProjected, { amount: 14000, monthLabel: "Jan 27", index: 3 });

  // 4. Mismatched detail series (> £1 drift) omits inflow/outflow breakdown while preserving authoritative net movement
  const mismatchKpis = computePortalCashflowKpis({
    rollingMonths: ["Nov 26", "Dec 26"],
    rollingMonthKeys: ["2026-11", "2026-12"],
    exclClosingNums: [10000, 15000],
    exclRawNet: [0, 5000],
    exclDetailRawSeries: [[1000, 8000], [-1000, -2000]],
    todayYmd: "2026-12-18",
  });
  assert.equal(mismatchKpis.thisMonthNet.amount, 5000);
  assert.equal(mismatchKpis.thisMonthNet.hasInflowOutflow, false);

  // 5. Fallback to inclClosingNums when exclClosingNums is empty; null when both empty
  const inclFallback = computePortalCashflowKpis({
    rollingMonths: ["Nov 26", "Dec 26"],
    rollingMonthKeys: ["2026-11", "2026-12"],
    exclClosingNums: [],
    inclClosingNums: [1000, 4000],
    inclRawNet: [0, 3000],
    todayYmd: "2026-12-18",
  });
  assert.equal(inclFallback.basisLabel, "incl. pipeline");
  assert.equal(inclFallback.thisMonthNet.amount, 3000);
  assert.equal(
    computePortalCashflowKpis({ rollingMonths: [], exclClosingNums: [], inclClosingNums: [] }),
    null
  );

  // 6. Source-contract check on CashflowView.jsx
  const cashflowSrc = readRel("components/portal/CashflowView.jsx");
  assert.ok(cashflowSrc.includes("computePortalCashflowKpis"), "CashflowView.jsx must call computePortalCashflowKpis");
  assert.ok(
    cashflowSrc.includes('hasActualClosingForLatest ? "Latest closing" : "Latest closing (forecast)"'),
    "CashflowView.jsx must preserve Latest closing / Latest closing (forecast) card heading"
  );
  assert.ok(!cashflowSrc.includes("Current closing"), "CashflowView.jsx must not use Current closing");

  const stripStart = cashflowSrc.indexOf('className="cashflow-kpi-strip"');
  const stripEnd = cashflowSrc.indexOf("cashflow-scroll-hint", stripStart);
  assert.ok(stripStart !== -1 && stripEnd > stripStart, "CashflowView.jsx must render .cashflow-kpi-strip before scroll hint");
  const stripSlice = cashflowSrc.slice(stripStart, stripEnd);
  const idxLatest = stripSlice.indexOf("Latest closing");
  const idxThisMonth = stripSlice.indexOf("This month's net movement");
  const idxLowest = stripSlice.indexOf("Lowest projected balance");
  const idxPeak = stripSlice.indexOf("Peak projected balance");
  assert.ok(
    idxLatest !== -1 && idxThisMonth > idxLatest && idxLowest > idxThisMonth && idxPeak > idxLowest,
    "CashflowView.jsx must render KPI cards in order: Latest closing -> This month's net movement -> Lowest projected balance -> Peak projected balance"
  );
});
