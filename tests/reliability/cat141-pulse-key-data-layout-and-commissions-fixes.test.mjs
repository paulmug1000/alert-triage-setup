import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const appRoot = fs.existsSync(path.join(process.cwd(), "utils"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");
const readRel = (rel) => readModuleFamilySource(appRoot, rel);

test("Cat141.1: PortalSalariesView removes top FY selector, locks KPIs to current FY, and renames Card 3", () => {
  const src = readRel("components/portal/PortalSalariesView.jsx");
  const headerSlice = src.slice(src.indexOf("portal-page-header"), src.indexOf("{/* 4 Summary KPI Cards */}"));

  assert.ok(!headerSlice.includes("portal-subbar-row"), "PortalSalariesView must remove top FY selector below page title");
  assert.ok(!src.includes('aria-label="Previous year"'), "PortalSalariesView must remove top FY selector buttons");
  assert.ok(!src.includes("maxOutgoingsYear"), "PortalSalariesView must remove unused maxOutgoingsYear memo");
  assert.ok(src.includes("Current FY people cost"), "PortalSalariesView Card 3 must read 'Current FY people cost'");
  assert.ok(!src.includes("Selected FY people cost"), "PortalSalariesView must not retain 'Selected FY people cost'");

  // KPIs must stay pinned to defaultYear while embedded Dividends retains controlledSelectedYear={selectedYear}
  assert.match(
    src,
    /computeSalariesAndDividendsKpis\(\{[\s\S]*?selectedYear:\s*defaultYear,[\s\S]*?fyLabel:\s*fyLabels\?\.\[defaultYear\]/,
    "PortalSalariesView must compute KPIs against defaultYear (current FY)"
  );
  assert.ok(
    src.includes("controlledSelectedYear={selectedYear}") &&
      src.includes("onControlledSelectYear={setSelectedYear}"),
    "PortalSalariesView embedded Dividends section must keep its independent FY selector"
  );
});

test("Cat141.2: PortalOutgoingsView Expenses places FY selector, Show unused, and Add new expense category above table and updates AddExpenseModal", () => {
  const outSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  const modalSrc = readRel("components/portal/AddExpenseModal.jsx");

  const expBranchStart = outSrc.indexOf('{category === "expenses" ? (');
  const expKpisIdx = outSrc.indexOf("{expensesKpis && (", expBranchStart);
  const expToolbarIdx = outSrc.indexOf("Add new expense category", expBranchStart);
  const expTableIdx = outSrc.indexOf('{renderTableSection(deliveryExpenses, "Delivery expenses"', expBranchStart);
  assert.ok(
    expBranchStart !== -1 && expKpisIdx > expBranchStart && expToolbarIdx > expKpisIdx && expTableIdx > expToolbarIdx,
    "Expenses toolbar (FY selector, Show unused, Add new expense category) must sit below expensesKpis and above expenses tables"
  );

  const expToolbarSlice = outSrc.slice(expKpisIdx, expTableIdx);
  assert.ok(expToolbarSlice.includes("renderFySelector()"), "Expenses toolbar above table must render FY selector");
  assert.ok(expToolbarSlice.includes("renderShowUnusedPill()"), "Expenses toolbar above table must render Show unused pill");
  assert.ok(expToolbarSlice.includes("setShowAddExpenseModal(true)"), "Expenses toolbar above table must launch AddExpenseModal");

  // AddExpenseModal checks: Category name, Default VAT setting, Delivery %, Curr / Curr timing, Rule 11 & Rule 13
  assert.ok(modalSrc.includes("Add new expense category"), "AddExpenseModal must use sentence-case 'Add new expense category' title");
  assert.ok(modalSrc.includes("Category name"), "AddExpenseModal must ask for Category name");
  assert.ok(modalSrc.includes("Default VAT setting"), "AddExpenseModal must ask for Default VAT setting");
  assert.ok(modalSrc.includes("Delivery %"), "AddExpenseModal must ask for Delivery %");
  assert.ok(
    modalSrc.includes('invoiceTiming: "Curr"') && modalSrc.includes('paymentTiming: "Curr"'),
    "AddExpenseModal must assume Curr / Curr for invoice and payment timing"
  );
  assert.ok(modalSrc.includes("isDelivery: roundedPct > 0"), "AddExpenseModal must compute isDelivery from numeric deliveryPct");

  const cleanedModal = modalSrc
    .replace(/add-outgoing-row/g, "")
    .replace(/flexDirection:\s*"column"/g, "");
  assert.equal(
    /\b(spreadsheet|google sheet|sheet|tab|cell|row|column|workbook)\b/i.test(cleanedModal),
    false,
    "AddExpenseModal must contain zero Rule 13 spreadsheet jargon"
  );
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(modalSrc), false, "AddExpenseModal must contain zero decorative emojis");
});

test("Cat141.3: PortalOutgoingsView Contractors places switcher, FY selector, Show unused, and right-hand action buttons above table; PortalDirectCostsView fixes scrollbar flash", () => {
  const outSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  const dcSrc = readRel("components/portal/PortalDirectCostsView.jsx");

  // Top title row must not contain the moved buttons
  const headerStart = outSrc.indexOf('className="portal-page-header"');
  const mainTableStart = outSrc.indexOf("{/* Main Table(s) */}");
  const headerSlice = outSrc.slice(headerStart, mainTableStart);
  assert.ok(!headerSlice.includes("Add new contractor"), "Header must not duplicate Add new contractor");
  assert.ok(!headerSlice.includes("Manage categories"), "Header must not duplicate Manage categories");
  assert.ok(!headerSlice.includes("Collapse all"), "Header must not duplicate Collapse all");
  assert.ok(!headerSlice.includes("portal-subbar-row"), "Header must not contain top .portal-subbar-row");

  // Monthly contractors toolbar sits below monthlyKpis and above the contractors table
  const monthlyBranchIdx = outSrc.indexOf("showMonthlyContractorsSection ? (");
  const monthlyKpisIdx = outSrc.indexOf("{showKpis && monthlyKpis && (", monthlyBranchIdx);
  const monthlyTableIdx = outSrc.indexOf('{renderTableSection(visibleItemsList, "Contractors"', monthlyBranchIdx);
  assert.ok(
    monthlyBranchIdx !== -1 && monthlyKpisIdx > monthlyBranchIdx && monthlyTableIdx > monthlyKpisIdx,
    "Monthly contractors section must exist"
  );
  const monthlyToolbarSlice = outSrc.slice(monthlyKpisIdx, monthlyTableIdx);
  assert.ok(monthlyToolbarSlice.includes("renderContractorsSwitcher()"), "Monthly contractors toolbar must render switcher");
  assert.ok(monthlyToolbarSlice.includes("renderFySelector()"), "Monthly contractors toolbar must render FY selector");
  assert.ok(monthlyToolbarSlice.includes("renderShowUnusedPill()"), "Monthly contractors toolbar must render Show unused pill");
  assert.ok(monthlyToolbarSlice.includes("renderAddContractorButton()"), "Monthly contractors toolbar must render Add new contractor");
  assert.ok(monthlyToolbarSlice.includes("Manage categories"), "Monthly contractors toolbar must render Manage categories");
  assert.ok(monthlyToolbarSlice.includes("Collapse all"), "Monthly contractors toolbar must render Collapse all");

  // Job-based contractors receives switcherSlot and rightActionsSlot and uses outside-scrollbar pattern
  const jobsCallStart = outSrc.indexOf("<PortalDirectCostsView");
  const jobsCallEnd = outSrc.indexOf("/>", jobsCallStart);
  const jobsCallSlice = outSrc.slice(jobsCallStart, jobsCallEnd);
  assert.ok(jobsCallSlice.includes("switcherSlot={"), "PortalOutgoingsView must pass switcherSlot to PortalDirectCostsView");
  assert.ok(jobsCallSlice.includes("rightActionsSlot={"), "PortalOutgoingsView must pass rightActionsSlot to PortalDirectCostsView");

  assert.ok(dcSrc.includes("switcherSlot = null"), "PortalDirectCostsView must accept switcherSlot prop");
  assert.ok(dcSrc.includes("rightActionsSlot = null"), "PortalDirectCostsView must accept rightActionsSlot prop");
  assert.ok(
    dcSrc.includes("outsideScrollbarWidth") &&
      dcSrc.includes("pulse-outside-table-scroll is-scroll-enabled") &&
      dcSrc.includes('overflow: "visible"') &&
      dcSrc.includes('background: "#ffffff"'),
    "PortalDirectCostsView must apply the Invoices/Jobs outside-scrollbar anti-flash layout"
  );
});

test("Cat141.4: PortalCommissionsView and CommissionsView remove header pills and fix DeferredSearchInput onChange crash", () => {
  const portalCommSrc = readRel("components/portal/PortalCommissionsView.jsx");
  const pmaCommSrc = readRel("components/CommissionsView.jsx");

  assert.ok(!portalCommSrc.includes("agreements.length} agreements"), "PortalCommissionsView must remove 'x agreements' pill");
  assert.ok(
    !portalCommSrc.includes("P&amp;L recognition: Spread across job duration") &&
      !portalCommSrc.includes("P&L recognition: Spread across job duration"),
    "PortalCommissionsView must remove 'P&L recognition' pill"
  );
  assert.ok(!pmaCommSrc.includes("agreements.length} active"), "PMA CommissionsView must remove 'x active' pill");
  assert.ok(
    !pmaCommSrc.includes("P&amp;L recognition: Spread across job duration") &&
      !pmaCommSrc.includes("P&L recognition: Spread across job duration"),
    "PMA CommissionsView must remove 'P&L recognition' pill"
  );

  // DeferredSearchInput passes a SyntheticEvent to onChange; PortalCommissionsView must unwrap e.target.value
  assert.ok(!portalCommSrc.includes("onChange={setSearchTerm}"), "PortalCommissionsView must not pass raw setSearchTerm to DeferredSearchInput");
  assert.ok(
    portalCommSrc.includes("onChange={(e) => setSearchTerm(e.target.value)}"),
    "PortalCommissionsView must unwrap e.target.value in DeferredSearchInput onChange"
  );
  assert.ok(
    portalCommSrc.includes("String(searchTerm || \"\").trim()"),
    "PortalCommissionsView must defensively coerce searchTerm before calling .trim()"
  );
});

test("Cat141.5: PortalNBToFindView moves FY selector below KPI cards and directly above the table", () => {
  const nbSrc = readRel("components/portal/PortalNBToFindView.jsx");

  const headerIdx = nbSrc.indexOf('className="portal-page-header"');
  const kpisIdx = nbSrc.indexOf("{nbKpis && (");
  const subbarIdx = nbSrc.indexOf('className="portal-subbar-row"');
  const tableIdx = nbSrc.indexOf("{/* Target Breakdown Table */}");

  assert.ok(
    headerIdx !== -1 && kpisIdx > headerIdx && subbarIdx > kpisIdx && tableIdx > subbarIdx,
    "PortalNBToFindView must place .portal-subbar-row FY selector after nbKpis and before the breakdown table"
  );
});
