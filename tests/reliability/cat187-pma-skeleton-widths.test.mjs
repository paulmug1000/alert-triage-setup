import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = fs.existsSync(path.join(process.cwd(), "components"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start !== -1, `Expected marker not found: ${startMarker}`);
  const end = endMarker ? src.indexOf(endMarker, start + startMarker.length) : src.length;
  assert.ok(end !== -1 && end > start, `Expected end marker not found after ${startMarker}: ${endMarker}`);
  return src.slice(start, end);
}

test("Cat187.1: pages/triage.jsx dynamic view loaders use standalone PMA skeletons (no bare or Portal skeletons)", () => {
  const triageSrc = readRel("pages/triage.jsx");
  const dynamicBlock = sliceBetween(
    triageSrc,
    "// Secondary views code-split via next/dynamic",
    "import { PmaHelpProvider }"
  );

  const expectedDynamicLoaders = [
    ["InvoicesView", "<PmaInvoicesTableSkeleton standalone />"],
    ["OutgoingsView", "<PmaOutgoingsTableSkeleton standalone />"],
    ["JobsView", "<PmaJobsTableSkeleton standalone />"],
    ["SalariesView", "<PmaSalariesSkeleton standalone />"],
    ["CommissionsView", '<PmaExpensesTableSkeleton standalone title="Commissions" />'],
    ["ExpensesView", '<PmaExpensesTableSkeleton standalone title="Expenses" />'],
    ["NBToFindView", "<PmaNBToFindSkeleton standalone />"],
    ["BudgetView", '<PmaBudgetSkeleton standalone title="Budget" />'],
    ["CashEditView", '<PmaCashSkeleton standalone showKpis={false} containerVariant="standard" title="Cash" />'],
    ["CashView", '<PmaCashSkeleton standalone showKpis={true} containerVariant="compact1400" title="Cashflow forecast" />'],
    ["VATView", "<PmaVatSkeleton standalone />"],
    ["Year0EditView", '<PmaBudgetSkeleton standalone title="Year 0" paddingBottom="60px" />'],
    ["ViewsScreen", "<PmaViewsSkeleton />"],
  ];

  for (const [compName, expectedJsx] of expectedDynamicLoaders) {
    const lineMatch = dynamicBlock.match(new RegExp(`const ${compName} = dynamic\\([^\\n]+\\);`));
    assert.ok(lineMatch, `Missing dynamic() declaration for ${compName}`);
    assert.ok(
      lineMatch[0].includes(expectedJsx),
      `${compName} dynamic loader must render ${expectedJsx}, got: ${lineMatch[0]}`
    );
  }

  assert.equal(dynamicBlock.includes("<MonthViewSkeleton"), false, "No PMA dynamic loader may use MonthViewSkeleton");
  assert.equal(dynamicBlock.includes("<BudgetSkeleton"), false, "No PMA dynamic loader may use Portal BudgetSkeleton");
  assert.equal(dynamicBlock.includes("<CashflowSkeleton"), false, "No PMA dynamic loader may use Portal CashflowSkeleton");
});

test("Cat187.2: CashView dynamic CashEditView loader uses PmaCashSkeleton standalone (not MonthViewSkeleton)", () => {
  const cashViewSrc = readRel("components/CashView.jsx");
  assert.equal(cashViewSrc.includes("MonthViewSkeleton"), false, "CashView must not use MonthViewSkeleton");
  assert.ok(
    cashViewSrc.includes('<PmaCashSkeleton standalone showKpis={false} containerVariant="standard" title="Cash" />'),
    "CashView dynamic CashEditView loader must use standard standalone PmaCashSkeleton without KPIs"
  );
});

test("Cat187.3: Skeleton shells match both PMA container standards without forcing 1440px on compact 1400px pages", () => {
  const skelSrc = readRel("components/Skeleton.jsx");

  // Compact 1400px shell must match maxWidth: 1400px, padding: 20px 16px 110px and NOT use pma-page-container
  const compactStyleBlock = sliceBetween(
    skelSrc,
    "const PMA_DATA_1400_CONTAINER_STYLE =",
    "function PmaDataPageSkeletonShell"
  );
  assert.ok(compactStyleBlock.includes('maxWidth: "1400px"'));
  assert.ok(compactStyleBlock.includes('padding: "20px 16px 110px"'));
  assert.ok(compactStyleBlock.includes('boxSizing: "border-box"'));

  const dataShellBlock = sliceBetween(
    skelSrc,
    "function PmaDataPageSkeletonShell",
    "function PmaDataHeaderCardSkeleton"
  );
  const compactReturnBranch = dataShellBlock.slice(dataShellBlock.indexOf("return (\n    <div"));
  assert.equal(
    compactReturnBranch.includes("pma-page-container"),
    false,
    "Compact 1400px skeleton shell must NOT apply .pma-page-container (which forces max-width: 1440px !important)"
  );

  // Verify compact 1400px Data skeletons use variant="compact1400"
  for (const [fnName, nextMarker] of [
    ["PmaSalariesSkeleton", "export function PmaRetainersTableSkeleton"],
    ["PmaExpensesTableSkeleton", "export function PmaTasksSkeleton"],
    ["PmaNBToFindSkeleton", "export function PmaVatSkeleton"],
    ["PmaVatSkeleton", "export function PmaBudgetSkeleton"],
  ]) {
    const fnSrc = sliceBetween(skelSrc, `export function ${fnName}`, nextMarker);
    assert.ok(
      fnSrc.includes('variant="compact1400"'),
      `${fnName} standalone shell must use variant="compact1400"`
    );
  }

  // Verify standard 1440px .pma-page-container Data skeletons use variant="standard"
  for (const [fnName, nextMarker] of [
    ["PmaJobsTableSkeleton", "export function PmaInvoicesTableSkeleton"],
    ["PmaInvoicesTableSkeleton", "export function PmaOutgoingsTableSkeleton"],
    ["PmaOutgoingsTableSkeleton", "export function PmaSalariesSkeleton"],
    ["PmaBudgetSkeleton", "export function PmaCashSkeleton"],
  ]) {
    const fnSrc = sliceBetween(skelSrc, `export function ${fnName}`, nextMarker);
    assert.ok(
      fnSrc.includes('variant="standard"'),
      `${fnName} standalone shell must use variant="standard"`
    );
  }

  // PmaCashSkeleton passes containerVariant dynamically so it matches both CashView (compact1400) and CashEditView (standard)
  const cashSkelFn = sliceBetween(skelSrc, "export function PmaCashSkeleton", "export function PmaViewsSkeleton");
  assert.ok(cashSkelFn.includes('containerVariant = "compact1400"'));
  assert.ok(cashSkelFn.includes("variant={containerVariant}"));
  assert.ok(cashSkelFn.includes("<CashflowSkeleton showKpis={showKpis} embedded hideActionBar />"));

  // PmaViewsSkeleton uses PmaPageSkeletonShell + pma-views-content-inner padding
  const viewsSkelFn = sliceBetween(skelSrc, "export function PmaViewsSkeleton", "export function PmaTransitionSkeleton");
  assert.ok(viewsSkelFn.includes('<PmaPageSkeletonShell style={{ padding: "20px 32px 60px" }}>'));
  assert.ok(viewsSkelFn.includes('className="pma-views-content-inner"'));

  // All standalone top-level PMA shells match 20px 32px 60px top padding
  for (const [fnName, nextMarker] of [
    ["PmaHomeSkeleton", "export function PmaAlertsSkeleton"],
    ["PmaTasksSkeleton", "export function PmaSetupOverviewSkeleton"],
    ["PmaSetupOverviewSkeleton", "export function PmaSetupDetailSkeleton"],
    ["PmaIntegrationsSkeleton", "export function PmaActivitySkeleton"],
    ["PmaActivitySkeleton", "export function PmaNBToFindSkeleton"],
  ]) {
    const fnSrc = sliceBetween(skelSrc, `export function ${fnName}`, nextMarker);
    assert.ok(
      fnSrc.includes('<PmaPageSkeletonShell style={{ padding: "20px 32px 60px" }}>'),
      `${fnName} must align vertical padding to 20px 32px 60px`
    );
  }

  // EditClientSelectorSkeleton matches EditClientSelector.jsx minmax grid
  const selectorSkelFn = sliceBetween(skelSrc, "export function EditClientSelectorSkeleton", "export function PmaJobsTableSkeleton");
  assert.ok(
    selectorSkelFn.includes("minmax(min(100%, 240px), 1fr)"),
    "EditClientSelectorSkeleton must match EditClientSelector responsive minmax(min(100%, 240px), 1fr)"
  );

  // Confirm all 6 compact 1400px views still use maxWidth: "1400px" and no pma-page-container
  for (const rel of [
    "components/VATView.jsx",
    "components/SalariesView.jsx",
    "components/CommissionsView.jsx",
    "components/ExpensesView.jsx",
    "components/NBToFindView.jsx",
    "components/CashView.jsx",
  ]) {
    const src = readRel(rel);
    assert.ok(src.includes('maxWidth: "1400px"'), `${rel} must retain 1400px maxWidth`);
    assert.equal(src.includes("pma-page-container"), false, `${rel} must not use pma-page-container`);
  }
});

test("Cat187.4: PmaVatSkeleton table model matches VATView.jsx (minWidth 1040px, fixed layout, 20%/12x6%/8% colgroup)", () => {
  const skelSrc = readRel("components/Skeleton.jsx");
  const vatSkelFn = sliceBetween(skelSrc, "export function PmaVatSkeleton", "export function PmaBudgetSkeleton");
  assert.ok(vatSkelFn.includes('minWidth: "1040px"'));
  assert.ok(vatSkelFn.includes('tableLayout: "fixed"'));
  assert.ok(vatSkelFn.includes("<colgroup>"));
  assert.ok(vatSkelFn.includes('width: "20%"'));
  assert.ok(vatSkelFn.includes('width: "6%"'));
  assert.ok(vatSkelFn.includes('width: "8%"'));
  assert.equal(vatSkelFn.includes('width: "240px"'), false, "PmaVatSkeleton must not use rigid 240px label column");
  assert.equal(vatSkelFn.includes('width: "80px"'), false, "PmaVatSkeleton must not use rigid 80px month columns");
  assert.equal(vatSkelFn.includes('width: "95px"'), false, "PmaVatSkeleton must not use rigid 95px total column");

  // Confirm VATView.jsx itself still uses the same column percentages
  const vatSrc = readRel("components/VATView.jsx");
  assert.ok(vatSrc.includes('minWidth: "1040px", tableLayout: "fixed"'));
  assert.ok(vatSrc.includes('width: "20%"'));
  assert.ok(vatSrc.includes('width: "6%"'));
  assert.ok(vatSrc.includes('width: "8%"'));
});

test("Cat187.5: In-component PMA skeletons avoid extra 12px horizontal padding and duplicate Portal headers", () => {
  const skelSrc = readRel("components/Skeleton.jsx");
  const cashflowSkel = sliceBetween(skelSrc, "export function CashflowSkeleton", "export function BudgetSkeleton");
  assert.ok(cashflowSkel.includes("embedded = false, hideActionBar = false"));
  assert.ok(cashflowSkel.includes('padding: embedded ? "0 0 3rem" : "0 12px 3rem"'));
  assert.ok(cashflowSkel.includes("{!hideActionBar && ("));

  const portalTableSkel = sliceBetween(skelSrc, "export function PortalTableSkeleton", "export function DeepDiveSkeleton");
  assert.ok(portalTableSkel.includes("embedded = false"));
  assert.ok(portalTableSkel.includes('padding: embedded ? "0 0 3rem" : "0 12px 3rem"'));
  assert.ok(portalTableSkel.includes("{!embedded && ("));

  assert.ok(readRel("components/BudgetView.jsx").includes("<PmaBudgetSkeleton />"));
  assert.ok(readRel("components/Year0EditView.jsx").includes("<PmaBudgetSkeleton />"));
  assert.ok(readRel("components/CashEditView.jsx").includes("<PmaCashSkeleton showKpis={false} />"));
  assert.ok(
    readRel("components/portal/CashflowView.jsx").includes(
      '<CashflowSkeleton showKpis={showKpis} embedded={surface === "pma"} hideActionBar={surface === "pma"} />'
    )
  );
  assert.ok(readRel("components/InvoicesView.jsx").includes('<PortalTableSkeleton title="Invoices" columns={8} embedded />'));
  assert.ok(readRel("components/OutgoingsView.jsx").includes("<PortalTableSkeleton title={pageTitle} columns={8} embedded />"));
  assert.ok(
    readRel("components/portal/PortalJobsView.jsx").includes(
      '<PortalTableSkeleton title="Jobs" columns={7} embedded={embedded || surface === "pma"} />'
    )
  );
  assert.ok(
    readRel("components/portal/PortalInvoicesView.jsx").includes(
      '<PortalTableSkeleton title="Invoices" columns={8} embedded={embedded} />'
    )
  );
  assert.ok(
    readRel("components/portal/PortalDirectCostsView.jsx").includes(
      "<PortalTableSkeleton title={sectionTitle} columns={8} embedded={embedded} />"
    )
  );
  const portalOut = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.equal((portalOut.match(/<PortalTableSkeleton[^>]*embedded=\{embedded \|\| surface === "pma"\}/g) || []).length, 3);
  assert.ok(
    readRel("components/portal/PortalCommissionsView.jsx").includes(
      '<PortalTableSkeleton title="Commissions" columns={6} embedded={embedded || surface === "pma"} />'
    )
  );
  const portalSal = readRel("components/portal/PortalSalariesView.jsx");
  assert.equal((portalSal.match(/<PortalTableSkeleton[^>]*embedded=\{surface === "pma"\}/g) || []).length, 3);
  assert.ok(
    readRel("components/portal/PortalNBToFindView.jsx").includes(
      '<PortalTableSkeleton title="New business to find" columns={6} embedded={surface === "pma"} />'
    )
  );
});

test("Cat187.6: pages/triage.jsx SSR (!hasMounted) branch renders matching standalone skeletons for non-home routes", () => {
  const triageSrc = readRel("pages/triage.jsx");
  const ssrBlock = sliceBetween(
    triageSrc,
    "if (!hasMounted) {",
    "// ClientUser and Senior (Restricted) must never see or interact with PMA"
  );

  for (const expectedCase of [
    'case "alerts":',
    'case "taxes":',
    'case "vat":',
    'case "salaries":',
    'case "commissions":',
    'case "expenses":',
    'case "nbtofind":',
    'case "budget":',
    'case "year0":',
    'case "cash":',
    'case "jobs":',
    'case "invoices":',
    'case "outgoings":',
    'case "passthrough":',
    'case "views":',
    'case "notes":',
    'case "integrations":',
    'case "activity":',
    'case "setup":',
  ]) {
    assert.ok(ssrBlock.includes(expectedCase), `SSR !hasMounted switch must handle ${expectedCase}`);
  }
  assert.ok(ssrBlock.includes("return <PmaVatSkeleton standalone />;"));
  assert.ok(ssrBlock.includes("return <PmaViewsSkeleton />;"));
});
