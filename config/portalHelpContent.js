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
    keywords: ["cash", "cashflow", "bank", "balance", "forecast", "pipeline", "tax", "13-week", "weekly", "expenses", "payment day", "intra-month", "what-if"],
    sections: [
      {
        heading: "How the cash forecast is calculated",
        body: "Starting from your verified operating bank balance (excluding separate tax reserve accounts when in Transfers mode), Pulse projects future cash inflows from expected invoice payment dates and outflows from supplier bills, salaries, overheads, VAT, PAYE, and corporation tax.",
      },
      {
        heading: "Monthly forecast vs. 13-week view",
        body: "Switch between the Monthly forecast (Rolling 7m and Rolling 13m views) and the 13-week view for a 91-day daily-simulated bank balance curve. Sub-zero intra-month dips appear as Low badges on monthly closing cells even when the month-end balance finishes positive.",
      },
      {
        heading: "How forecast expense payment dates are estimated",
        bullets: [
          "In the Monthly forecast, expenses follow your monthly P&L forecast by default unless given an annual, quarterly, or custom schedule under Cash timing & VAT. Cross-month payment lags remain manual.",
          "In the 13-week view, Pulse analyses the trailing 12 months of paid expense history per category (using actual paid dates, falling back to bill dates). Recurring bills where at least 70% of spend falls within a ±3-day window are placed on their amount-weighted typical payment day.",
          "Multi-supplier or continuous categories spread across the four weeks of the month (days 1–7, 8–14, 15–21, and 22–end) weighted by historical spend and each bucket's typical payment day. Brand-new categories with no payment history fall back to an even weekly spread on the 1st, 8th, 15th, and 22nd.",
          "You can override any category's 13-week payment day in Expenses under Cash timing & VAT (Auto from payment history by default, 1st–28th, or Last day of month).",
        ],
      },
      {
        heading: "Scenarios & what-if timing planner",
        body: "Use the selectors above the chart to switch between Excluding pipeline, Including pipeline (Weighted or All 75%+), and Including new business, and to toggle between Default days to pay and Historical days to pay (each customer's median payment days over the trailing 18 months). Open the what-if planner to test provisional timing changes without altering live figures.",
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
    keywords: ["contractors", "expenses", "overheads", "outgoings", "costs", "cash timing", "payment day", "vat"],
    sections: [
      {
        heading: "Contractors",
        body: "Track both job-linked contractor bookings and general freelance allocations across months.",
      },
      {
        heading: "Expenses",
        body: "View actual overhead spend for closed months alongside forecasted monthly budgets for upcoming months.",
      },
      {
        heading: "Cash timing & VAT",
        body: "Each expense category can override default monthly cash timing with an annual single payment, quarterly payments, or a custom monthly cash schedule, and set a blended Effective VAT rate (%) for mixed-VAT categories. For the 13-week cashflow forecast, Payment day of month defaults to Auto from payment history (last 12 months of paid bills, with ±3-day recurring bills placed on a single day and multi-supplier categories spread by historical week-of-month weight), or can be pinned to the 1st–28th or Last day of month. Cross-month payment lags remain manual.",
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
        body: "Sits beneath the employee list on the Salaries screen, displaying recorded and planned dividend-in-lieu-of-salary payments feeding the cashflow forecast.",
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
        body: "Changes made in Scenarios never overwrite your live forecast. Toggle individual pipeline jobs to assume confirmed or exclude (which also automatically recalculates any linked job commissions and employer on-costs across your P&L and cash runway), turn off new business to find months, or add custom revenue, staff, or cost adjustments.",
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

const PORTAL_ARTICLE_MAP = new Map(PORTAL_HELP_ARTICLES.map((a) => [a.id, a]));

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
  ["dividends", "Key data · Salaries"],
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
