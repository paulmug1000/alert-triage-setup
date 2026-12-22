/**
 * Pure helper functions for resolving browser tab titles in the Pulse Management Area (PMA).
 * Safe for both browser bundles, SSR, and Node unit tests (no server or DOM imports).
 */

export const VALID_PMA_EOM_SUBVIEWS = new Set([
  "overview",
  "payroll",
  "time",
  "cash",
  "cashflow_recon",
  "push_outgoings",
  "revenue_check",
  "reporting",
]);

export const PMA_VIEW_TAB_LABELS = new Map([
  ["fyPerformance", "FY performance"],
  ["cashflow", "Cashflow forecast"],
  ["contractors", "Contractors"],
  ["expenses", "Expenses"],
  ["salaries", "Salaries"],
  ["dividends", "Dividends"],
  ["nbToFind", "New business to find"],
  ["scenarios", "Scenarios"],
  ["leadSourceAnalysis", "Bookings & pipeline"],
  ["budgetVariance", "Budget variance analysis"],
]);

export const PMA_EOM_SUBVIEW_LABELS = new Map([
  ["overview", "EoM"],
  ["payroll", "Payroll import"],
  ["time", "Time import"],
  ["cash", "Cash balances"],
  ["cashflow_recon", "Cashflow recon"],
  ["push_outgoings", "Push outgoings"],
  ["revenue_check", "Cross check"],
  ["reporting", "Reporting"],
]);

const QUERY_KEYS = ["nav", "tab", "subtab", "filter", "subview", "action", "mode", "integration", "article", "category"];

/**
 * Safely extract scalar string query params from Next.js getServerSideProps `context.query`.
 */
export function pickInitialPmaQuery(query) {
  const out = {};
  if (!query || typeof query !== "object") return out;
  for (const key of QUERY_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(query, key)) continue;
    const raw = query[key];
    const scalar = Array.isArray(raw) ? raw[0] : raw;
    if (typeof scalar === "string" && scalar.length > 0) {
      out[key] = scalar;
    }
  }
  return out;
}

/**
 * Resolve the canonical browser tab <title> for the active PMA state.
 */
export function getPmaPageTitle({
  isAuthenticated = true,
  isPulseOnly = false,
  singleAssignedName = "",
  activeNav = "home",
  screen = "initial",
  alertsTab = "alerts",
  activeViewTab = "fyPerformance",
  eomSubView = "overview",
  isAdmin = false,
  setupEditingProcess = false,
  isPassThroughFallbackToContractors = false,
} = {}) {
  if (!isAuthenticated) {
    return "PMA - Sign in";
  }

  if (isPulseOnly) {
    return singleAssignedName ? `Pulse - ${singleAssignedName}` : "Pulse";
  }

  const nav = activeNav === "vat" ? "taxes" : String(activeNav || "home");

  switch (nav) {
    case "home":
      return "PMA - Home";
    case "alerts":
      if ((screen === "ignoredAlerts" || alertsTab === "ignored") && isAdmin) {
        return "PMA - Ignored alerts";
      }
      if (alertsTab === "snoozed") return "PMA - Snoozed alerts";
      if (alertsTab === "actioned") return "PMA - Actioned alerts";
      return "PMA - Alerts";
    case "tasks":
      return "PMA - Tasks";
    case "notes":
      return "PMA - Client notes";
    case "jobs":
      return "PMA - Jobs";
    case "outgoings":
      return "PMA - Contractors";
    case "passthrough":
      return isPassThroughFallbackToContractors
        ? "PMA - Contractors"
        : "PMA - Pass-through costs";
    case "invoices":
      return "PMA - Invoices";
    case "retainers":
      return "PMA - Jobs";
    case "salaries":
      return "PMA - Salaries";
    case "commissions":
      return "PMA - Commissions";
    case "expenses":
      return "PMA - Expenses";
    case "nbtofind":
      return "PMA - New business to find";
    case "budget":
      return "PMA - Budget";
    case "cash":
      return "PMA - Cash";
    case "taxes":
      return "PMA - Taxes";
    case "year0":
      return "PMA - Year 0";
    case "views":
      return `PMA - ${PMA_VIEW_TAB_LABELS.get(activeViewTab) || "Client views"}`;
    case "tools": {
      if ((eomSubView === "reporting" || eomSubView === "time") && !isAdmin) {
        return "PMA - EoM";
      }
      return `PMA - ${PMA_EOM_SUBVIEW_LABELS.get(eomSubView) || "EoM"}`;
    }
    case "integrations":
      return "PMA - Integrations";
    case "setup":
      return setupEditingProcess && isAdmin
        ? "PMA - Edit setup process"
        : "PMA - Setup";
    case "activity":
    case "appLog":
      return "PMA - Activity";
    case "settings":
      return "PMA - Settings";
    case "crosscheck":
      return isAdmin ? "PMA - Cross-check" : "PMA - Home";
    case "clientTasks":
      return isAdmin ? "PMA - Client-specific tasks" : "PMA - Home";
    case "demoClients":
      return isAdmin ? "PMA - Demo clients" : "PMA - Home";
    case "db":
      return isAdmin ? "PMA - DB" : "PMA - Home";
    case "help":
      return "PMA - Help";
    default:
      return "PMA - Pulse Management Area";
  }
}
