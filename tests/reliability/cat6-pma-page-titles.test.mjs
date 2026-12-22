import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();

const {
  getPmaPageTitle,
  pickInitialPmaQuery,
  VALID_PMA_EOM_SUBVIEWS,
} = await import("../../utils/pmaPageTitle.js");

test("getPmaPageTitle resolves auth gate, Pulse-only redirect, and core PMA views", () => {
  assert.equal(getPmaPageTitle({ isAuthenticated: false, activeNav: "expenses" }), "PMA - Sign in");
  assert.equal(
    getPmaPageTitle({ isAuthenticated: true, isPulseOnly: true, singleAssignedName: "Acme Ltd" }),
    "Pulse - Acme Ltd"
  );
  assert.equal(
    getPmaPageTitle({ isAuthenticated: true, isPulseOnly: true, singleAssignedName: "" }),
    "Pulse"
  );

  assert.equal(getPmaPageTitle({ activeNav: "home" }), "PMA - Home");
  assert.equal(getPmaPageTitle({ activeNav: "alerts", screen: "clientSelection" }), "PMA - Alerts");
  assert.equal(getPmaPageTitle({ activeNav: "alerts", screen: "alertSelection" }), "PMA - Alerts");
  assert.equal(getPmaPageTitle({ activeNav: "alerts", screen: "triageAnalysis" }), "PMA - Alerts");
  assert.equal(getPmaPageTitle({ activeNav: "alerts", screen: "ignoredAlerts", isAdmin: true }), "PMA - Ignored alerts");
  assert.equal(getPmaPageTitle({ activeNav: "alerts", screen: "ignoredAlerts", isAdmin: false }), "PMA - Alerts");
  assert.equal(getPmaPageTitle({ activeNav: "tasks" }), "PMA - Tasks");
  assert.equal(getPmaPageTitle({ activeNav: "notes" }), "PMA - Client notes");
  assert.equal(getPmaPageTitle({ activeNav: "integrations" }), "PMA - Integrations");
  assert.equal(getPmaPageTitle({ activeNav: "setup", setupEditingProcess: false, isAdmin: true }), "PMA - Setup");
  assert.equal(getPmaPageTitle({ activeNav: "setup", setupEditingProcess: true, isAdmin: true }), "PMA - Edit setup process");
  assert.equal(getPmaPageTitle({ activeNav: "setup", setupEditingProcess: true, isAdmin: false }), "PMA - Setup");
  assert.equal(getPmaPageTitle({ activeNav: "activity" }), "PMA - Activity");
  assert.equal(getPmaPageTitle({ activeNav: "appLog" }), "PMA - Activity");
  assert.equal(getPmaPageTitle({ activeNav: "settings" }), "PMA - Settings");
  assert.equal(getPmaPageTitle({ activeNav: "crosscheck", isAdmin: true }), "PMA - Cross-check");
  assert.equal(getPmaPageTitle({ activeNav: "crosscheck", isAdmin: false }), "PMA - Home");
  assert.equal(getPmaPageTitle({ activeNav: "clientTasks", isAdmin: true }), "PMA - Client-specific tasks");
  assert.equal(getPmaPageTitle({ activeNav: "clientTasks", isAdmin: false }), "PMA - Home");
  assert.equal(getPmaPageTitle({ activeNav: "db", isAdmin: true }), "PMA - DB");
  assert.equal(getPmaPageTitle({ activeNav: "db", isAdmin: false }), "PMA - Home");
});

test("getPmaPageTitle resolves Data screens, Views tabs, and EoM sub-views", () => {
  assert.equal(getPmaPageTitle({ activeNav: "jobs" }), "PMA - Jobs");
  assert.equal(getPmaPageTitle({ activeNav: "outgoings" }), "PMA - Contractors");
  assert.equal(getPmaPageTitle({ activeNav: "passthrough", isPassThroughFallbackToContractors: false }), "PMA - Pass-through costs");
  assert.equal(getPmaPageTitle({ activeNav: "passthrough", isPassThroughFallbackToContractors: true }), "PMA - Contractors");
  assert.equal(getPmaPageTitle({ activeNav: "invoices" }), "PMA - Invoices");
  assert.equal(getPmaPageTitle({ activeNav: "retainers" }), "PMA - Jobs");
  assert.equal(getPmaPageTitle({ activeNav: "salaries" }), "PMA - Salaries");
  assert.equal(getPmaPageTitle({ activeNav: "expenses" }), "PMA - Expenses");
  assert.equal(getPmaPageTitle({ activeNav: "nbtofind" }), "PMA - New business to find");
  assert.equal(getPmaPageTitle({ activeNav: "budget" }), "PMA - Budget");
  assert.equal(getPmaPageTitle({ activeNav: "cash" }), "PMA - Cash");
  assert.equal(getPmaPageTitle({ activeNav: "taxes" }), "PMA - Taxes");
  assert.equal(getPmaPageTitle({ activeNav: "vat" }), "PMA - Taxes");
  assert.equal(getPmaPageTitle({ activeNav: "year0" }), "PMA - Year 0");

  assert.equal(getPmaPageTitle({ activeNav: "views", activeViewTab: "fyPerformance" }), "PMA - FY performance");
  assert.equal(getPmaPageTitle({ activeNav: "views", activeViewTab: "cashflow" }), "PMA - Cashflow forecast");
  assert.equal(getPmaPageTitle({ activeNav: "views", activeViewTab: "contractors" }), "PMA - Contractors");
  assert.equal(getPmaPageTitle({ activeNav: "views", activeViewTab: "expenses" }), "PMA - Expenses");
  assert.equal(getPmaPageTitle({ activeNav: "views", activeViewTab: "salaries" }), "PMA - Salaries");
  assert.equal(getPmaPageTitle({ activeNav: "views", activeViewTab: "dividends" }), "PMA - Dividends");
  assert.equal(getPmaPageTitle({ activeNav: "views", activeViewTab: "nbToFind" }), "PMA - New business to find");
  assert.equal(getPmaPageTitle({ activeNav: "views", activeViewTab: "scenarios" }), "PMA - Scenarios");
  assert.equal(getPmaPageTitle({ activeNav: "views", activeViewTab: "leadSourceAnalysis" }), "PMA - Bookings & pipeline");
  assert.equal(getPmaPageTitle({ activeNav: "views", activeViewTab: "budgetVariance" }), "PMA - Budget variance analysis");
  assert.equal(getPmaPageTitle({ activeNav: "views", activeViewTab: "budgetOverview" }), "PMA - Client views");

  assert.equal(getPmaPageTitle({ activeNav: "tools", eomSubView: "overview" }), "PMA - EoM");
  assert.equal(getPmaPageTitle({ activeNav: "tools", eomSubView: "payroll" }), "PMA - Payroll import");
  assert.equal(getPmaPageTitle({ activeNav: "tools", eomSubView: "time", isAdmin: true }), "PMA - Time import");
  assert.equal(getPmaPageTitle({ activeNav: "tools", eomSubView: "time", isAdmin: false }), "PMA - EoM");
  assert.equal(getPmaPageTitle({ activeNav: "tools", eomSubView: "cash" }), "PMA - Cash balances");
  assert.equal(getPmaPageTitle({ activeNav: "tools", eomSubView: "cashflow_recon" }), "PMA - Cashflow recon");
  assert.equal(getPmaPageTitle({ activeNav: "tools", eomSubView: "push_outgoings" }), "PMA - Push outgoings");
  assert.equal(getPmaPageTitle({ activeNav: "tools", eomSubView: "revenue_check" }), "PMA - Cross check");
  assert.equal(getPmaPageTitle({ activeNav: "tools", eomSubView: "reporting", isAdmin: true }), "PMA - Reporting");
  assert.equal(getPmaPageTitle({ activeNav: "tools", eomSubView: "reporting", isAdmin: false }), "PMA - EoM");
});

test("getPmaPageTitle handles prototype keys and unknown values safely", () => {
  for (const key of ["__proto__", "constructor", "toString", "valueOf", "unknown"]) {
    assert.equal(getPmaPageTitle({ activeNav: "views", activeViewTab: key }), "PMA - Client views");
    assert.equal(getPmaPageTitle({ activeNav: "tools", eomSubView: key, isAdmin: true }), "PMA - EoM");
    assert.equal(getPmaPageTitle({ activeNav: key }), "PMA - Pulse Management Area");
  }
  assert.equal(VALID_PMA_EOM_SUBVIEWS.has("cashflow_recon"), true);
  assert.equal(VALID_PMA_EOM_SUBVIEWS.has("__proto__"), false);
});

test("pickInitialPmaQuery safely extracts scalar string query params", () => {
  assert.deepEqual(
    pickInitialPmaQuery({
      nav: ["tools", "home"],
      subview: "cashflow_recon",
      tab: undefined,
      action: "edit-process",
      extra: "ignored",
    }),
    {
      nav: "tools",
      subview: "cashflow_recon",
      action: "edit-process",
    }
  );
  assert.deepEqual(pickInitialPmaQuery(null), {});
});

test("PMA pages and triage.jsx wire dynamic <title> without duplicate static PMA titles", () => {
  const pmaIndexSrc = fs.readFileSync(path.join(ROOT, "pages/PMA/index.jsx"), "utf8");
  const pmaAlertsSrc = fs.readFileSync(path.join(ROOT, "pages/PMA/alerts.jsx"), "utf8");
  const triageSrc = fs.readFileSync(path.join(ROOT, "pages/triage.jsx"), "utf8");

  assert.equal(pmaIndexSrc.includes("<title>"), false, "pages/PMA/index.jsx must not hardcode a static <title>");
  assert.equal(pmaIndexSrc.includes("pickInitialPmaQuery"), true, "pages/PMA/index.jsx forwards initialQuery via pickInitialPmaQuery");

  assert.equal(pmaAlertsSrc.includes("<title>"), false, "pages/PMA/alerts.jsx must not hardcode a static <title>");

  assert.equal(
    triageSrc.includes("<title>PMA - Pulse Management Area</title>"),
    false,
    "pages/triage.jsx must not hardcode static PMA - Pulse Management Area title"
  );
  assert.equal(
    triageSrc.includes('<title key="title">{pageTitle}</title>'),
    true,
    "pages/triage.jsx must render <title key=\"title\">{pageTitle}</title>"
  );
});
