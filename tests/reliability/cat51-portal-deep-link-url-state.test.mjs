import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const {
  normalizePortalViewSlug,
  parseMonthLabelToYm,
  formatMonthParam,
  findMonthIndexByParam,
  formatFyParam,
  findFyIndexByParam,
  findYearNumberByParam,
  parseBoolParam,
  matchCaseInsensitiveOption,
  buildPortalViewSwitchUrl,
  sanitizeAuthReturnTo,
  VIEW_ALLOWED_PARAM_KEYS,
} = await import("../../utils/portalUrlState.js");

const appRoot = path.resolve(process.cwd());

function readRel(relPath) {
  return fs.readFileSync(path.join(appRoot, relPath), "utf8");
}

test("Cat51.1: normalizePortalViewSlug resolves all canonical views and aliases", () => {
  assert.equal(normalizePortalViewSlug(""), "month");
  assert.equal(normalizePortalViewSlug(null), "month");
  assert.equal(normalizePortalViewSlug("home"), "month");
  assert.equal(normalizePortalViewSlug("month"), "month");

  assert.equal(normalizePortalViewSlug("fy"), "dashboard");
  assert.equal(normalizePortalViewSlug("financialYear"), "dashboard");
  assert.equal(normalizePortalViewSlug("dashboard"), "dashboard");

  assert.equal(normalizePortalViewSlug("ytd"), "ytd");

  assert.equal(normalizePortalViewSlug("breakdown"), "perfBreakdown");
  assert.equal(normalizePortalViewSlug("perf-breakdown"), "perfBreakdown");
  assert.equal(normalizePortalViewSlug("performancebreakdown"), "perfBreakdown");

  assert.equal(normalizePortalViewSlug("cashflow"), "cash");
  assert.equal(normalizePortalViewSlug("forecast"), "cash");
  assert.equal(normalizePortalViewSlug("cash-breakdown"), "cashBreakdown");
  assert.equal(normalizePortalViewSlug("cashbreakdowns"), "cashBreakdown");

  assert.equal(normalizePortalViewSlug("jobs"), "jobs");
  assert.equal(normalizePortalViewSlug("invoices"), "invoices");
  assert.equal(normalizePortalViewSlug("invoice"), "invoices");
  assert.equal(normalizePortalViewSlug("contractors"), "contractors");
  assert.equal(normalizePortalViewSlug("outgoings"), "expenses");
  assert.equal(normalizePortalViewSlug("expenses"), "expenses");
  assert.equal(normalizePortalViewSlug("dividends"), "dividends");
  assert.equal(normalizePortalViewSlug("salaries"), "salaries");
  assert.equal(normalizePortalViewSlug("nb-to-find"), "nbtofind");
  assert.equal(normalizePortalViewSlug("nbtofind"), "nbtofind");

  assert.equal(normalizePortalViewSlug("budget-overview"), "viewBudget");
  assert.equal(normalizePortalViewSlug("budgetOverview"), "viewBudget");
  assert.equal(normalizePortalViewSlug("viewbudget"), "viewBudget");

  assert.equal(normalizePortalViewSlug("budget-variance"), "budgetVariance");
  assert.equal(normalizePortalViewSlug("budgetvariance"), "budgetVariance");

  assert.equal(normalizePortalViewSlug("scenario"), "scenarios");
  assert.equal(normalizePortalViewSlug("scenarioplanning"), "scenarios");
  assert.equal(normalizePortalViewSlug("scenarios"), "scenarios");

  assert.equal(normalizePortalViewSlug("bookings-pipeline"), "leadSourceAnalysis");
  assert.equal(normalizePortalViewSlug("lead-source-analysis"), "leadSourceAnalysis");
  assert.equal(normalizePortalViewSlug("leadsourceanalysis"), "leadSourceAnalysis");
});

test("Cat51.2: parseMonthLabelToYm, formatMonthParam, and findMonthIndexByParam handle formats and fallback labels", () => {
  assert.equal(parseMonthLabelToYm("Mar 26"), "2026-03");
  assert.equal(parseMonthLabelToYm("Mar-26"), "2026-03");
  assert.equal(parseMonthLabelToYm("March 2026"), "2026-03");
  assert.equal(parseMonthLabelToYm("2026-3"), "2026-03");
  assert.equal(parseMonthLabelToYm("2026-03"), "2026-03");
  assert.equal(parseMonthLabelToYm("Mar/26"), "2026-03");
  assert.equal(parseMonthLabelToYm("not-a-month"), "");
  assert.equal(parseMonthLabelToYm("2026-13"), "");

  const months = ["Apr 25", "May 25", "Jun 25", "Jul 25", "Mar 26"];
  assert.equal(formatMonthParam(months, 0), "2025-04");
  assert.equal(formatMonthParam(months, 4), "2026-03");
  assert.equal(findMonthIndexByParam(months, "2026-03"), 4);
  assert.equal(findMonthIndexByParam(months, "Mar-26"), 4);
  assert.equal(findMonthIndexByParam(months, "March 2026"), 4);
  assert.equal(findMonthIndexByParam(months, "m2"), 1);
  assert.equal(findMonthIndexByParam(months, "2027-01"), -1);

  const fallbackMonths = ["Month 1", "Month 2", "Month 3", "Month 4"];
  assert.equal(formatMonthParam(fallbackMonths, 3), "m4");
  assert.equal(findMonthIndexByParam(fallbackMonths, "m4"), 3);
  assert.equal(findMonthIndexByParam(fallbackMonths, "Month 2"), 1);
  assert.equal(findMonthIndexByParam(fallbackMonths, "m99"), -1);
});

test("Cat51.3: formatFyParam, findFyIndexByParam, and findYearNumberByParam resolve FY labels safely across rollovers", () => {
  assert.equal(formatFyParam("FY 26 Total"), "FY26");
  assert.equal(formatFyParam("FY 25/26"), "FY25/26");
  assert.equal(formatFyParam("Year 0"), "Year0");
  assert.equal(formatFyParam(""), "");

  const labels = ["Year 0", "FY25", "FY26", "FY27"];
  assert.equal(findFyIndexByParam(labels, "FY26"), 2);
  assert.equal(findFyIndexByParam(labels, "fy2026"), 2);
  assert.equal(findFyIndexByParam(labels, "26"), 2);
  assert.equal(findFyIndexByParam(labels, "2026"), 2);
  assert.equal(findFyIndexByParam(labels, "Year0"), 0);
  assert.equal(findFyIndexByParam(labels, "FY99"), -1);

  const slashLabels = ["FY 24/25", "FY 25/26"];
  assert.equal(findFyIndexByParam(slashLabels, "FY25/26"), 1);
  assert.equal(findFyIndexByParam(slashLabels, "fy25-26"), 1);

  const yearMap = { 1: "FY25", 2: "FY26", 3: "FY27" };
  assert.equal(findYearNumberByParam(yearMap, "FY26"), 2);
  assert.equal(findYearNumberByParam(yearMap, "2027"), 3);
  assert.equal(findYearNumberByParam(yearMap, "year1"), 1);
  assert.equal(findYearNumberByParam(yearMap, "y3"), 3);
  assert.equal(findYearNumberByParam(yearMap, "FY99"), null);

  assert.equal(parseBoolParam("1"), true);
  assert.equal(parseBoolParam("true"), true);
  assert.equal(parseBoolParam("yes"), true);
  assert.equal(parseBoolParam("open"), true);
  assert.equal(parseBoolParam("0"), false);
  assert.equal(matchCaseInsensitiveOption("YTD", ["month", "ytd", "fy"]), "ytd");
  assert.equal(matchCaseInsensitiveOption("invalid", ["month", "ytd", "fy"]), "");
});

test("Cat51.4: buildPortalViewSwitchUrl strips stale view params while keeping client/noteId/preview", () => {
  const switched = buildPortalViewSwitchUrl(
    "/pulse",
    "?client=Acme&noteId=n1&preview=setup&view=budgetVariance&mode=month&fy=FY26&month=2026-03",
    "viewBudget"
  );
  assert.equal(switched, "/pulse?client=Acme&noteId=n1&preview=setup&view=viewBudget");

  const homeSwitch = buildPortalViewSwitchUrl(
    "/pulse",
    "?client=Acme&view=jobs&filter=confirmed&page=3",
    "month"
  );
  assert.equal(homeSwitch, "/pulse?client=Acme");

  const preserved = buildPortalViewSwitchUrl(
    "/pulse",
    "?view=budgetVariance&mode=month&fy=FY26&month=2026-03",
    "budgetVariance",
    { stripViewParams: false }
  );
  assert.equal(preserved, "/pulse?view=budgetVariance&mode=month&fy=FY26&month=2026-03");
});

test("Cat51.5: sanitizeAuthReturnTo strictly prevents open redirects and strips transient auth query params", () => {
  assert.equal(
    sanitizeAuthReturnTo("/pulse?view=budget-variance&mode=month&fy=FY26&month=2026-03"),
    "/pulse?view=budget-variance&mode=month&fy=FY26&month=2026-03"
  );
  assert.equal(
    sanitizeAuthReturnTo("/pulse?client=Acme&view=viewBudget&fy=FY27"),
    "/pulse?client=Acme&view=viewBudget&fy=FY27"
  );
  assert.equal(
    sanitizeAuthReturnTo("/portal?view=ytd&fy=FY26"),
    "/pulse?view=ytd&fy=FY26"
  );
  assert.equal(
    sanitizeAuthReturnTo("/pma?nav=setup&client=Acme", { allowPma: true }),
    "/pma?nav=setup&client=Acme"
  );
  assert.equal(
    sanitizeAuthReturnTo("/pma?nav=setup&client=Acme", { allowPma: false }),
    ""
  );
  assert.equal(
    sanitizeAuthReturnTo("/pma/alerts?client=Acme", { allowPma: false }),
    ""
  );
  assert.equal(
    sanitizeAuthReturnTo("/pulse?view=viewBudget&fy=FY27&auth_error=denied&email=a@b.com&provider=Google&code=123&state=abc"),
    "/pulse?view=viewBudget&fy=FY27"
  );

  // Open redirect & injection vectors fail closed
  for (const bad of [
    "https://evil.com/pulse",
    "http://evil.com/pulse",
    "//evil.com/pulse",
    "/\\evil.com/pulse",
    "javascript:alert(1)",
    "/pulse\r\nX-Injected: 1",
    "/other-route?view=budgetVariance",
    `/pulse?q=${"a".repeat(1030)}`,
    "",
    null,
  ]) {
    assert.equal(sanitizeAuthReturnTo(bad, { allowPma: true }), "", `Expected rejection for: ${String(bad)}`);
  }
});

test("Cat51.6: OAuth entry/callback routes and all 14 portal view components wire URL deep-link contracts", () => {
  const authGate = readRel("components/AuthGateView.jsx");
  assert.ok(authGate.includes("sanitizeAuthReturnTo"), "AuthGateView must use sanitizeAuthReturnTo");
  assert.ok(authGate.includes("buildOauthStartUrl"), "AuthGateView must preserve return URL on SSO start");

  for (const oauthStart of ["pages/api/auth/oauth/google.js", "pages/api/auth/oauth/microsoft.js"]) {
    const src = readRel(oauthStart);
    assert.ok(src.includes("sanitizeAuthReturnTo"), `${oauthStart} must sanitize next param`);
    assert.ok(src.includes("createSignedOAuthState"), `${oauthStart} must encrypt returnTo inside signed state`);
  }

  for (const oauthCb of ["pages/api/auth/oauth/google/callback.js", "pages/api/auth/oauth/microsoft/callback.js"]) {
    const src = readRel(oauthCb);
    assert.ok(src.includes("sanitizeAuthReturnTo"), `${oauthCb} must sanitize statePayload.returnTo`);
    assert.ok(src.includes("allowPma: !isPulseOnly"), `${oauthCb} must block PMA returnTo for Pulse-only users`);
  }

  const portalViews = [
    "components/portal/MonthView.jsx",
    "components/portal/PerformanceFYView.jsx",
    "components/portal/PerformanceYTDView.jsx",
    "components/portal/PerformanceBreakdownView.jsx",
    "components/portal/CashflowView.jsx",
    "components/portal/CashflowBreakdownView.jsx",
    "components/portal/PortalJobsView.jsx",
    "components/portal/PortalInvoicesView.jsx",
    "components/portal/PortalDirectCostsView.jsx",
    "components/portal/PortalOutgoingsView.jsx",
    "components/portal/PortalSalariesView.jsx",
    "components/portal/PortalCommissionsView.jsx",
    "components/portal/PortalNBToFindView.jsx",
    "components/portal/BudgetView.jsx",
    "components/portal/BudgetVarianceView.jsx",
    "components/portal/ScenariosView.jsx",
    "components/portal/LeadSourceAnalysisView.jsx",
    "components/portal/PortalHelpCentreView.jsx",
  ];
  for (const viewRel of portalViews) {
    const src = viewRel === "components/portal/BudgetView.jsx"
      ? readRel(viewRel) + "\n" + readRel("components/BudgetView.jsx")
      : readRel(viewRel);
    assert.ok(src.includes("readPortalSearchParams"), `${viewRel} must import and call readPortalSearchParams`);
    assert.ok(src.includes("syncPortalViewParams"), `${viewRel} must import and call syncPortalViewParams`);
    assert.ok(src.includes("usePortalPopstateTick"), `${viewRel} must import and call usePortalPopstateTick`);
  }

  // Ensure all 21 portal view slugs exist in VIEW_ALLOWED_PARAM_KEYS
  assert.equal(Object.keys(VIEW_ALLOWED_PARAM_KEYS).length, 21);

  // Ensure PortalOutgoingsView and PortalNBToFindView do not unconditionally overwrite selectedYear via useEffect
  const outgoingsSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.ok(!outgoingsSrc.includes("setSelectedYear(outgoingsData.currentYear)"), "PortalOutgoingsView must not overwrite selectedYear in useEffect");
  const nbSrc = readRel("components/portal/PortalNBToFindView.jsx");
  assert.ok(!nbSrc.includes("setSelectedYear(nbData.currentYear)"), "PortalNBToFindView must not overwrite selectedYear in useEffect");
});
