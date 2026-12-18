import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  PORTAL_NAV_SECTION_VIEWS,
  VIEW_ALLOWED_PARAM_KEYS,
  getPortalNavSectionForView,
} from "../../utils/portalUrlState.js";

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
