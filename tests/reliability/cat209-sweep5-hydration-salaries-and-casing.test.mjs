import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { formatAccountingToolDisplay } from "../../utils/helpers.js";
import { computePerformanceFyKpis } from "../../utils/performanceKpisHelper.js";
import {
  buildPayrollOverrideSignature,
  computeStandingFutureSheetOverrideMap,
} from "../../utils/salariesPeriodUtils.js";
import { computeSalariesAndDividendsKpis } from "../../utils/portalKeyDataKpis.js";

const ROOT = process.cwd();

test("Cat209.1: pages/portal/index.jsx uses inline dynamic() imports for Next.js SWC loadableGenerated and syncs client cookie/storage", () => {
  const portalSrc = fs.readFileSync(path.join(ROOT, "pages/portal/index.jsx"), "utf8");
  const navSrc = fs.readFileSync(path.join(ROOT, "components/NavShell.jsx"), "utf8");

  // No dynamic(portalChunkLoaders.xxx) calls remain (which break SWC loadableGenerated & cause React #418)
  assert.equal(
    /dynamic\(\s*portalChunkLoaders\./.test(portalSrc),
    false,
    "All dynamic() calls in pages/portal/index.jsx must use inline () => import(...) literals"
  );

  // Confirm all dynamic() calls in pages/portal/index.jsx use inline () => import(...)
  const dynCalls = [...portalSrc.matchAll(/\bdynamic\(/g)];
  assert.ok(dynCalls.length >= 18, `Expected at least 18 dynamic() calls, found ${dynCalls.length}`);
  for (const m of dynCalls) {
    const snippet = portalSrc.slice(m.index, m.index + 80);
    assert.ok(
      /^dynamic\(\s*\(\s*\)\s*=>\s*import\(/.test(snippet),
      `Expected inline () => import(...) inside ${snippet.slice(0, 50)}`
    );
  }

  // Client storage hydration gate & cookie sync exist in pages/portal/index.jsx
  assert.ok(portalSrc.includes("const [clientStorageHydrated, setClientStorageHydrated] = useState(false);"));
  assert.ok(portalSrc.includes("readPendingStoredPortalClient("));
  assert.ok(portalSrc.includes("if (!clientStorageHydrated || !hasHomeFullyLoaded) return false;"));
  assert.ok(portalSrc.includes("deferInitialLoad={!isPrimaryViewReady && !router.query.noteId}"));
  assert.ok(
    portalSrc.includes("document.cookie = `pulse_portal_client=${encodeURIComponent(parsed.clientName)}"),
    "Restoring client from localStorage must sync pulse_portal_client cookie"
  );

  // NavShell writes email-scoped localStorage keys alongside unscoped keys
  assert.ok(navSrc.includes('getScopedStorageKey("pulse_portal_client", user.email)'));
  assert.ok(navSrc.includes('getScopedStorageKey("pulse_portal_active_client_obj", user.email)'));
});

test("Cat209.2: formatAccountingToolDisplay fixes QuickBooks casing without altering stored enum values, and UI uses sentence case", () => {
  assert.equal(formatAccountingToolDisplay("Quickbooks"), "QuickBooks");
  assert.equal(formatAccountingToolDisplay("quickbooks"), "QuickBooks");
  assert.equal(formatAccountingToolDisplay("Xero"), "Xero");
  assert.equal(formatAccountingToolDisplay("None"), "None");
  assert.equal(formatAccountingToolDisplay(""), "None");
  assert.equal(formatAccountingToolDisplay("", "Unknown"), "Unknown");

  // Stored enum options remain verbatim "Quickbooks"
  const settingsSrc = fs.readFileSync(path.join(ROOT, "components/ClientSettingsView.jsx"), "utf8");
  assert.ok(settingsSrc.includes('const ACCOUNTING_TOOL_OPTIONS = ["None", "Xero", "Quickbooks", "FreeAgent", "Sage"];'));

  // IntegrationsView sentence case checks
  const intSrc = fs.readFileSync(path.join(ROOT, "components/IntegrationsView.jsx"), "utf8");
  for (const forbidden of [
    '"Verify All Active"',
    '"Refresh All"',
    '"✓ All Active Tokens Healthy"',
    'Central Advisor Xero Account',
    'Jump to Client:',
    'Active Client\n',
    'Disconnect & Revoke',
    'Connected (Auto-refreshes)',
    'No {category} Tool Configured',
  ]) {
    assert.equal(intSrc.includes(forbidden), false, `Found Title Case string in IntegrationsView.jsx: ${forbidden}`);
  }
  assert.ok(intSrc.includes('"Verify all active"'));
  assert.ok(intSrc.includes('"Refresh all"'));
  assert.ok(intSrc.includes("Central advisor Xero account"));
  assert.ok(intSrc.includes("Disconnect & revoke"));
  assert.ok(intSrc.includes("Connected (auto-refreshes)"));
  assert.ok(intSrc.includes("No {category === \"CRM\" ? \"CRM\" : category.toLowerCase()} tool configured"));

  // ToolsViewSurfaceSection sentence case checks
  const toolsSrc = fs.readFileSync(path.join(ROOT, "components/eom/ToolsViewSurfaceSection.jsx"), "utf8");
  for (const forbidden of [
    "Enter Cash Balance →",
    "Reconcile Cashflow →",
    "Push Outgoings →",
    "Create Backup",
    "targetLabel} Actual",
  ]) {
    assert.equal(toolsSrc.includes(forbidden), false, `Found Title Case string in ToolsViewSurfaceSection.jsx: ${forbidden}`);
  }
  assert.ok(toolsSrc.includes("Enter cash balance →"));
  assert.ok(toolsSrc.includes("Reconcile cashflow →"));
  assert.ok(toolsSrc.includes("Push outgoings →"));
  assert.ok(toolsSrc.includes("Create backup"));
  assert.ok(toolsSrc.includes("targetLabel} actual"));

  // HomeView / SetupView / ClientSettingsTabsSection apply formatAccountingToolDisplay
  assert.ok(fs.readFileSync(path.join(ROOT, "components/HomeView.jsx"), "utf8").includes("formatAccountingToolDisplay(accTool)"));
  assert.ok(fs.readFileSync(path.join(ROOT, "components/SetupView.jsx"), "utf8").includes("formatAccountingToolDisplay(client.accountingTool"));
  assert.ok(
    fs.readFileSync(path.join(ROOT, "components/setup/ClientSettingsTabsSection.jsx"), "utf8").includes(
      "formatAccountingToolDisplay(opt, opt)"
    )
  );
  assert.ok(
    fs.readFileSync(path.join(ROOT, "services/setupService.js"), "utf8").includes(
      "name: formatToolDisplayName(toolName) || toolName,"
    )
  );
});

test("Cat209.3: computePerformanceFyKpis pluralises 'months' against monthCount (1 of 12 months, 1 of 1 month)", () => {
  const buildYear = (months, statuses) => ({
    id: "year1",
    yearIndex: 1,
    fyLabel: "FY27",
    headerMonths: months,
    monthStatuses: statuses,
    statusValues: statuses,
    nbToFindMeta: { mode: "manual", usesTargets: false, hasActiveTargets: false },
    rows: [
      { label: "Total revenue", monthlyValues: months.map((_, i) => (i === 0 ? "£10,000" : "£0")), monthlyMath: months.map((_, i) => (i === 0 ? 10000 : 0)), totalVal: "£10,000", totalMath: 10000 },
      { label: "Total cost of sales", monthlyValues: months.map(() => "£4,000"), monthlyMath: months.map(() => 4000), totalVal: `£${4000 * months.length}`, totalMath: 4000 * months.length },
      { label: "Gross profit", monthlyValues: months.map((_, i) => (i === 0 ? "£6,000" : "-£4,000")), monthlyMath: months.map((_, i) => (i === 0 ? 6000 : -4000)), totalVal: `£${6000 - 4000 * (months.length - 1)}`, totalMath: 6000 - 4000 * (months.length - 1) },
      { label: "Total overheads", monthlyValues: months.map(() => "£3,000"), monthlyMath: months.map(() => 3000), totalVal: `£${3000 * months.length}`, totalMath: 3000 * months.length },
      { label: "Operating profit", monthlyValues: months.map((_, i) => (i === 0 ? "£3,000" : "-£7,000")), monthlyMath: months.map((_, i) => (i === 0 ? 3000 : -7000)), totalVal: `£${3000 - 7000 * (months.length - 1)}`, totalMath: 3000 - 7000 * (months.length - 1) },
    ],
  });

  const twelveMonths = [
    "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27", "Apr 27",
    "May 27", "Jun 27", "Jul 27", "Aug 27", "Sep 27", "Oct 27",
  ];
  const statuses12 = twelveMonths.map((_, i) => (i === 0 ? "Actual" : "Forecast"));
  const res12 = computePerformanceFyKpis({
    years: [buildYear(twelveMonths, statuses12)],
    activeYearIdx: 0,
    now: new Date(2026, 11, 25),
  });
  assert.equal(res12?.mode, "fy_ytd_option1");
  assert.ok(
    res12.contextNote.includes("1 of 12 months through Nov 26"),
    `Expected '1 of 12 months through Nov 26', got: ${res12?.contextNote}`
  );

  const res1 = computePerformanceFyKpis({
    years: [buildYear(["Nov 26"], ["Actual"])],
    activeYearIdx: 0,
    now: new Date(2026, 11, 25),
  });
  if (res1?.mode === "fy_ytd_option1") {
    assert.ok(
      res1.contextNote.includes("1 of 1 month through Nov 26"),
      `Expected '1 of 1 month through Nov 26', got: ${res1?.contextNote}`
    );
  }
});

test("Cat209.4: SalariesMonthlyMatrix footer subtracts profitShareRelease so Total net staff cost matches Key Data KPIs", () => {
  const matrixSrc = fs.readFileSync(path.join(ROOT, "components/salaries/SalariesMonthlyMatrix.jsx"), "utf8");
  assert.ok(
    matrixSrc.includes("total: del + nonDel - psRel,"),
    "SalariesMonthlyMatrix total must subtract profitShareRelease (psRel)"
  );

  const modalsSrc = fs.readFileSync(path.join(ROOT, "components/salaries/SalariesPayrollModals.jsx"), "utf8");
  assert.ok(
    modalsSrc.includes("Net staff cost (after profit share release):"),
    "Month payroll summary modal should show net staff cost after profit share release"
  );

  // Verify Thrive-like numbers reconcile between footer formula and computeSalariesAndDividendsKpis
  const del = 381251.84;
  const nonDel = 73281.19;
  const psRel = 9713.41;
  const footerTotal = del + nonDel - psRel;
  assert.equal(Math.round(footerTotal * 100) / 100, 444819.62);

  const kpis = computeSalariesAndDividendsKpis({
    employees: [{ name: "Alice", fteSalaryNum: 50000, fte: "1", deliveryPct: "100%", startDate: "2025-01-01" }],
    outgoingsMeta: {
      salariesDel: [[del - psRel, ...Array(11).fill(0)]],
      salariesNonDel: [[nonDel, ...Array(11).fill(0)]],
    },
    dividends: [{ name: "Div", deliveryPct: "0%", allocations: { 1: ["£72,000", ...Array(11).fill("£0")] } }],
    monthYms: { 1: ["2026-11", "2026-12", "2027-01", "2027-02", "2027-03", "2027-04", "2027-05", "2027-06", "2027-07", "2027-08", "2027-09", "2027-10"] },
    headers: { 1: ["Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27", "Apr 27", "May 27", "Jun 27", "Jul 27", "Aug 27", "Sep 27", "Oct 27"] },
    selectedYear: 1,
    fyLabel: "FY27",
    todayYmd: "2026-12-25",
  });
  assert.equal(kpis.selectedFy.salariesTotal, Math.round(footerTotal * 100) / 100);
  assert.equal(kpis.selectedFy.total, Math.round((footerTotal + 72000) * 100) / 100);
});

test("Cat209.5: computeStandingFutureSheetOverrideMap reclassifies EoR standing overrides without masking real actuals", () => {
  const months = [
    "2026-10", "2026-11", "2026-12",
    "2027-01", "2027-02", "2027-03", "2027-04",
  ];
  const eorSig = buildPayrollOverrideSignature([2750, 0, 0, 0, 0, 0, 0]);
  const ukSigNov = buildPayrollOverrideSignature([3000, 120, 280, 0, 90, 60, 350]);
  const ukSigDec = buildPayrollOverrideSignature([3100, 125, 290, 0, 93, 62, 370]);

  // Scenario A: Rhys EoR has flat £2,750 across Oct 26..Apr 27; UK staff only entered through Nov 26
  const sigsA = new Map([
    ["rhys", new Map(months.map((ym) => [ym, eorSig]))],
    ["alice", new Map([["2026-10", ukSigNov], ["2026-11", ukSigNov]])],
  ]);
  const inferredA = computeStandingFutureSheetOverrideMap({
    employeeOverrideSigsByYm: sigsA,
    allIsoMonths: months,
    currentCalendarYm: "2026-12",
  });
  // Historical months (< 2026-12) remain actuals
  assert.equal(inferredA.has("rhys::2026-10"), false);
  assert.equal(inferredA.has("rhys::2026-11"), false);
  // Current/future months (>= 2026-12) are inferred forecast overrides
  for (const ym of ["2026-12", "2027-01", "2027-02", "2027-03", "2027-04"]) {
    assert.equal(inferredA.has(`rhys::${ym}`), true, `Expected rhys::${ym} to be inferred forecast override`);
  }

  // Scenario B: Once UK payroll actuals are imported for Dec 26, Dec 26 flips back to real actuals (incl. Rhys)
  const sigsB = new Map([
    ["rhys", new Map(months.map((ym) => [ym, eorSig]))],
    ["alice", new Map([["2026-10", ukSigNov], ["2026-11", ukSigNov], ["2026-12", ukSigDec]])],
  ]);
  const inferredB = computeStandingFutureSheetOverrideMap({
    employeeOverrideSigsByYm: sigsB,
    allIsoMonths: months,
    currentCalendarYm: "2026-12",
  });
  assert.equal(inferredB.has("rhys::2026-12"), false, "Importing UK payroll for Dec 26 must flip Rhys back to actual");
  assert.equal(inferredB.has("alice::2026-12"), false);
  assert.equal(inferredB.has("rhys::2027-01"), true, "Unreconciled Jan 27 remains forecast override");

  // Scenario C: Single-month future actual (like Cat6.8) is NEVER reclassified
  const sigsC = new Map([
    ["alice", new Map([["2027-02", ukSigDec]])],
  ]);
  const inferredC = computeStandingFutureSheetOverrideMap({
    employeeOverrideSigsByYm: sigsC,
    allIsoMonths: months,
    currentCalendarYm: "2026-12",
  });
  assert.equal(inferredC.size, 0, "Single-month future actual must never be reclassified");

  // Scenario D: Historical partial actual month (< currentCalendarYm) is NEVER reclassified
  const sigsD = new Map([
    ["bob", new Map([["2026-10", eorSig], ["2026-11", eorSig]])],
  ]);
  const inferredD = computeStandingFutureSheetOverrideMap({
    employeeOverrideSigsByYm: sigsD,
    allIsoMonths: months,
    currentCalendarYm: "2026-12",
  });
  assert.equal(inferredD.size, 0, "Historical months strictly before currentCalendarYm must never be reclassified");

  // Scenario E: Copy month from Nov 26 -> Dec 26 copies identical UK sigs for Nov & Dec (not Jan 27)
  const sigsE = new Map([
    ["rhys", new Map(months.map((ym) => [ym, eorSig]))],
    ["alice", new Map([["2026-11", ukSigNov], ["2026-12", ukSigNov]])],
  ]);
  const inferredE = computeStandingFutureSheetOverrideMap({
    employeeOverrideSigsByYm: sigsE,
    allIsoMonths: months,
    currentCalendarYm: "2026-12",
  });
  assert.equal(inferredE.has("rhys::2026-12"), false, "Copy month into Dec 26 must keep Dec 26 as actuals");
  assert.equal(inferredE.has("alice::2026-12"), false);
  assert.equal(inferredE.has("rhys::2027-01"), true);
});

test("Cat209.6: v3.095 polish deduplicates Portal Salaries fetch, formats psInput/eaOpeningInput to 2dp, and polishes IntegrationsView copy", () => {
  const salViewSrc = fs.readFileSync(path.join(ROOT, "components/portal/PortalSalariesView.jsx"), "utf8");
  assert.ok(
    salViewSrc.includes("!onRefreshMatrix &&\n      (salariesViewMode === \"monthly\" || salariesViewMode === \"breakdown\")"),
    "PortalSalariesView must skip standalone fetchMonthlyMatrix when parent passes onRefreshMatrix"
  );

  const portalSrc = fs.readFileSync(path.join(ROOT, "pages/portal/index.jsx"), "utf8");
  for (const refName of [
    "inFlightKeyDataClientIdRef.current !== cid",
    "inFlightCashClientIdRef.current !== cid",
    "inFlightInvoicesClientIdRef.current !== cid",
    "inFlightDirectCostsClientIdRef.current !== cid",
    "inFlightBudgetClientIdRef.current !== cid",
    "inFlightSalariesMatrixClientIdRef.current !== cid",
    "inFlightNbDetailClientIdRef.current !== cid",
    "inFlightLeadSourceClientIdRef.current !== cid",
  ]) {
    assert.ok(portalSrc.includes(refName), `Track B preloader must guard against in-flight ${refName}`);
  }

  const modalsSrc = fs.readFileSync(path.join(ROOT, "components/salaries/SalariesPayrollModals.jsx"), "utf8");
  assert.ok(
    modalsSrc.includes("(Math.round(relSeed * 100) / 100).toFixed(2)"),
    "psInput releasedInMonth seed must be formatted to 2dp"
  );
  assert.ok(
    modalsSrc.includes("(Math.round(sugSeed * 100) / 100).toFixed(2)"),
    "psInput suggestedReleaseAmount seed must be formatted to 2dp"
  );
  assert.ok(
    modalsSrc.includes("(Math.round(Number(eaConfig.openingBalance) * 100) / 100).toFixed(2)"),
    "eaOpeningInput seed must be formatted to 2dp"
  );

  const intSrc = fs.readFileSync(path.join(ROOT, "components/IntegrationsView.jsx"), "utf8");
  assert.equal(intSrc.includes('accountLabel: "Organization"'), false, "Use UK spelling Organisation");
  assert.ok(intSrc.includes('accountLabel: "Organisation"'));
  assert.equal(intSrc.includes("automated {category.toLowerCase()} connection"), false, "Use categoryProseLabel to keep CRM uppercase");
  assert.ok(intSrc.includes('const categoryProseLabel = category === "CRM" ? "CRM" : category.toLowerCase();'));
  assert.ok(intSrc.includes("automated {categoryProseLabel} connection"));
  assert.ok(
    intSrc.includes('style={{ color: "#94a3b8", textTransform: "none", letterSpacing: "normal" }}>({formatAccountingToolDisplay('),
    "Accounting tool eyebrow parenthetical must preserve brand casing"
  );
  assert.ok(
    intSrc.includes('<span>CRM tool</span>\n                      <span style={{ color: "#94a3b8", textTransform: "none", letterSpacing: "normal" }}>'),
    "CRM tool eyebrow parenthetical must preserve brand casing"
  );
});
