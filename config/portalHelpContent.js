/**
 * Client-safe Pulse Portal Help Content Registry.
 *
 * Security & Rule 13:
 * - Strictly plain-English business-owner language.
 * - ZERO internal spreadsheet, tab, or cell coordinate terms anywhere in this file.
 * - Respects client feature flags (`hasCash`, `hasBudget`, `hasLeadSourceAnalysis`,
 *   `hasCommissions`, `isPassThroughMode`) and `isSeniorRestricted` permissions.
 */

export const PORTAL_HELP_CATEGORIES = [
  {
    id: "getting-started",
    label: "Getting started",
    description: "Navigating Pulse, adding notes and comparing figures.",
  },
  {
    id: "performance",
    label: "Performance",
    description: "Understanding your current month, financial year, year-to-date and monthly breakdowns.",
  },
  {
    id: "cash",
    label: "Cashflow",
    description: "Reading your cashflow forecast and understanding what is driving it",
    requires: "hasCash",
  },
  {
    id: "key-data",
    label: "Key data",
    description: "Viewing and updating jobs, invoices, contractors, expenses, salaries etc.",
  },
  {
    id: "analysis",
    label: "Analysis & planning",
    description: "Testing what-if scenarios and more.",
  },
  {
    id: "glossary",
    label: "Financial glossary",
    description: "Clear definitions of the key metrics and statuses used across Pulse.",
  },
];

export const PORTAL_HELP_ARTICLES = [
  {
    id: "portal-welcome",
    category: "getting-started",
    title: "Getting around Pulse",
    summary: "How to switch between views and check your connected tools.",
    screens: ["month", "help"],
    keywords: ["home", "navigation", "menu", "company", "connections", "read-only"],
    sections: [
      {
        heading: "Navigating your financial dashboard",
        body: "Use the top navigation bar to move between different views including Performance reports, Cash forecast, Key Data records, and Analysis tools.",
      },
      {
        heading: "Checking tool connections",
        body: "Click your profile initial in the top-right corner to check whether your accounting and CRM platforms are connected. If a connection shows as needing attention, you can reconnect it directly from that menu.",
      },
      {
        heading: "Read-only sessions",
        body: "If you signed in with a one-time email passcode, you can inspect views and comparisons, but editing and saving changes will be locked.",
      },
    ],
    relatedArticles: ["portal-notes-and-compare", "portal-month-home"],
  },
  {
    id: "portal-notes-and-compare",
    category: "getting-started",
    title: "Using notes & comparing figures",
    summary: "Add notes or compare two figures side-by-side.",
    screens: ["month", "dashboard", "ytd", "cash", "viewBudget", "budgetVariance"],
    keywords: ["notes", "comment", "compare", "difference", "variance", "manager"],
    sections: [
      {
        heading: "Notes on rows and cells",
        body: "Hover over any row or metric to leave a note or question. You can notify your Pulse manager directly, and view all open threads and replies using the speech-bubble icon in the top bar.",
      },
      {
        heading: "Compare figures",
        body: "Select two figures (for example two months, Actual vs. Budget, or two scenarios) using the Compare button to view an explaination about what drove the change.",
      },
    ],
    relatedArticles: ["portal-welcome", "portal-month-home"],
  },
  {
    id: "portal-month-home",
    category: "performance",
    title: "Month overview",
    summary: "Understand your headline monthly revenue/income, profit margins and traffic-light KPIs.",
    screens: ["month"],
    targetView: "month",
    keywords: ["month", "home", "kpi", "traffic light", "deep dive", "overview"],
    sections: [
      {
        heading: "Monthly KPI cards",
        body: "The Pulse home page highlights your selected month's performance at a glance - with green, orange and red indicators reflecting the target thresholds.",
      },
      {
        heading: "Drilling into numbers",
        body: "Click any highlighted figure to see a breakdown of  the underlying jobs, invoices, or cost categories contributing to that total.",
      },
    ],
    relatedArticles: ["portal-performance-fy-ytd", "portal-glossary"],
  },
  {
    id: "portal-performance-fy-ytd",
    category: "performance",
    title: "Financial year & year-to-date performance",
    summary: "Reading monthly actuals and forecasts, with expandable rows and trend charts.",
    screens: ["dashboard", "ytd"],
    targetView: "dashboard",
    keywords: ["financial year", "fy", "ytd", "year to date", "actual", "forecast", "chart", "trendline"],
    sections: [
      {
        heading: "Actual vs. forecast months",
        body: "Closed months show verified actual results from your accounting records, while current and future months show your live Forecast built from confirmed work, pipeline and forecast outgoings.",
      },
      {
        heading: "Year-to-date (YTD)",
        body: "Compare cumulative year-to-date performance through any completed month against prior periods or targets.",
      },
    ],
    relatedArticles: ["portal-performance-breakdowns", "portal-month-home"],
  },
  {
    id: "portal-performance-breakdowns",
    category: "performance",
    title: "Performance breakdowns",
    summary: "Slicing your revenue and income by client, product line, and performance category.",
    screens: ["perfBreakdown"],
    targetView: "perfBreakdown",
    keywords: ["breakdown", "client", "product line", "revenue", "income"],
    sections: [
      {
        heading: "Where your performance comes from",
        body: "Review ranked contributions by client, service/product line, and period so you can see concentration risk and top-performing areas.",
      },
    ],
    relatedArticles: ["portal-performance-fy-ytd", "portal-jobs"],
  },
  {
    id: "portal-cashflow",
    category: "cash",
    title: "Cashflow forecast & breakdowns",
    summary: "Tracking projected bank balances, expected invoice receipts, tax bills, and monthly cash movements.",
    screens: ["cash", "cashBreakdown"],
    targetView: "cash",
    requires: "hasCash",
    keywords: ["cash", "cashflow", "bank", "balance", "forecast", "pipeline", "tax"],
    sections: [
      {
        heading: "How the cash forecast is calculated",
        body: "Starting from your verified bank balance, Pulse projects future cash inflows from expected invoice payment dates and outflows from supplier bills, salaries, overheads, VAT, PAYE, and corporation tax.",
      },
      {
        heading: "Including or excluding pipeline",
        body: "Use the toggles above the table to see how excluding weighted pipeline or New business to find affects your future cash runway.",
      },
    ],
    relatedArticles: ["portal-invoices", "portal-scenarios"],
  },
  {
    id: "portal-jobs",
    category: "key-data",
    title: "Jobs",
    summary: "A full view of all confirmed jobs and pipeline opportunities that feed your forecast.",
    screens: ["jobs"],
    targetView: "jobs",
    keywords: ["jobs", "confirmed", "pipeline", "retainer", "project", "likelihood", "split"],
    sections: [
      {
        heading: "Confirmed vs. pipeline",
        bullets: [
          "Confirmed jobs are won work (projects or retainers) included at 100% in your revenue and invoice forecasts.",
          "Pipeline jobs are active opportunities weighted by their win likelihood percentage so forecasts stay realistic.",
        ],
      },
      {
        heading: "Adding & updating jobs",
        body: "Search, filter, or edit jobs directly. Changing job dates, values, or likelihoods immediately updates your forecast.",
      },
    ],
    relatedArticles: ["portal-invoices", "portal-nbtofind"],
  },
  {
    id: "portal-invoices",
    category: "key-data",
    title: "Invoices",
    summary: "Reviewing scheduled billing placeholders, sent invoices, overdue items, and paid invoices.",
    screens: ["invoices"],
    targetView: "invoices",
    keywords: ["invoices", "overdue", "sent", "paid", "expected payment", "billing"],
    sections: [
      {
        heading: "Billing & cash timing",
        body: "Each invoice records a send date and expected payment date. Sent invoices match against your accounting system automatically; clicking the linked job opens that project or retainer directly.",
      },
    ],
    relatedArticles: ["portal-jobs", "portal-cashflow"],
  },
  {
    id: "portal-passthrough",
    category: "key-data",
    title: "Pass-through costs",
    summary: "Tracking client-billable direct costs and matching supplier bills to jobs.",
    screens: ["passthrough"],
    targetView: "passthrough",
    requires: "isPassThroughMode",
    keywords: ["pass-through", "direct costs", "suppliers", "bills", "recharged"],
    sections: [
      {
        heading: "Pass-through cost tracking",
        body: "Shows direct third-party costs associated with client jobs so net agency income and cash outflows remain accurate.",
      },
    ],
    relatedArticles: ["portal-jobs", "portal-contractors-expenses"],
  },
  {
    id: "portal-contractors-expenses",
    category: "key-data",
    title: "Contractors & expenses",
    summary: "Reviewing monthly contractor costs and expense categories.",
    screens: ["contractors", "expenses"],
    targetView: "contractors",
    keywords: ["contractors", "expenses", "overheads", "outgoings", "costs"],
    sections: [
      {
        heading: "Contractors",
        body: "Track both job-linked contractor bookings and general freelance allocations across months.",
      },
      {
        heading: "Expenses",
        body: "View actual overhead spend for closed months alongside forecasted monthly budgets for upcoming months.",
      },
    ],
    relatedArticles: ["portal-performance-fy-ytd", "portal-budget"],
  },
  {
    id: "portal-salaries-dividends",
    category: "key-data",
    title: "Salaries & dividends",
    summary: "Reviewing team salary commitments, employer taxes, and planned dividend schedules.",
    screens: ["salaries", "dividends"],
    targetView: "salaries",
    hideWhenSeniorRestricted: true,
    keywords: ["salaries", "staff", "payroll", "dividends", "team"],
    sections: [
      {
        heading: "Salaries",
        body: "Lists active team members, forecast salary changes, pension, and employer National Insurance.",
      },
      {
        heading: "Dividends",
        body: "Displays recorded and planned dividend-in-lieu-of-salary payments feeding the cashflow forecast.",
      },
    ],
    relatedArticles: ["portal-contractors-expenses", "portal-cashflow"],
  },
  {
    id: "portal-commissions",
    category: "key-data",
    title: "Commissions",
    summary: "Tracking commission schedules, payees, and payout timing across jobs.",
    screens: ["commissions"],
    targetView: "commissions",
    requires: "hasCommissions",
    hideWhenSeniorRestricted: true,
    keywords: ["commissions", "payee", "bonus", "sales"],
    sections: [
      {
        heading: "Commission schedules",
        body: "Inspect earned and forecast commissions by payee, status, and month, with quick links back to each underlying job.",
      },
    ],
    relatedArticles: ["portal-jobs", "portal-salaries-dividends"],
  },
  {
    id: "portal-nbtofind",
    category: "key-data",
    title: "New business to find",
    summary: "Understanding the revenue/income gap between secured work and your monthly targets.",
    screens: ["nbtofind"],
    targetView: "nbtofind",
    keywords: ["new business", "nb to find", "target", "gap", "sales"],
    sections: [
      {
        heading: "Why New business to find matters",
        body: "Shows the additional monthly revenue or income needed on top of confirmed jobs and weighted pipeline to meet your plan. You can toggle its impact inside Cashflow and Scenarios.",
      },
    ],
    relatedArticles: ["portal-jobs", "portal-scenarios"],
  },
  {
    id: "portal-scenarios",
    category: "analysis",
    title: "What-if Scenarios",
    summary: "Test hiring plans, pipeline wins, cost changes, or removing New business to find without altering live data.",
    screens: ["scenarios"],
    targetView: "scenarios",
    keywords: ["scenarios", "what if", "sandbox", "forecast", "hiring", "pipeline", "save"],
    sections: [
      {
        heading: "Safe modelling",
        body: "Changes made in Scenarios never overwrite your live forecast. Toggle individual pipeline jobs to confirmed or excluded, turn off new business to find months, or add custom revenue, staff, or cost adjustments.",
      },
      {
        heading: "Saving & sharing",
        body: "Save scenarios privately for your own review or share them with colleagues who have access to your workspace.",
      },
    ],
    relatedArticles: ["portal-cashflow", "portal-nbtofind"],
  },
  {
    id: "portal-budget",
    category: "analysis",
    title: "View budget & budget variance",
    summary: "Comparing actual and forecast performance against your agreed annual budget.",
    screens: ["viewBudget", "budgetVariance"],
    targetView: "viewBudget",
    requires: "hasBudget",
    keywords: ["budget", "variance", "favourable", "adverse", "plan", "target"],
    sections: [
      {
        heading: "View budget",
        body: "Inspect your baseline annual budget across revenue, cost of sales, overheads, and operating profit.",
      },
      {
        heading: "Budget variance analysis",
        body: "Highlights where actuals or current forecasts sit ahead of budget (favourable) or behind budget (adverse) by month or full year.",
      },
    ],
    relatedArticles: ["portal-performance-fy-ytd", "portal-notes-and-compare"],
  },
  {
    id: "portal-bookings-pipeline",
    category: "analysis",
    title: "Bookings & pipeline analysis",
    summary: "Tracking won bookings, pipeline movement, and conversion performance by lead source.",
    screens: ["leadSourceAnalysis"],
    targetView: "leadSourceAnalysis",
    requires: "hasLeadSourceAnalysis",
    keywords: ["bookings", "pipeline", "lead source", "marketing", "channels", "trends"],
    sections: [
      {
        heading: "Bookings & lead sources",
        body: "Visualises new bookings won over time, pipeline value changes, and which lead sources or product lines generate the strongest pipeline.",
      },
    ],
    relatedArticles: ["portal-jobs", "portal-performance-breakdowns"],
  },
  {
    id: "portal-glossary",
    category: "glossary",
    title: "Financial glossary",
    summary: "Plain-English definitions of key terms used across Pulse.",
    screens: ["help"],
    keywords: ["glossary", "definitions", "revenue", "income", "gross profit", "operating profit", "weighted pipeline"],
    sections: [
      {
        heading: "Key definitions",
        bullets: [
          "Revenue vs. Income: Revenue is total gross client billing; Income (net agency fee) is revenue minus pass-through third-party costs.",
          "Gross profit: Revenue or income minus direct delivery costs (such as delivery staff and contractors, depending on your setup).",
          "Operating profit: Gross profit minus operating overheads (rent, software, admin, management).",
          "Confirmed vs. Pipeline: Confirmed jobs are won contracts counted at 100%; Pipeline deals are weighted by their win likelihood percentage.",
          "Actual vs. Forecast: Actuals come from closed accounting periods; Forecasts combine confirmed work, weighted pipeline, and planned outgoings.",
          "New business to find: Additional monthly sales required beyond confirmed and weighted pipeline work to hit target.",
        ],
      },
    ],
    relatedArticles: ["portal-month-home", "portal-performance-fy-ytd"],
  },
];

export const PORTAL_INLINE_HELP = {
  "month.overview": {
    title: "Monthly performance overview",
    summary: "Shows your headline figures for the selected month. Click any highlighted value to inspect the underlying jobs, invoices, or cost categories.",
    articleId: "portal-month-home",
  },
  "cash.forecast": {
    title: "Rolling cashflow forecast",
    summary: "Projects month-end bank balances starting from verified cash, factoring in expected invoice receipts, supplier bills, payroll, and tax payments.",
    articleId: "portal-cashflow",
    requires: "hasCash",
  },
  "scenarios.overview": {
    title: "What-if scenario modelling",
    summary: "Experiment freely with confirming pipeline jobs, toggling New business to find, or adding cost/revenue adjustments without changing live data.",
    articleId: "portal-scenarios",
  },
  "budgetVariance.overview": {
    title: "Budget variance analysis",
    summary: "Compares your live actuals and forecast against your baseline budget, highlighting favourable and adverse variances.",
    articleId: "portal-budget",
    requires: "hasBudget",
  },
  "leadSource.overview": {
    title: "Bookings & pipeline analysis",
    summary: "Tracks won bookings, pipeline progression, and performance across your marketing lead sources and service lines.",
    articleId: "portal-bookings-pipeline",
    requires: "hasLeadSourceAnalysis",
  },
};

const PORTAL_ARTICLE_MAP = new Map(PORTAL_HELP_ARTICLES.map((a) => [a.id, a]));
const PORTAL_INLINE_MAP = new Map(Object.entries(PORTAL_INLINE_HELP));

const PORTAL_VIEW_LABELS = new Map([
  ["month", "Home (Month)"],
  ["dashboard", "Performance · Financial year"],
  ["ytd", "Performance · Year-to-date"],
  ["perfBreakdown", "Performance · Breakdowns"],
  ["cash", "Cash · Cashflow forecast"],
  ["cashBreakdown", "Cash · Breakdowns"],
  ["jobs", "Key data · Jobs"],
  ["invoices", "Key data · Invoices"],
  ["passthrough", "Key data · Pass-through costs"],
  ["contractors", "Key data · Contractors"],
  ["expenses", "Key data · Expenses"],
  ["salaries", "Key data · Salaries"],
  ["dividends", "Key data · Dividends"],
  ["commissions", "Key data · Commissions"],
  ["nbtofind", "Key data · New business to find"],
  ["scenarios", "Analysis · Scenarios"],
  ["leadSourceAnalysis", "Analysis · Bookings & pipeline"],
  ["viewBudget", "Analysis · View budget"],
  ["budgetVariance", "Analysis · Budget variance"],
  ["help", "Help centre"],
]);

function matchesCapabilities(item, capabilities = {}) {
  if (!item) return false;
  if (item.hideWhenSeniorRestricted && capabilities.isSeniorRestricted) return false;
  if (item.requires && !capabilities[item.requires]) return false;
  return true;
}

export function isPortalArticleVisible(article, capabilities = {}) {
  return matchesCapabilities(article, capabilities);
}

export function getPortalVisibleCategories(capabilities = {}) {
  return PORTAL_HELP_CATEGORIES.filter((cat) => matchesCapabilities(cat, capabilities));
}

export function getPortalVisibleArticles(capabilities = {}) {
  return PORTAL_HELP_ARTICLES.filter((art) => matchesCapabilities(art, capabilities));
}

export function getPortalArticleById(articleId, capabilities = {}) {
  if (!articleId || typeof articleId !== "string") return null;
  const art = PORTAL_ARTICLE_MAP.get(articleId);
  if (!art || !matchesCapabilities(art, capabilities)) return null;
  return art;
}

export function getPortalContextualArticles(activeView = "month", capabilities = {}) {
  const viewKey = String(activeView || "month");
  const visible = getPortalVisibleArticles(capabilities);
  const matched = visible.filter(
    (art) => Array.isArray(art.screens) && art.screens.includes(viewKey)
  );
  if (matched.length > 0) return matched;
  const fallback = getPortalArticleById("portal-welcome", capabilities);
  return fallback ? [fallback] : [];
}

export function getPortalContextLabel(activeView = "month") {
  return PORTAL_VIEW_LABELS.get(String(activeView || "month")) || "Pulse";
}

export function getPortalInlineHelp(helpKey, capabilities = {}) {
  if (!helpKey || typeof helpKey !== "string") return null;
  const item = PORTAL_INLINE_MAP.get(helpKey);
  if (!item || !matchesCapabilities(item, capabilities)) return null;
  return { key: helpKey, ...item };
}

export function searchPortalHelp(query, capabilities = {}) {
  const tokens = String(query || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return { articles: [], settings: [] };

  const articles = getPortalVisibleArticles(capabilities).filter((art) => {
    const parts = [
      art.title,
      art.summary,
      ...(art.keywords || []),
      ...((art.sections || []).flatMap((s) => [s.heading, s.body, ...(s.bullets || [])])),
    ];
    const haystack = parts.filter(Boolean).join(" ").toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });

  return { articles, settings: [] };
}
