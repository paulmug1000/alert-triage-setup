/**
 * Pure client- & server-safe helpers for Pulse portal deep-link URL state
 * and OAuth return-URL sanitization.
 */

export const PORTAL_VIEW_ALIAS_MAP = Object.freeze({
  home: "month",
  month: "month",
  dashboard: "dashboard",
  fy: "dashboard",
  financialyear: "dashboard",
  ytd: "ytd",
  breakdown: "perfBreakdown",
  perfbreakdown: "perfBreakdown",
  "perf-breakdown": "perfBreakdown",
  performancebreakdown: "perfBreakdown",
  cash: "cash",
  cashflow: "cash",
  forecast: "cash",
  cashbreakdown: "cashBreakdown",
  "cash-breakdown": "cashBreakdown",
  cashbreakdowns: "cashBreakdown",
  jobs: "jobs",
  invoices: "invoices",
  invoice: "invoices",
  passthrough: "passthrough",
  "pass-through": "passthrough",
  passthroughcosts: "passthrough",
  "pass-through-costs": "passthrough",
  directcosts: "passthrough",
  "direct-costs": "passthrough",
  contractors: "contractors",
  expenses: "expenses",
  outgoings: "expenses",
  dividends: "dividends",
  salaries: "salaries",
  commissions: "commissions",
  taxes: "taxes",
  vat: "taxes",
  nbtofind: "nbtofind",
  "nb-to-find": "nbtofind",
  viewbudget: "viewBudget",
  "budget-overview": "viewBudget",
  budgetoverview: "viewBudget",
  budgetvariance: "budgetVariance",
  "budget-variance": "budgetVariance",
  scenarios: "scenarios",
  scenario: "scenarios",
  scenarioplanning: "scenarios",
  leadsourceanalysis: "leadSourceAnalysis",
  "lead-source-analysis": "leadSourceAnalysis",
  "bookings-pipeline": "leadSourceAnalysis",
  bookingspipeline: "leadSourceAnalysis",
  help: "help",
  "help-centre": "help",
  helpcentre: "help",
});

export function normalizePortalViewSlug(raw) {
  const s = String(raw || "").trim();
  if (!s) return "month";
  return PORTAL_VIEW_ALIAS_MAP[s.toLowerCase()] || s;
}

export const PORTAL_NAV_SECTION_VIEWS = Object.freeze({
  perf: Object.freeze(["dashboard", "ytd", "perfBreakdown"]),
  cash: Object.freeze(["cash", "cashBreakdown"]),
  keyData: Object.freeze([
    "jobs",
    "invoices",
    "passthrough",
    "contractors",
    "expenses",
    "salaries",
    "commissions",
    "taxes",
    "dividends",
    "nbtofind",
  ]),
  analysis: Object.freeze([
    "scenarios",
    "leadSourceAnalysis",
    "viewBudget",
    "budgetVariance",
  ]),
});

export function getPortalNavSectionForView(activeView, { hasCash = true } = {}) {
  const view = normalizePortalViewSlug(activeView);
  if (PORTAL_NAV_SECTION_VIEWS.perf.includes(view)) return "perf";
  if (hasCash && PORTAL_NAV_SECTION_VIEWS.cash.includes(view)) return "cash";
  if (PORTAL_NAV_SECTION_VIEWS.keyData.includes(view)) return "keyData";
  if (PORTAL_NAV_SECTION_VIEWS.analysis.includes(view)) return "analysis";
  return null;
}

export const ALL_VIEW_STATE_PARAM_KEYS = Object.freeze([
  "period",
  "fy",
  "endMonth",
  "type",
  "sort",
  "excl",
  "incl",
  "category",
  "month",
  "filter",
  "from",
  "to",
  "q",
  "zeroPct",
  "completed",
  "hideCompleted",
  "leftToInv",
  "prePulse",
  "paid",
  "page",
  "showFormer",
  "mode",
  "scenario",
  "section",
  "status",
  "payee",
  "tab",
  "metric",
  "chart",
  "months",
  "breakdown",
  "weighting",
  "weeks",
  "pl",
  "source",
  "article",
  "monthVars",
  "varDisplay",
]);

export const VIEW_ALLOWED_PARAM_KEYS = Object.freeze({
  month: Object.freeze(["period"]),
  dashboard: Object.freeze(["fy"]),
  ytd: Object.freeze(["fy", "endMonth"]),
  perfBreakdown: Object.freeze(["type", "period", "sort"]),
  cash: Object.freeze(["excl", "incl"]),
  cashBreakdown: Object.freeze(["category", "month"]),
  jobs: Object.freeze(["filter", "type", "mode", "period", "from", "to", "q", "sort", "zeroPct", "completed", "leftToInv", "page"]),
  invoices: Object.freeze(["filter", "period", "from", "to", "q", "sort", "prePulse", "paid", "page"]),
  passthrough: Object.freeze(["filter", "period", "from", "to", "q", "sort", "prePulse", "page"]),
  contractors: Object.freeze(["mode", "fy", "filter", "period", "from", "to", "q", "sort", "prePulse", "page"]),
  expenses: Object.freeze(["fy"]),
  dividends: Object.freeze(["fy"]),
  salaries: Object.freeze(["showFormer", "q", "filter", "fy", "section", "tab", "metric", "month"]),
  commissions: Object.freeze(["section", "status", "payee", "month", "q", "sort"]),
  taxes: Object.freeze(["fy"]),
  nbtofind: Object.freeze(["fy"]),
  viewBudget: Object.freeze(["fy"]),
  budgetVariance: Object.freeze(["mode", "fy", "month", "monthVars", "varDisplay"]),
  scenarios: Object.freeze(["scenario", "mode", "fy", "sort"]),
  leadSourceAnalysis: Object.freeze(["metric", "chart", "months", "endMonth", "breakdown", "weighting", "weeks", "pl", "source"]),
  help: Object.freeze(["article", "category"]),
});

const MONTH_NAME_MAP = Object.freeze({
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
});

export function parseMonthLabelToYm(label) {
  const s = String(label || "").trim();
  if (!s) return "";

  const isoMatch = s.match(/^(\d{4})[\-\/](\d{1,2})$/);
  if (isoMatch) {
    const yr = parseInt(isoMatch[1], 10);
    const mon = parseInt(isoMatch[2], 10);
    if (yr >= 1900 && yr <= 2200 && mon >= 1 && mon <= 12) {
      return `${yr}-${String(mon).padStart(2, "0")}`;
    }
    return "";
  }

  const textMatch = s.match(/^([a-zA-Z]{3,})[\s\-\/'’]*(\d{2,4})$/);
  if (textMatch) {
    const mon = MONTH_NAME_MAP[textMatch[1].toLowerCase().slice(0, 3)];
    let yr = parseInt(textMatch[2], 10);
    if (!Number.isNaN(yr)) {
      if (yr < 100) yr += 2000;
      if (mon && yr >= 1900 && yr <= 2200) {
        return `${yr}-${String(mon).padStart(2, "0")}`;
      }
    }
  }

  return "";
}

export function formatMonthParam(months, idx) {
  if (!Array.isArray(months) || idx < 0 || idx >= months.length) return "";
  const ym = parseMonthLabelToYm(months[idx]);
  if (ym) return ym;
  return `m${idx + 1}`;
}

export function findMonthIndexByParam(months, rawParam) {
  if (!Array.isArray(months) || months.length === 0 || !rawParam) return -1;
  const raw = String(rawParam || "").trim();
  if (!raw) return -1;

  const targetYm = parseMonthLabelToYm(raw);
  if (targetYm) {
    const ymIdx = months.findIndex((m) => parseMonthLabelToYm(m) === targetYm);
    if (ymIdx !== -1) return ymIdx;
  }

  const lower = raw.toLowerCase();
  const exactIdx = months.findIndex((m) => String(m || "").trim().toLowerCase() === lower);
  if (exactIdx !== -1) return exactIdx;

  const mNumMatch = raw.match(/^m?(\d{1,2})$/i);
  if (mNumMatch) {
    const n = parseInt(mNumMatch[1], 10);
    if (n >= 1 && n <= months.length) {
      return n - 1;
    }
  }

  return -1;
}

export function formatFyParam(rawLabel) {
  const s = String(rawLabel || "").trim();
  if (!s) return "";
  return s.replace(/\s*total$/i, "").replace(/\s+/g, "");
}

export function normalizeFyMatchKey(raw) {
  return String(raw || "")
    .toLowerCase()
    .trim()
    .replace(/\s*total$/i, "")
    .replace(/[\s\/\-_]+/g, "");
}

function extractShortFyKey(norm) {
  const m = String(norm || "").match(/^(?:fy)?(20)?(\d{2})$/);
  if (!m) return "";
  return `fy${m[2]}`;
}

export function findFyIndexByParam(labels, rawParam) {
  if (!Array.isArray(labels) || labels.length === 0 || !rawParam) return -1;
  const rawNorm = normalizeFyMatchKey(rawParam);
  if (!rawNorm) return -1;

  const exactIdx = labels.findIndex((lbl) => normalizeFyMatchKey(lbl) === rawNorm);
  if (exactIdx !== -1) return exactIdx;

  const rawShort = extractShortFyKey(rawNorm);
  if (rawShort) {
    const shortIdx = labels.findIndex((lbl) => {
      const lblShort = extractShortFyKey(normalizeFyMatchKey(lbl));
      return Boolean(lblShort && lblShort === rawShort);
    });
    if (shortIdx !== -1) return shortIdx;
  }

  return -1;
}

export function findYearNumberByParam(fyLabelsObj, rawParam) {
  if (!fyLabelsObj || typeof fyLabelsObj !== "object" || !rawParam) return null;
  const keys = Object.keys(fyLabelsObj)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 1)
    .sort((a, b) => a - b);
  if (keys.length === 0) return null;

  const labels = keys.map((k) => fyLabelsObj[k]);
  const idx = findFyIndexByParam(labels, rawParam);
  if (idx !== -1) {
    return keys[idx];
  }

  const yrMatch = String(rawParam || "").trim().match(/^(?:year|y)(\d+)$/i);
  if (yrMatch) {
    const n = parseInt(yrMatch[1], 10);
    if (keys.includes(n)) return n;
  }

  return null;
}

export function parseBoolParam(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "open";
}

export function matchCaseInsensitiveOption(raw, allowedList) {
  if (!raw || !Array.isArray(allowedList)) return "";
  const lower = String(raw).trim().toLowerCase();
  if (!lower) return "";
  return allowedList.find((opt) => String(opt).toLowerCase() === lower) || "";
}

function isPortalUrlPath() {
  if (typeof window === "undefined") return false;
  const path = String(window.location?.pathname || "").toLowerCase();
  return path === "/pulse" || path === "/portal";
}

export function readPortalSearchParams() {
  if (!isPortalUrlPath()) {
    return new URLSearchParams();
  }
  return new URLSearchParams(window.location.search);
}

export function buildPortalViewSwitchUrl(
  pathname,
  currentSearch,
  nextViewRaw,
  { stripViewParams = true } = {}
) {
  const nextView = normalizePortalViewSlug(nextViewRaw);
  const p = new URLSearchParams(String(currentSearch || "").replace(/^\?/, ""));
  if (stripViewParams) {
    ALL_VIEW_STATE_PARAM_KEYS.forEach((k) => p.delete(k));
  }
  if (nextView === "month") {
    p.delete("view");
  } else {
    p.set("view", nextView);
  }
  const qs = p.toString();
  return `${pathname}${qs ? `?${qs}` : ""}`;
}

export function syncPortalViewParams(expectedView, updates) {
  if (!isPortalUrlPath()) return;
  try {
    const p = new URLSearchParams(window.location.search);
    const curView = normalizePortalViewSlug(p.get("view"));
    if (curView !== expectedView) return;

    const allowed = VIEW_ALLOWED_PARAM_KEYS[expectedView] || [];
    Object.entries(updates || {}).forEach(([k, v]) => {
      if (!allowed.includes(k) || v === undefined) return;
      if (v === null || v === "" || v === false) {
        p.delete(k);
      } else {
        p.set(k, String(v));
      }
    });

    const qs = p.toString();
    const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ""}`;
    const curUrl = `${window.location.pathname}${window.location.search}`;
    if (nextUrl !== curUrl) {
      window.history.replaceState(window.history.state, "", nextUrl);
    }
  } catch { }
}

const TRANSIENT_AUTH_PARAMS = new Set([
  "auth_error",
  "invite_error",
  "expected",
  "email",
  "provider",
  "code",
  "state",
  "error",
  "error_description",
  "reset_token",
  "next",
]);

export function sanitizeAuthReturnTo(raw, { allowPma = true } = {}) {
  if (typeof raw !== "string") return "";
  const str = raw.trim();
  if (!str || str.length > 1024) return "";
  if (!str.startsWith("/") || str.startsWith("//") || str.includes("\\") || /[\r\n\t\0]/.test(str)) {
    return "";
  }

  let parsed;
  try {
    parsed = new URL(str, "https://pulse.local");
  } catch {
    return "";
  }

  if (parsed.origin !== "https://pulse.local") return "";

  const lowerPath = parsed.pathname.toLowerCase();
  let canonicalPath = "";
  if (lowerPath === "/pulse" || lowerPath === "/portal") {
    canonicalPath = "/pulse";
  } else if (lowerPath === "/pulse/onboarding") {
    canonicalPath = "/pulse/onboarding";
  } else if (lowerPath === "/signup") {
    canonicalPath = "/signup";
  } else if (lowerPath === "/signup/invite") {
    canonicalPath = "/signup/invite";
  } else if (lowerPath === "/pma") {
    if (!allowPma) return "";
    canonicalPath = "/pma";
  } else if (lowerPath === "/pma/alerts") {
    if (!allowPma) return "";
    canonicalPath = "/pma/alerts";
  } else {
    return "";
  }

  TRANSIENT_AUTH_PARAMS.forEach((k) => parsed.searchParams.delete(k));
  const qs = parsed.searchParams.toString();
  const out = `${canonicalPath}${qs ? `?${qs}` : ""}`;
  return out.length <= 1024 ? out : "";
}
