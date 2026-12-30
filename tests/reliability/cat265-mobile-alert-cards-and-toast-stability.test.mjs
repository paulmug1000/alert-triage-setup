import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { SYSTEM_VERSION } from "../../config/version.js";

const appRoot = fs.existsSync(path.join(process.cwd(), "components"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

const readRel = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");

test("Cat265.1: SYSTEM_VERSION bumped to >= 3.203", () => {
  assert.match(SYSTEM_VERSION, /^\d+\.\d{3}$/);
  assert.ok(
    Number.parseFloat(SYSTEM_VERSION) >= 3.203,
    `Expected SYSTEM_VERSION >= 3.203, got ${SYSTEM_VERSION}`
  );
});

test("Cat265.2: AnimatedAlertExitWrapper prevents CSS grid min-content blowout without idle transform", () => {
  const src = readRel("components/alerts/AnimatedAlertExitWrapper.jsx");
  assert.match(src, /gridTemplateColumns:\s*["']minmax\(0,\s*1fr\)["']/);
  assert.match(src, /minWidth:\s*0/);
  assert.match(src, /maxWidth:\s*["']100%["']/);
  assert.equal(src.includes("translateX(0)"), false, "Must not keep an idle translateX(0)");
  assert.match(src, /isCollapsing \? "translateX\(28px\)" : "none"/);
});

test("Cat265.3: ProactiveFinancialComparisonTable is contained and scrollable on mobile portrait", () => {
  const src = readRel("components/alerts/ProactiveFinancialComparisonTable.jsx");
  assert.match(src, /className="pma-proactive-fin-table-wrap"/);
  assert.match(src, /className="pma-proactive-fin-table"/);
  assert.match(src, /overflowX:\s*["']auto["']/);
  assert.match(src, /WebkitOverflowScrolling:\s*["']touch["']/);
  assert.match(src, /minWidth:\s*0/);
  assert.match(src, /maxWidth:\s*["']100%["']/);
  // actualsNote must wrap rather than inflating table width
  const noteLine = src.split(/\r?\n/).find((l) => l.includes("fontWeight: \"500\"") && l.includes("#b45309"));
  assert.ok(noteLine, "Expected actualsNote line in ProactiveFinancialComparisonTable.jsx");
  assert.ok(noteLine.includes('whiteSpace: "normal"'), "actualsNote must use whiteSpace: normal");
});

test("Cat265.4: NavShell.jsx and utils/styles.js keep alert card containment CSS in sync", () => {
  for (const rel of ["components/NavShell.jsx", "utils/styles.js"]) {
    const src = readRel(rel);
    assert.ok(src.includes(".alert-selection-card {"), `${rel} must define .alert-selection-card`);
    assert.ok(src.includes(".pma-alert-exit-wrapper {"), `${rel} must define .pma-alert-exit-wrapper`);
    assert.ok(src.includes("grid-template-columns: minmax(0, 1fr);"), `${rel} must constrain exit wrapper grid column`);
    assert.ok(src.includes("overflow-wrap: anywhere;"), `${rel} must allow long strings to wrap inside alert cards`);
    assert.ok(
      src.includes(".pma-proactive-fin-table th") && src.includes("padding: 5px 7px !important;"),
      `${rel} must apply compact mobile padding to .pma-proactive-fin-table cells`
    );
  }
  const stylesSrc = readRel("utils/styles.js");
  assert.match(stylesSrc, /ignoredAlertCard:\s*\{[^}]*flexWrap:\s*["']wrap["'][^}]*minWidth:\s*0/);
});

test("Cat265.5: Alert views and subcomponents constrain widths, notes pills, selects, and bulk flex children", () => {
  const alertSel = readRel("components/AlertSelectionView.jsx");
  assert.ok(alertSel.includes('maxWidth: "min(420px, 100%)"'), "AlertSelectionView notes pill must clamp to 100%");
  assert.equal(alertSel.includes('maxWidth: "420px"'), false);
  assert.ok(alertSel.includes('overflowWrap: "anywhere"'));

  const surface = readRel("components/alerts/AlertSelectionSurfaceSection.jsx");
  assert.equal(surface.includes('style={{ flex: 1, width: "100%" }}'), false, "Bulk flex children must use minWidth: 0 instead of width: 100%");
  assert.equal(surface.includes('minWidth: "260px"'), false, "unmapped_pl_category select must not enforce fixed 260px minWidth");
  assert.ok(surface.includes('width: "min(280px, 100%)"'));

  const nonAdmin = readRel("components/NonAdminAlertListView.jsx");
  assert.equal(nonAdmin.includes('maxWidth: "320px"'), false, "NonAdmin notes pills must clamp to 100%");
  assert.ok(nonAdmin.includes('maxWidth: "min(320px, 100%)"'));
  assert.equal(nonAdmin.includes('minWidth: "200px"'), false, "unmapped_pl_category select must not enforce fixed 200px minWidth");
  assert.equal(
    /className="triage-btn pma-alert-card"/.test(nonAdmin),
    false,
    "Small inline action buttons in NonAdminAlertListView must not carry pma-alert-card"
  );

  const payeeCard = readRel("components/alerts/UnlinkedCommissionPayeeCard.jsx");
  assert.equal(payeeCard.includes('minWidth: "220px"'), false);
  assert.equal(payeeCard.includes('minWidth: "180px"'), false);
  assert.ok(payeeCard.includes('width: "min(260px, 100%)"'));

  const closedMonth = readRel("components/alerts/ClosedMonthDateChangeAlertCard.jsx");
  assert.match(closedMonth, /justifyContent:\s*["']space-between["'],\s*flexWrap:\s*["']wrap["']/);

  const crmCorr = readRel("components/CrmDataCorrectionAlertCard.jsx");
  assert.ok(crmCorr.includes("minmax(min(210px, 100%), 1fr)"));

  const quickActions = readRel("components/alerts/ProactiveJobQuickActions.jsx");
  assert.ok(quickActions.includes('width: "min(180px, 100%)"'));
});

test("Cat265.6: ToastHost portals to document.body, anchors via visualViewport, and guards against WebKit shrink drift", () => {
  const hostSrc = readRel("components/ToastHost.jsx");
  assert.match(hostSrc, /createPortal\(toastHostNode,\s*document\.body\)/);
  assert.match(hostSrc, /top:\s*`\$\{mobileViewport\.offsetTop\}px`/);
  assert.match(hostSrc, /height:\s*`\$\{mobileViewport\.height\}px`/);
  assert.match(hostSrc, /bottom:\s*["']auto["']/);
  assert.match(hostSrc, /justifyContent:\s*["']flex-end["']/);
  assert.match(hostSrc, /mobileViewport\.isKeyboardOpen/);
  assert.equal(hostSrc.includes("keyboardInset"), false, "Must not compute unguarded keyboardInset from innerHeight delta");
  assert.match(hostSrc, /new ResizeObserver\(/);
  assert.match(hostSrc, /pointerEvents:\s*["']none["']/);

  const appSrc = readRel("pages/_app.jsx");
  assert.equal(
    /html\s*\{\s*overflow-y:\s*auto;\s*overflow-x:\s*clip;\s*\}/.test(appSrc),
    false,
    "pages/_app.jsx must not pair overflow-y: auto with overflow-x: clip on html"
  );

  const mvvSrc = readRel("hooks/useMobileVisualViewport.js");
  assert.match(mvvSrc, /vv\.scale/);
});
