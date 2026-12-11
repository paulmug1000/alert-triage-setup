/**
 * Activity event-type classification and filtering helpers shared across
 * ActivityView (client UI), hooks/useActivity.js, and services/activityService.js.
 */

export const ACTIVITY_EVENT_TYPE_OPTIONS = [
  { value: "all", label: "All activity", badgeColor: "#475569", badgeBg: "#f1f5f9", badgeBorder: "#cbd5e1" },
  { value: "logins", label: "Logins & access", badgeColor: "#0c4a6e", badgeBg: "#e0f2fe", badgeBorder: "#7dd3fc" },
  { value: "crm", label: "CRM & pipeline", badgeColor: "#1e40af", badgeBg: "#e8f0fe", badgeBorder: "#bfdbfe" },
  { value: "invoices", label: "Invoices", badgeColor: "#166534", badgeBg: "#e6f4ea", badgeBorder: "#bbf7d0" },
  { value: "expenses", label: "Expenses & outgoings", badgeColor: "#9f1239", badgeBg: "#feebeb", badgeBorder: "#fecdd3" },
  { value: "jobs", label: "Jobs & retainers", badgeColor: "#92400e", badgeBg: "#fef3c7", badgeBorder: "#fde68a" },
  { value: "salaries", label: "Salaries & dividends", badgeColor: "#6b21a8", badgeBg: "#f3e8ff", badgeBorder: "#e9d5ff" },
  { value: "budget", label: "Budgets & setup", badgeColor: "#3730a3", badgeBg: "#e0e7ff", badgeBorder: "#c7d2fe" },
  { value: "eom", label: "End of month & reporting", badgeColor: "#0f766e", badgeBg: "#ccfbf1", badgeBorder: "#99f6e4" },
  { value: "triage", label: "Triage & checks", badgeColor: "#9a3412", badgeBg: "#ffedd5", badgeBorder: "#fed7aa" },
  { value: "sync", label: "Sync & system", badgeColor: "#334155", badgeBg: "#f1f5f9", badgeBorder: "#cbd5e1" },
];

const SPARSE_CATEGORY_MAP = {
  logins: ["AUTH", "PORTAL", "SECURITY", "SESSION"],
  crm: ["CRM"],
  invoices: ["INVOICES"],
  expenses: ["EXPENSES", "OUTGOINGS", "Outgoings", "CONTRACTORS", "VENDORS"],
  jobs: ["JOB", "JOBS", "RETAINER", "RETAINERS"],
  salaries: ["SALARIES", "DIVIDENDS", "PAYE", "PENSION", "Pension"],
  budget: ["BUDGET", "SETUP"],
  eom: ["EOM", "REPORTING", "CASH_RECON", "TAXES", "VAT"],
  triage: ["TRIAGE", "ALERTS", "CROSS_CHECK", "PROACTIVE", "proactive", "DISCREPANCY", "discrepancy"],
};

export function getSparseSupabaseCategoriesForEventType(eventType) {
  const key = String(eventType || "all").trim().toLowerCase();
  if (!key || key === "all" || key === "sync") return null;
  const cats = SPARSE_CATEGORY_MAP[key];
  return Array.isArray(cats) && cats.length > 0 ? [...cats] : null;
}

export function classifyActivityEventType(ev) {
  if (!ev || typeof ev !== "object") return "sync";

  const cat = String(ev.category || "").trim().toUpperCase();
  const act = String(
    ev.action ||
    ev.structuredDetails?.pmaAction ||
    ev.structuredDetails?.pulseAction ||
    ""
  ).trim().toUpperCase();
  const summary = String(ev.summary || ev.title || "").trim().toLowerCase();

  // 1. Logins, portal access, sessions, OTPs, security user actions
  if (
    cat === "AUTH" ||
    cat === "PORTAL" ||
    cat === "SECURITY" ||
    cat === "SESSION" ||
    /\b(LOGIN|LOGOUT|OTP|SESSION|MAGIC_LINK|PASSCODE|PORTAL_VIEW|ACCESS_DENIED|UNAUTHORIZED)\b/.test(act) ||
    /\b(logged in|logged out|login|sign-in|signed in|verification code|otp|failed login)\b/.test(summary)
  ) {
    return "logins";
  }

  // 2. CRM & pipeline
  if (cat === "CRM") return "crm";

  // 3. Invoices
  if (cat === "INVOICES" || cat === "INVOICE") return "invoices";

  // 4. Expenses & outgoings
  if (cat === "EXPENSES" || cat === "OUTGOINGS" || cat === "CONTRACTORS" || cat === "VENDORS") {
    return "expenses";
  }

  // 5. Jobs & retainers
  if (cat === "JOB" || cat === "JOBS" || cat === "RETAINER" || cat === "RETAINERS") {
    return "jobs";
  }

  // 6. Salaries & dividends
  if (cat === "SALARIES" || cat === "DIVIDENDS" || cat === "PAYE" || cat === "PENSION") {
    return "salaries";
  }

  // 7. Budgets & setup
  if (cat === "BUDGET" || cat === "SETUP" || act.includes("BUDGET") || act.includes("YEAR0")) {
    return "budget";
  }

  // 8. End of month & reporting
  if (cat === "EOM" || cat === "REPORTING" || cat === "CASH_RECON" || cat === "TAXES" || cat === "VAT") {
    return "eom";
  }

  // 9. Triage, proactive checks, cross-checks & alerts
  if (cat === "TRIAGE" || cat === "ALERTS" || cat === "CROSS_CHECK" || cat === "PROACTIVE" || cat === "DISCREPANCY") {
    return "triage";
  }

  // 10. Sync & general system activity
  return "sync";
}

export function matchesActivityEventType(ev, eventType) {
  const key = String(eventType || "all").trim().toLowerCase();
  if (!key || key === "all") return true;
  return classifyActivityEventType(ev) === key;
}
