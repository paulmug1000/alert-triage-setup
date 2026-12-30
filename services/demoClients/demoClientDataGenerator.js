/**
 * ============================================================================
 * DEMO CLIENT DATA GENERATOR & TRAJECTORY SIMULATOR
 * ============================================================================
 * Pure, deterministic, server-only generator and validator for demo clients
 * (`APPTEST` and `Ayefour Design`).
 *
 * Produces normalized Supabase entity records across:
 *   - `pulse_jobs`, `pulse_job_invoices`, `pulse_job_expenses`
 *   - `pulse_employees` (with exact UK payroll `monthly_overrides` for Actual months)
 *   - `pulse_outgoing_items` (contractors, dividends, making_up_cos, overhead expenses)
 *   - `pulse_contractor_entries` (`OutgNotes` bills/placeholders for Notes metadata mode)
 *   - `pulse_outgoing_period_transactions` (Row 300 vendor category breakdown)
 *   - `pulse_vat_period_actuals` (Rows 304/305 cash & accrual actual VAT)
 *   - `pulse_budget_items` (per-FY lists + salary parity) & `pulse_nb_to_find`
 *   - `pulse_cash_adjustments` (Row 36 actual closing bank balances)
 *   - `pulse_pipeline_snapshots` & `pulse_pipeline_snapshot_items` (20-week history)
 *   - `Performance` Row 2 `Actual` / `Forecast` flags
 *
 * Simulates every generated dataset in-memory through the real pure-relational
 * calculation modules (`jobVectors`, `salariesCalc`, `outgoingsCalc`, `statementsCalc`)
 * before committing or returning dry-run previews.
 * ============================================================================
 */

import crypto from "node:crypto";
import { computeDualFyCalendars } from "../tenantKeyInfoService.js";
import {
  computeJobVectors,
  computeCalcsRollups,
  computeRechargedExpensesByMonth,
  parseDateToExcelSerial,
  excelSerialToYmd,
} from "../calcEngine/jobVectors.js";
import { computeSalariesRollups, computePayrollTaxesForMonthlySalary } from "../calcEngine/salariesCalc.js";
import {
  computeBudgetModel,
  computeNbToFind,
  computeOutgoingsRollups,
} from "../calcEngine/outgoingsCalc.js";
import {
  computePerformance,
  computeVat,
  computeCash,
} from "../calcEngine/statementsCalc.js";
import { computeOpenPipelineSnapshotFromJobs, resolveIsoMondayYmd } from "../pipelineSnapshotsService.js";
import { SALARIES_SUBCOL_KEYS } from "../phase8BridgeLayoutService.js";
import { MONTHLY_36_BAND_COLS } from "../tenantKeyInfoService.js";
import { resolvePayrollTaxTableForMonth, ukTaxYearCodeForYm } from "../../utils/budgetCalcHelper.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/demoClients/demoClientDataGenerator.js must never run in browser code.");
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const DEMO_CLIENT_ALLOWLIST = Object.freeze(["APPTEST", "Ayefour Design"]);

export function isAllowedDemoClientName(clientName) {
  const clean = String(clientName || "").trim();
  return DEMO_CLIENT_ALLOWLIST.some((n) => n.toLowerCase() === clean.toLowerCase());
}

export function getCanonicalDemoClientName(clientName) {
  const clean = String(clientName || "").trim();
  return DEMO_CLIENT_ALLOWLIST.find((n) => n.toLowerCase() === clean.toLowerCase()) || "";
}

export const DEFAULT_DEMO_CLIENT_PROFILES = Object.freeze({
  APPTEST: {
    clientName: "APPTEST",
    enabled: true,
    syncCrmSheet: true,
    useMakingUpCosFuture: false,
    annualTargetBaseGbp: 840000,
    yoyGrowthPct: 22,
    targetGpMarginPct: 51,
    targetOpMarginPct: 22,
    openingCashFloorGbp: 75000,
    seedSalt: 104729,
  },
  "Ayefour Design": {
    clientName: "Ayefour Design",
    enabled: true,
    syncCrmSheet: false,
    useMakingUpCosFuture: true,
    annualTargetBaseGbp: 800000,
    yoyGrowthPct: 20,
    targetGpMarginPct: 50,
    targetOpMarginPct: 21,
    openingCashFloorGbp: 95000,
    seedSalt: 224737,
  },
});

const AGENCY_CUSTOMERS_BY_CLIENT = Object.freeze({
  APPTEST: [
    "Northbridge Health",
    "Kestrel FinTech",
    "Alder & Finch Retail",
    "Beacon Energy Group",
    "Harbourview Estates",
    "Solstice Pharma",
    "Meridian Logistics",
    "Vanguard Mobility",
    "Cromwell Legal",
    "Loomis Foods",
    "Brightleaf Education",
    "Thames Valley Water",
    "Apex Robotics",
    "Silverline Media",
    "Oakwood Wealth",
    "Clearwater Cloud",
  ],
  "Ayefour Design": [
    "Compass East",
    "Beaker Brewing",
    "Tomahawk Properties",
    "Saffron Hospitality",
    "Verdant Sustainability",
    "Lumen Architecture",
    "Hartwell Watches",
    "Bramble & Co",
    "Kensington Galleries",
    "Portman BioTech",
    "Tideway Marine",
    "Waverley Audio",
    "Finchley Ventures",
    "Cotswold Living",
    "Halcyon Cosmetics",
    "Marlow Outdoors",
  ],
});

const RETAINER_TOPICS = [
  "Digital Growth Retainer",
  "Brand & Creative Retainer",
  "Product Design Retainer",
  "AI Automation Retainer",
  "Performance & Content Retainer",
  "UX & Web Ops Retainer",
];

const PROJECT_TOPICS = [
  "Brand Identity Refresh",
  "Web Platform Redesign",
  "AI Workflow Integration",
  "Go-to-Market Campaign",
  "Customer Portal Build",
  "Design System Rollout",
  "E-commerce Migration",
  "Analytics & Attribution Suite",
  "Interactive Product Launch",
  "Service Blueprint Discovery",
];

const DEFAULT_LEAD_SOURCE_WEIGHTS = [
  { source: "REC - Referral (client)", weight: 22 },
  { source: "STP - Stretch (proactive)", weight: 16 },
  { source: "WEB - Direct to website", weight: 14 },
  { source: "EXI - Existing network/contacts", weight: 13 },
  { source: "NET - Networking (IRL)", weight: 11 },
  { source: "PAR - Partnership", weight: 9 },
  { source: "OTE - Outbound (email)", weight: 8 },
  { source: "REO - Referral (other)", weight: 7 },
];

const SEASONAL_CURVE_12 = [0.91, 0.96, 1.03, 0.98, 0.89, 1.06, 1.09, 1.04, 0.95, 1.07, 1.11, 1.16];

// Rich UK vendor catalog per canonical expense category
const EXPENSE_VENDOR_CATALOG = Object.freeze({
  "Advertising and marketing": [
    { supplier: "LinkedIn Ireland Unlimited (Sponsored B2B campaigns)", prefix: "LNK", vat: true, share: 0.42 },
    { supplier: "Google Ads UK (Search & remarketing spend)", prefix: "GADS", vat: true, share: 0.36 },
    { supplier: "Webflow & Brand Collateral Print Ltd", prefix: "WBF", vat: true, share: 0.22 },
  ],
  "Accountancy fees": [
    { supplier: "Apex Accountancy Ltd (Monthly bookkeeping, payroll & VAT)", prefix: "APX", vat: true, share: 1.0 },
  ],
  "Bank Charges": [
    { supplier: "Monzo Business & Wise FX monthly account charges", prefix: "BNK", vat: false, share: 1.0 },
  ],
  "Charitable donations": [
    { supplier: "Creative Youth Arts Foundation (Monthly sponsorship)", prefix: "CHR", vat: false, share: 1.0 },
  ],
  Consulting: [
    { supplier: "Beacon Strategy Partners (Fractional CFO & commercial advisory)", prefix: "BSP", vat: true, share: 0.65 },
    { supplier: "Northstar People Advisory (HR & leadership coaching)", prefix: "NPA", vat: true, share: 0.35 },
  ],
  Entertaining: [
    { supplier: "Dishoom & Hawksmoor Client Hospitality", prefix: "ENT", vat: false, share: 0.6 },
    { supplier: "Soho House Client Meetings & Coffee", prefix: "SHH", vat: false, share: 0.4 },
  ],
  "Equipment under £400": [
    { supplier: "Apple Retail UK (Studio peripherals & adapters)", prefix: "APL", vat: true, share: 0.58 },
    { supplier: "Amazon Business EU (Desk accessories & webcams)", prefix: "AMZ", vat: true, share: 0.42 },
  ],
  Insurance: [
    { supplier: "Hiscox Business Insurance (PI, cyber & employer liability)", prefix: "HSX", vat: false, share: 1.0 },
  ],
  "IT software and information": [
    { supplier: "Figma Inc (Organization design seats)", prefix: "FIG", vat: false, share: 0.34 },
    { supplier: "Google Workspace & Slack Technologies", prefix: "GWS", vat: false, share: 0.28 },
    { supplier: "Adobe Systems & OpenAI Team seats", prefix: "ADB", vat: false, share: 0.24 },
    { supplier: "Vercel & GitHub Team Cloud Hosting", prefix: "VRC", vat: false, share: 0.14 },
  ],
  "Legal expenses": [
    { supplier: "Harper James Solicitors (MSA & contract reviews)", prefix: "HJS", vat: true, share: 1.0 },
  ],
  Postage: [
    { supplier: "Royal Mail & DHL Express Courier", prefix: "RMX", vat: false, share: 1.0 },
  ],
  "Printing & Stationery": [
    { supplier: "Moo Print Ltd (Client pitch decks & stationery)", prefix: "MOO", vat: true, share: 0.62 },
    { supplier: "Viking Office Supplies UK", prefix: "VKG", vat: false, share: 0.38 },
  ],
  Recruitment: [
    { supplier: "Otta / Welcome to the Jungle Talent Platform", prefix: "OTT", vat: true, share: 1.0 },
  ],
  "Rental of office space": [
    { supplier: "Shoreditch Studio Space Ltd (Monthly studio lease & service charge)", prefix: "SHS", vat: true, share: 1.0 },
  ],
  "Staff entertainment": [
    { supplier: "Monthly Team Social & Lunch Club", prefix: "SOC", vat: true, share: 1.0 },
  ],
  "Staff training": [
    { supplier: "Design & AI Engineering Workshop Subscriptions", prefix: "TRN", vat: true, share: 1.0 },
  ],
  "Telephone and internet": [
    { supplier: "Zen Internet Ltd (Dedicated fibre broadband)", prefix: "ZEN", vat: true, share: 0.64 },
    { supplier: "EE Business Mobile Plans", prefix: "EEB", vat: true, share: 0.36 },
  ],
  "Travel and subsistence": [
    { supplier: "Trainline Business (Client workshop rail travel)", prefix: "TRL", vat: false, share: 0.68 },
    { supplier: "Uber for Business & TfL Travel", prefix: "UBR", vat: false, share: 0.32 },
  ],
});

const DEFAULT_EXPENSE_PROFILES = [
  { name: "Advertising and marketing", vat: "Yes", baseMonthly: 1850, variableAmp: 0.25 },
  { name: "Accountancy fees", vat: "Yes", baseMonthly: 650, variableAmp: 0.0 },
  { name: "Bank Charges", vat: "No", baseMonthly: 45, variableAmp: 0.1 },
  { name: "Charitable donations", vat: "No", baseMonthly: 120, variableAmp: 0.0 },
  { name: "Consulting", vat: "Yes", baseMonthly: 1250, variableAmp: 0.22 },
  { name: "Entertaining", vat: "No", baseMonthly: 320, variableAmp: 0.3 },
  { name: "Equipment under £400", vat: "Yes", baseMonthly: 240, variableAmp: 0.35 },
  { name: "Insurance", vat: "No", baseMonthly: 340, variableAmp: 0.0 },
  { name: "IT software and information", vat: "No", baseMonthly: 1450, variableAmp: 0.06 },
  { name: "Legal expenses", vat: "Yes", baseMonthly: 420, variableAmp: 0.25 },
  { name: "Postage", vat: "No", baseMonthly: 40, variableAmp: 0.25 },
  { name: "Printing & Stationery", vat: "No", baseMonthly: 160, variableAmp: 0.25 },
  { name: "Recruitment", vat: "No", baseMonthly: 550, variableAmp: 0.35 },
  { name: "Rental of office space", vat: "Yes", baseMonthly: 3400, variableAmp: 0.0 },
  { name: "Staff entertainment", vat: "Yes", baseMonthly: 360, variableAmp: 0.28 },
  { name: "Staff training", vat: "Yes", baseMonthly: 440, variableAmp: 0.22 },
  { name: "Telephone and internet", vat: "Yes", baseMonthly: 260, variableAmp: 0.04 },
  { name: "Travel and subsistence", vat: "No", baseMonthly: 490, variableAmp: 0.28 },
];

// ============================================================================
// PURE DATE & PRNG HELPERS
// ============================================================================

export function createSeededPrng(seedInput) {
  const str = String(seedInput || "pulse-demo");
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let state = h >>> 0;
  return function nextRand() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function omitAuditTimestamps_(row) {
  if (!row || typeof row !== "object") return row;
  const out = { ...row };
  delete out.created_at;
  delete out.updated_at;
  return out;
}

export function getLondonParts(nowDate = new Date()) {
  const dt = nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date();
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(dt);
  const year = Number(parts.find((p) => p.type === "year")?.value);
  const month1 = Number(parts.find((p) => p.type === "month")?.value);
  const day = Number(parts.find((p) => p.type === "day")?.value);
  const hour = Number(parts.find((p) => p.type === "hour")?.value);
  const minute = Number(parts.find((p) => p.type === "minute")?.value);
  const ym = `${String(year).padStart(4, "0")}-${String(month1).padStart(2, "0")}`;
  const ymd = `${ym}-${String(day).padStart(2, "0")}`;
  return { year, month1, day, hour, minute, ym, ymd };
}

export function addMonthsYm(ym, delta) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const tot = Number(m[1]) * 12 + (Number(m[2]) - 1) + Number(delta || 0);
  const y = Math.floor(tot / 12);
  const mo = ((tot % 12) + 12) % 12;
  return `${String(y).padStart(4, "0")}-${String(mo + 1).padStart(2, "0")}`;
}

export function daysInMonthYm(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return 30;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate();
}

export function formatDMonYy(ym, day = 1) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const maxD = daysInMonthYm(ym);
  const clampedD = Math.max(1, Math.min(maxD, Math.trunc(Number(day) || 1)));
  const yearStr = y >= 2000 && y <= 2029 ? String(y).slice(-2) : String(y).padStart(4, "0");
  return `${clampedD}-${MONTHS_SHORT[mo - 1]}-${yearStr}`;
}

export function parseYmFromDateStr(dateStr) {
  const ser = parseDateToExcelSerial(dateStr);
  if (ser === null) return "";
  const ymd = excelSerialToYmd(ser);
  if (!ymd) return "";
  return `${String(ymd.year).padStart(4, "0")}-${String(ymd.month1).padStart(2, "0")}`;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function roundToNearest(n, step = 50) {
  return Math.round((Number(n) || 0) / step) * step;
}

function deterministicUuid(tag) {
  const hex = crypto.createHash("sha256").update(String(tag)).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function pickWeighted(rand, items) {
  const total = items.reduce((a, it) => a + (Number(it.weight) || 1), 0);
  let r = rand() * total;
  for (const it of items) {
    r -= Number(it.weight) || 1;
    if (r <= 0) return it;
  }
  return items[items.length - 1];
}

// ============================================================================
// FY ROLLOVER ALERT (DETECTION ONLY — NEVER AUTO-ROLLS)
// ============================================================================

/**
 * Evaluates whether a demo client's 3-FY window requires a manual FY rollover
 * so Current FY and Next FY remain inside the active window.
 * Never mutates `fy_start_date` or `sheet_fy_start_date`.
 */
export function computeFyRolloverAlert(tenantKeyInfo = {}, nowDate = new Date()) {
  const london = getLondonParts(nowDate);
  const currentYm = london.ym;
  const dual = computeDualFyCalendars(tenantKeyInfo || {}, { now: nowDate });
  const pulseCal = dual?.pulseFyCalendar;
  const bridgeCal = dual?.bridgeFyCalendar || pulseCal;
  const pulseMonths = Array.isArray(pulseCal?.months) ? pulseCal.months : [];
  const bridgeMonths = Array.isArray(bridgeCal?.months) ? bridgeCal.months : [];

  const getFyLabelForStartIdx = (monthsArr, startIdx) => {
    const endM = monthsArr[startIdx + 11] || monthsArr[startIdx];
    return endM ? `FY${String(endM.year).slice(-2)}` : "FY";
  };

  const curPulseHit = pulseMonths.findIndex((m) => m.ym === currentYm);
  const curBridgeHit = bridgeMonths.findIndex((m) => m.ym === currentYm);
  const bridgeStartYm = bridgeMonths[0]?.ym || "";
  const bridgeEndYm = bridgeMonths[bridgeMonths.length - 1]?.ym || "";
  const bridgeRangeLabel =
    bridgeMonths.length >= 24
      ? `${bridgeMonths[0]?.label || bridgeStartYm} – ${bridgeMonths[bridgeMonths.length - 1]?.label || bridgeEndYm}`
      : "";

  if (curBridgeHit < 0 || curPulseHit < 0) {
    return {
      required: true,
      urgency: "required",
      currentYm,
      currentFyLabel: "",
      nextFyLabel: "",
      windowRangeLabel: bridgeRangeLabel,
      message: `Current month (${currentYm}) is outside the client's active 3-FY window (${bridgeRangeLabel || "unconfigured"}). Manual FY window rollover is required.`,
    };
  }

  const curBridgeFy0 = Math.floor(curBridgeHit / 12);
  const curMonthInFy = curBridgeHit % 12; // 0..11
  const currentFyLabel = getFyLabelForStartIdx(bridgeMonths, curBridgeFy0 * 12);
  const nextFyEndYear = (bridgeMonths[curBridgeFy0 * 12 + 11]?.year || london.year) + 1;
  const nextFyLabel = `FY${String(nextFyEndYear).slice(-2)}`;

  const nextFyCoveredInBridge = (curBridgeFy0 + 1) * 12 + 11 < bridgeMonths.length;
  if (!nextFyCoveredInBridge) {
    return {
      required: true,
      urgency: "required",
      currentYm,
      currentFyLabel,
      nextFyLabel,
      windowRangeLabel: bridgeRangeLabel,
      message: `Current FY is ${currentFyLabel}, so Next FY (${nextFyLabel}) sits outside the 3-FY Google Sheet window (${bridgeRangeLabel}). Please roll the FY window forward manually before running updates.`,
    };
  }

  // Warn 2 months before entering an FY whose own Next FY will fall outside the 3-FY window
  const followingFyCoveredInBridge = (curBridgeFy0 + 2) * 12 + 11 < bridgeMonths.length;
  if (!followingFyCoveredInBridge && curMonthInFy >= 10) {
    return {
      required: false,
      urgency: "upcoming",
      currentYm,
      currentFyLabel,
      nextFyLabel,
      windowRangeLabel: bridgeRangeLabel,
      message: `Approaching ${nextFyLabel} (${12 - curMonthInFy} month${12 - curMonthInFy === 1 ? "" : "s"} remaining in ${currentFyLabel}). After rolling into ${nextFyLabel}, a manual 1-year FY rollover will be needed.`,
    };
  }

  return {
    required: false,
    urgency: "none",
    currentYm,
    currentFyLabel,
    nextFyLabel,
    windowRangeLabel: bridgeRangeLabel,
    message: `Current FY (${currentFyLabel}) and Next FY (${nextFyLabel}) are covered inside ${bridgeRangeLabel}.`,
  };
}

// ============================================================================
// EMPLOYEE PAYROLL ACTUALS BUILDER
// ============================================================================

export function buildDemoEmployeesWithActuals({
  clientId,
  clientName,
  existingEmployees = [],
  tenantKeyInfo = {},
  fyCalendar,
  currentYm,
  currentFy0,
  nextFy0,
  windowOffsetMonths = 0,
  isAyefour = false,
  mode = "monthly_rollforward",
}) {
  const months = fyCalendar?.months || [];
  const totalMonths = months.length || 36;
  const bandCols = MONTHLY_36_BAND_COLS;
  const nextFyStartYm = months[nextFy0 * 12]?.ym || currentYm;
  const newHireYm = addMonthsYm(nextFyStartYm, 2) || nextFyStartYm;

  const defaultTeam = isAyefour
    ? [
        { employee_name: "Paul Williams", role_title: "Account Director", fte_salary: 52000, fte: 1, start_date: "1-Jan-21", end_date: "", delivery_pct: 0.5, student_loan_plan: "Yes", pension_pct: "Yes" },
        { employee_name: "Angie Passmore", role_title: "Account Manager", fte_salary: 38500, fte: 1, start_date: "1-Jan-21", end_date: "", delivery_pct: 1, student_loan_plan: "No", pension_pct: "Yes" },
        { employee_name: "Michael Jablow", role_title: "Senior Strategist", fte_salary: 36000, fte: 0.8, start_date: "1-Jan-21", end_date: "", delivery_pct: 1, student_loan_plan: "No", pension_pct: "Yes" },
        { employee_name: "Joan Barton", role_title: "Lead Designer", fte_salary: 51000, fte: 1, start_date: "1-Jan-21", end_date: "", delivery_pct: 1, student_loan_plan: "No", pension_pct: "Yes" },
        { employee_name: "Gina Johnson", role_title: "Operations & Finance Lead", fte_salary: 50000, fte: 1, start_date: "1-Jan-21", end_date: "", delivery_pct: 0, student_loan_plan: "No", pension_pct: "Yes" },
        { employee_name: "Liam Henderson", role_title: "AI Delivery Engineer", fte_salary: 56000, fte: 1, start_date: formatDMonYy(newHireYm, 1), end_date: "", delivery_pct: 1, student_loan_plan: "Yes", pension_pct: "Yes" },
      ]
    : [
        { employee_name: "Paul Williams", role_title: "Account Director", fte_salary: 54000, fte: 1, start_date: "1-Jan-21", end_date: "", delivery_pct: 0.5, student_loan_plan: "Yes", pension_pct: "Yes" },
        { employee_name: "Angie Passmore", role_title: "Account Manager", fte_salary: 40500, fte: 1, start_date: "1-Jan-21", end_date: "", delivery_pct: 1, student_loan_plan: "No", pension_pct: "Yes" },
        { employee_name: "Michael Jablow", role_title: "Senior Strategist", fte_salary: 38000, fte: 0.8, start_date: "1-Jan-21", end_date: "", delivery_pct: 1, student_loan_plan: "No", pension_pct: "Yes" },
        { employee_name: "Joan Barton", role_title: "Lead Designer", fte_salary: 52500, fte: 1, start_date: "1-Jan-21", end_date: "", delivery_pct: 1, student_loan_plan: "No", pension_pct: "Yes" },
        { employee_name: "Gina Johnson", role_title: "Operations & Finance Lead", fte_salary: 52000, fte: 1, start_date: "1-Jan-21", end_date: "", delivery_pct: 0, student_loan_plan: "No", pension_pct: "Yes" },
        { employee_name: "Hannah Mercer", role_title: "AI Solutions Architect", fte_salary: 58000, fte: 1, start_date: formatDMonYy(newHireYm, 1), end_date: "", delivery_pct: 1, student_loan_plan: "No", pension_pct: "Yes" },
      ];

  const byLowerName = new Map();
  for (const ex of existingEmployees || []) {
    const nm = String(ex?.employee_name || "").trim().toLowerCase();
    if (nm && !byLowerName.has(nm)) byLowerName.set(nm, ex);
  }

  // Keep any historical departed employees (like Martin Baker who left Jul 25) untouched for Prior FY continuity
  const activeDefaultsByName = new Set(defaultTeam.map((e) => e.employee_name.toLowerCase()));
  const preservedHistorical = (existingEmployees || [])
    .filter((ex) => {
      const nm = String(ex?.employee_name || "").trim().toLowerCase();
      if (!nm || activeDefaultsByName.has(nm)) return false;
      const endYm = parseYmFromDateStr(ex.end_date);
      return Boolean(endYm && endYm < months[currentFy0 * 12]?.ym);
    })
    .map((ex, idx) => omitAuditTimestamps_({ ...ex, sort_order: idx, sheet_row_num: ex.sheet_row_num || 4 + idx }));

  const baseRowStart = 4 + preservedHistorical.length;
  const built = [...preservedHistorical];

  defaultTeam.forEach((def, idx) => {
    const existing = byLowerName.get(def.employee_name.toLowerCase()) || null;
    const sheetRowNum =
      existing?.sheet_row_num && Number(existing.sheet_row_num) >= 4 && Number(existing.sheet_row_num) <= 53
        ? Number(existing.sheet_row_num)
        : baseRowStart + idx;

    const monthlyOverrides = { ...(existing?.monthly_overrides || {}) };
    const monthlyYmOverrides = { ...(existing?.monthly_ym_overrides || {}) };

    const fteSalary = mode === "monthly_rollforward" && existing?.fte_salary ? Number(existing.fte_salary) : def.fte_salary;
    const fte = mode === "monthly_rollforward" && existing?.fte ? Number(existing.fte) : def.fte;
    const startDate = existing?.start_date || def.start_date;
    const endDate = def.end_date;
    const deliveryPct = def.delivery_pct;
    const hasStudentLoan = String(def.student_loan_plan).toLowerCase() === "yes";
    const hasPension = String(def.pension_pct).toLowerCase() === "yes";

    const startSerial = parseDateToExcelSerial(startDate);
    const endSerial = parseDateToExcelSerial(endDate);

    for (let m = 0; m < totalMonths; m++) {
      const mInfo = months[m];
      if (!mInfo || !mInfo.ym || mInfo.ym >= currentYm) continue;
      const bm = m - windowOffsetMonths;
      const inWin = bm >= 0 && bm < 36;
      const baseSalCol = inWin ? 11 + bm * 7 : -1;

      // Preserve existing actual override if incremental rollforward & already populated for prior months
      const alreadyHasYm = Object.prototype.hasOwnProperty.call(monthlyYmOverrides, `${mInfo.ym}:salary`);
      const alreadyHasCol = baseSalCol >= 11 && Object.prototype.hasOwnProperty.call(monthlyOverrides, String(baseSalCol));
      if (mode === "monthly_rollforward" && (alreadyHasYm || alreadyHasCol) && mInfo.ym < addMonthsYm(currentYm, -1)) {
        continue;
      }

      const isActive = startSerial !== null && startSerial <= mInfo.endSerial && (endSerial === null || endSerial >= mInfo.startSerial);
      const monthlySalary = isActive ? round2((fteSalary * fte) / 12) : 0;
      const taxCode = mInfo.ukTaxYearCode || ukTaxYearCodeForYm(mInfo.ym);
      const tbl = resolvePayrollTaxTableForMonth(/** @type {any} */ (tenantKeyInfo)?.payroll_tax_tables, taxCode);
      const taxes = monthlySalary > 0
        ? computePayrollTaxesForMonthlySalary(monthlySalary, { hasStudentLoan, hasPension }, tbl, taxCode)
        : { salary: 0, ee_nic: 0, er_nic: 0, student_loan: 0, ee_pension: 0, er_pension: 0, paye: 0 };

      const vals = [
        round2(taxes.salary),
        round2(taxes.ee_nic),
        round2(taxes.er_nic),
        round2(taxes.student_loan),
        round2(taxes.ee_pension),
        round2(taxes.er_pension),
        round2(taxes.paye),
      ];
      SALARIES_SUBCOL_KEYS.forEach((subKey, subIdx) => {
        monthlyYmOverrides[`${mInfo.ym}:${subKey}`] = vals[subIdx];
        if (baseSalCol >= 11) {
          monthlyOverrides[String(baseSalCol + subIdx)] = vals[subIdx];
        }
      });
    }

    // Clear any accidental overrides in future forecast months
    for (let m = 0; m < totalMonths; m++) {
      const mInfo = months[m];
      if (!mInfo || !mInfo.ym || mInfo.ym < currentYm) continue;
      const bm = m - windowOffsetMonths;
      const baseSalCol = bm >= 0 && bm < 36 ? 11 + bm * 7 : -1;
      SALARIES_SUBCOL_KEYS.forEach((subKey, subIdx) => {
        delete monthlyYmOverrides[`${mInfo.ym}:${subKey}`];
        if (baseSalCol >= 11) delete monthlyOverrides[String(baseSalCol + subIdx)];
      });
    }

    built.push({
      id: existing?.id || deterministicUuid(`${clientId}:emp:${def.employee_name}`),
      client_id: clientId,
      client_name: clientName,
      sort_order: built.length,
      sheet_row_num: sheetRowNum,
      employee_name: def.employee_name,
      role_title: def.role_title,
      fte_salary: fteSalary,
      fte,
      start_date: startDate,
      end_date: endDate,
      delivery_pct: deliveryPct,
      student_loan_plan: def.student_loan_plan,
      pension_pct: def.pension_pct,
      monthly_overrides: monthlyOverrides,
      monthly_ym_overrides: monthlyYmOverrides,
      monthly_forecasts: {},
      monthly_ym_forecasts: {},
      monthly_effective: {},
      monthly_ym_effective: {},
      raw_scalars: {
        0: def.employee_name,
        1: def.role_title,
        2: fteSalary,
        3: fte,
        4: startDate,
        5: endDate,
        6: deliveryPct,
        7: def.student_loan_plan,
        8: def.pension_pct,
      },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    });
  });

  // Normalize unique sheet_row_num across 4..53
  const usedRows = new Set();
  built.forEach((emp, idx) => {
    let rn = Number(emp.sheet_row_num);
    if (!Number.isInteger(rn) || rn < 4 || rn > 53 || usedRows.has(rn)) {
      rn = 4;
      while (usedRows.has(rn)) rn++;
    }
    usedRows.add(rn);
    emp.sheet_row_num = rn;
    emp.sort_order = idx;
  });

  void bandCols;
  return built;
}

// ============================================================================
// OUTGOINGS, TRANSACTIONS & VAT ACTUALS BUILDER
// ============================================================================

function buildTransactionsForCategoryMonth({
  clientId,
  clientName,
  ym,
  category,
  netTarget,
  vatApplicable,
  startTxnIdx,
  rand,
}) {
  const catalog = EXPENSE_VENDOR_CATALOG[category] || [
    { supplier: `${category} Supplier Ltd`, prefix: "EXP", vat: vatApplicable, share: 1.0 },
  ];
  const rows = [];
  const totalNet = round2(netTarget);
  if (Math.abs(totalNet) < 0.01) return { rows, vatSum: 0, netSum: 0 };

  const daysInM = daysInMonthYm(ym);
  let remainingNet = totalNet;
  let vatSum = 0;
  let netSum = 0;

  catalog.forEach((entry, idx) => {
    const isLast = idx === catalog.length - 1;
    const rawPart = isLast ? remainingNet : round2(totalNet * entry.share * (0.94 + rand() * 0.12));
    const netAmt = isLast ? round2(remainingNet) : Math.min(remainingNet, Math.max(1, rawPart));
    remainingNet = round2(remainingNet - netAmt);
    if (Math.abs(netAmt) < 0.01) return;

    const useVat = entry.vat && vatApplicable;
    const vatAmt = useVat ? round2(netAmt * 0.2) : 0;
    const grossAmt = round2(netAmt + vatAmt);
    const txnDay = Math.min(daysInM, 2 + Math.floor(rand() * (daysInM - 4)));
    const paidDay = Math.min(daysInM, Math.max(txnDay, txnDay + Math.floor(rand() * 5)));
    const txnDate = formatDMonYy(ym, txnDay);
    const paidDate = formatDMonYy(ym, paidDay);
    const seqNum = 100 + startTxnIdx + rows.length;
    const ymTag = ym.replace("-", "").slice(2);

    rows.push({
      id: deterministicUuid(`${clientId}:outg_tx:${ym}:${startTxnIdx + rows.length}`),
      client_id: clientId,
      client_name: clientName,
      period_ym: ym,
      txn_index: startTxnIdx + rows.length,
      txn_date: txnDate,
      category,
      supplier_desc: entry.supplier,
      reference: `${entry.prefix}-${ymTag}-${seqNum}`,
      net_amount: netAmt,
      vat_amount: vatAmt,
      gross_amount: grossAmt,
      paid_date: paidDate,
      is_unreconciled: false,
    });
    netSum = round2(netSum + netAmt);
    vatSum = round2(vatSum + vatAmt);
  });

  return { rows, vatSum, netSum };
}

function buildContractorOutgNoteBlock({ appId, amt, status, recDate, payDate, desc }) {
  return `{App ID: ${appId}}{Amt: ${Number(amt).toFixed(2)}}{Status: ${status}}{Rec date: ${recDate}}{Pay date: ${payDate}}{Description: ${desc}}`;
}

export function buildDemoOutgoingsAndTransactions({
  clientId,
  clientName,
  existingOutgoingItems = [],
  existingTransactions = [],
  existingVatActuals = [],
  fyCalendar,
  currentYm,
  currentFy0,
  nextFy0,
  windowOffsetMonths = 0,
  profile,
  isAyefour = false,
  targetMonthlyTotalByM = [],
  mode = "monthly_rollforward",
  rand,
}) {
  const months = fyCalendar?.months || [];
  const totalMonths = months.length || 36;
  const bandCols = MONTHLY_36_BAND_COLS;

  // Map existing items by section & row/name
  const existingBySectionAndName = new Map();
  const existingSystemRows = [];
  let existingDivRow = null;
  let existingRow111 = null;
  let existingRow112 = null;

  for (const it of existingOutgoingItems || []) {
    if (!it) continue;
    const sec = String(it.section || "").trim().toLowerCase();
    const rn = Number(it.sheet_row_num);
    const nm = String(it.name || "").trim();
    if (sec === "system" || rn === 225 || rn === 226 || rn === 238) {
      existingSystemRows.push(it);
      continue;
    }
    if (sec === "dividend" || rn === 118) {
      existingDivRow = it;
      continue;
    }
    if (rn === 111 || (sec === "making_up_cos" && rn !== 112)) {
      existingRow111 = it;
      continue;
    }
    if (rn === 112) {
      existingRow112 = it;
      continue;
    }
    if (nm && !/test\s*(person|expense\s*category)/i.test(nm)) {
      existingBySectionAndName.set(`${sec}::${nm.toLowerCase()}`, it);
    }
  }

  // 1. Named Contractors (Row 13..18)
  const contractorDefs = isAyefour
    ? [
        { name: "Peter Robbins", vat: "No", inv: "Next", pay: "Next", deliv: 1, baseShare: 0.24 },
        { name: "Pat Garrett", vat: "No", inv: "Next", pay: "Next", deliv: 1, baseShare: 0.2 },
        { name: "Crispin Reece", vat: "No", inv: "Next", pay: "Next", deliv: 1, baseShare: 0.18 },
        { name: "Mark Alexander", vat: "Yes", inv: "Next", pay: "Next", deliv: 1, baseShare: 0.2 },
        { name: "Brian Bailey", vat: "Yes", inv: "Next", pay: "Next", deliv: 1, baseShare: 0.18 },
      ]
    : [
        { name: "Peter Robbins", vat: "No", inv: "Next", pay: "Next", deliv: 1, baseShare: 0.22 },
        { name: "Pat Garrett", vat: "No", inv: "Next", pay: "Next", deliv: 1, baseShare: 0.2 },
        { name: "Crispin Reece", vat: "No", inv: "Next", pay: "Next", deliv: 1, baseShare: 0.18 },
        { name: "Gillie Robic", vat: "No", inv: "Next", pay: "Next", deliv: 1, baseShare: 0.14 },
        { name: "Mark Alexander", vat: "Yes", inv: "Next", pay: "Next", deliv: 1, baseShare: 0.14 },
        { name: "Brian Bailey", vat: "Yes", inv: "Next", pay: "Next", deliv: 1, baseShare: 0.12 },
      ];

  const contractorItems = [];
  const contractorEntries = [];

  contractorDefs.forEach((cDef, idx) => {
    const existing = existingBySectionAndName.get(`contractor::${cDef.name.toLowerCase()}`) || null;
    const sheetRowNum = 13 + idx;
    const itemId = existing?.id || deterministicUuid(`${clientId}:outg:contractor:${cDef.name}`);
    const monthlyAmounts = { ...(existing?.monthly_amounts || {}) };
    const monthlyYmAmounts = { ...(existing?.monthly_ym_amounts || {}) };
    const cellNotes = { ...(existing?.cell_notes || {}) };
    const fieldNotes = { ...(existing?.field_notes || {}) };

    for (let m = 0; m < totalMonths; m++) {
      const mInfo = months[m];
      if (!mInfo?.ym) continue;
      const fy0 = Math.floor(m / 12);
      const bm = m - windowOffsetMonths;
      const colIdx = bm >= 0 && bm < 36 ? bandCols[bm] : -1;

      // Preserve Prior FY (fy0 < currentFy0) and already-closed months in monthly_rollforward
      const isPriorFy = fy0 < currentFy0;
      const prevYmBoundary = addMonthsYm(currentYm, -1);
      const hasExistingVal = Boolean(
        existing && (monthlyYmAmounts[mInfo.ym] !== undefined || (colIdx >= 0 && monthlyAmounts[String(colIdx)] !== undefined))
      );
      const shouldPreserve =
        (isPriorFy && hasExistingVal) || (mode === "monthly_rollforward" && mInfo.ym < prevYmBoundary && hasExistingVal);

      let amt = 0;
      if (shouldPreserve) {
        const raw = monthlyYmAmounts[mInfo.ym] ?? (colIdx >= 0 ? monthlyAmounts[String(colIdx)] : 0);
        amt = round2(Number(raw) || 0);
      } else {
        const revScale = Number(targetMonthlyTotalByM[m]) || 65000;
        // Ayefour keeps direct contractor+salary costs ~39% of income so Making up CoS to 50% activates cleanly in future forecast months
        const targetContractorPool = isAyefour
          ? (mInfo.ym < currentYm ? revScale * 0.25 : revScale * 0.145)
          : revScale * 0.225;
        const jitter = 0.86 + rand() * 0.28;
        amt = roundToNearest(targetContractorPool * cDef.baseShare * jitter, 20);
      }

      monthlyYmAmounts[mInfo.ym] = amt;
      if (colIdx >= 0) monthlyAmounts[String(colIdx)] = amt;

      if (amt > 0) {
        const nextYm = addMonthsYm(mInfo.ym, 1);
        const recDate = formatDMonYy(nextYm, 5);
        const payDate = formatDMonYy(nextYm, 28);
        const isPast = mInfo.ym < currentYm;
        const appId = isPast
          ? `EXP-${mInfo.ym.replace("-", "")}-${cDef.name.split(" ")[0].toUpperCase()}-${sheetRowNum}`
          : `PLACE-EXP-${MONTHS_SHORT[mInfo.month1 - 1]}-${String(mInfo.year).slice(-2)}-${cDef.name.split(" ")[0]}-${1000 + sheetRowNum * 37 + m}`;
        const block = buildContractorOutgNoteBlock({
          appId,
          amt,
          status: isPast ? "Paid" : "",
          recDate,
          payDate,
          desc: isPast ? `${cDef.name} — monthly delivery services` : `Placeholder Entry - ${cDef.name}`,
        });
        fieldNotes[`ym:${mInfo.ym}`] = block;
        if (colIdx >= 0) cellNotes[String(colIdx)] = block;

        contractorEntries.push({
          id: deterministicUuid(`${clientId}:ce:${itemId}:${mInfo.ym}`),
          client_id: clientId,
          client_name: clientName,
          outgoing_item_id: itemId,
          accounting_direct_cost_id: null,
          entry_type: isPast ? "bill" : "placeholder",
          sheet_row_num: sheetRowNum,
          sheet_col_idx: colIdx >= 0 ? colIdx : null,
          fy_index: fy0 + 1,
          month_index: m % 12,
          period_ym: mInfo.ym,
          block_order: 0,
          external_app_id: appId,
          amount: amt,
          status: isPast ? "Paid" : "",
          received_date: recDate,
          payment_date: payDate,
          description: isPast ? `${cDef.name} — monthly delivery services` : `Placeholder Entry - ${cDef.name}`,
          is_placeholder: !isPast,
          raw_block: block,
          custom_formula: "",
          managed_by_commissions: false,
          commission_instalment_id: null,
        });
      }
    }

    contractorItems.push({
      id: itemId,
      client_id: clientId,
      client_name: clientName,
      section: "contractor",
      sort_order: idx,
      sheet_row_num: sheetRowNum,
      name: cDef.name,
      vat_applicable: cDef.vat,
      invoice_timing: cDef.inv,
      payment_timing: cDef.pay,
      delivery_pct: cDef.deliv,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: monthlyAmounts,
      monthly_ym_amounts: monthlyYmAmounts,
      fy_totals: {},
      raw_scalars: { 0: cDef.name, 1: cDef.vat, 2: cDef.inv, 3: cDef.pay, 4: cDef.deliv },
      custom_formulas: {},
      cell_notes: cellNotes,
      field_formulas: {},
      field_notes: fieldNotes,
      row_type: "item",
      category_name: "",
      fy_visibility: {},
    });
  });

  // 2. Making up CoS Rows 111 & 112
  const useMakingUpFuture = Boolean(profile?.useMakingUpCosFuture);
  const r112MonthlyAmounts = {};
  const r112MonthlyYmAmounts = {};
  for (let m = 0; m < totalMonths; m++) {
    const mInfo = months[m];
    if (!mInfo?.ym) continue;
    const bm = m - windowOffsetMonths;
    const colIdx = bm >= 0 && bm < 36 ? bandCols[bm] : -1;
    // Always ZERO in past Actual months, and ZERO across all months if disabled for this client
    if (!useMakingUpFuture || mInfo.ym < currentYm) {
      r112MonthlyYmAmounts[mInfo.ym] = "ZERO";
      if (colIdx >= 0) r112MonthlyAmounts[String(colIdx)] = "ZERO";
    }
  }
  const cosPct = useMakingUpFuture ? 0.5 : 0;
  const row111Label = useMakingUpFuture ? "Making up CoS to 50%" : "";
  const row111Item = {
    id: existingRow111?.id || deterministicUuid(`${clientId}:outg:row111`),
    client_id: clientId,
    client_name: clientName,
    section: "making_up_cos",
    sort_order: 100,
    sheet_row_num: 111,
    name: row111Label,
    vat_applicable: useMakingUpFuture ? "Yes" : "No",
    invoice_timing: "Curr",
    payment_timing: useMakingUpFuture ? "Next" : "Curr",
    delivery_pct: useMakingUpFuture ? 1 : 0,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: {},
    monthly_ym_amounts: {},
    fy_totals: {},
    raw_scalars: useMakingUpFuture
      ? { 0: row111Label, 1: "Yes", 2: "Curr", 3: "Next", 4: 1 }
      : { 0: "", 1: "", 2: "", 3: "", 4: "" },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    row_type: "item",
    category_name: "",
    fy_visibility: {},
  };
  const row112Item = {
    id: existingRow112?.id || deterministicUuid(`${clientId}:outg:row112`),
    client_id: clientId,
    client_name: clientName,
    section: "making_up_cos",
    sort_order: 101,
    sheet_row_num: 112,
    name: String(cosPct),
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 0,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: r112MonthlyAmounts,
    monthly_ym_amounts: r112MonthlyYmAmounts,
    fy_totals: {},
    raw_scalars: { 0: cosPct },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    row_type: "item",
    category_name: "",
    fy_visibility: {},
  };

  // 3. Dividend Row 118 (steady director dividend drawing)
  const divMonthlyAmounts = { ...(existingDivRow?.monthly_amounts || {}) };
  const divMonthlyYmAmounts = { ...(existingDivRow?.monthly_ym_amounts || {}) };
  for (let m = 0; m < totalMonths; m++) {
    const mInfo = months[m];
    if (!mInfo?.ym) continue;
    const fy0 = Math.floor(m / 12);
    if (fy0 < currentFy0) continue;
    const bm = m - windowOffsetMonths;
    const colIdx = bm >= 0 && bm < 36 ? bandCols[bm] : -1;
    const divVal = fy0 >= nextFy0 ? 2500 : 2000;
    divMonthlyYmAmounts[mInfo.ym] = divVal;
    if (colIdx >= 0) divMonthlyAmounts[String(colIdx)] = divVal;
  }
  const dividendItem = {
    id: existingDivRow?.id || deterministicUuid(`${clientId}:outg:row118`),
    client_id: clientId,
    client_name: clientName,
    section: "dividend",
    sort_order: 110,
    sheet_row_num: 118,
    name: existingDivRow?.name || "Dividends as salary",
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 0.5,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: divMonthlyAmounts,
    monthly_ym_amounts: divMonthlyYmAmounts,
    fy_totals: {},
    raw_scalars: { 0: existingDivRow?.name || "Dividends as salary", 1: "No", 2: "Curr", 3: "Curr", 4: 0.5 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
    row_type: "item",
    category_name: "",
    fy_visibility: {},
  };

  // 4. Overhead Expenses (Rows 126..143)
  const expenseItems = [];
  DEFAULT_EXPENSE_PROFILES.forEach((expDef, idx) => {
    const existing = existingBySectionAndName.get(`expense::${expDef.name.toLowerCase()}`) || null;
    const sheetRowNum = 126 + idx;
    const itemId = existing?.id || deterministicUuid(`${clientId}:outg:expense:${expDef.name}`);
    const monthlyAmounts = { ...(existing?.monthly_amounts || {}) };
    const monthlyYmAmounts = { ...(existing?.monthly_ym_amounts || {}) };

    for (let m = 0; m < totalMonths; m++) {
      const mInfo = months[m];
      if (!mInfo?.ym) continue;
      const fy0 = Math.floor(m / 12);
      const bm = m - windowOffsetMonths;
      const colIdx = bm >= 0 && bm < 36 ? bandCols[bm] : -1;
      const isPriorFy = fy0 < currentFy0;
      const prevYmBoundary = addMonthsYm(currentYm, -1);
      const hasExistingVal = Boolean(
        existing && (monthlyYmAmounts[mInfo.ym] !== undefined || (colIdx >= 0 && monthlyAmounts[String(colIdx)] !== undefined))
      );
      const shouldPreserve =
        (isPriorFy && hasExistingVal) || (mode === "monthly_rollforward" && mInfo.ym < prevYmBoundary && hasExistingVal);

      if (shouldPreserve) {
        const raw = monthlyYmAmounts[mInfo.ym] ?? (colIdx >= 0 ? monthlyAmounts[String(colIdx)] : 0);
        const val = round2(Number(raw) || 0);
        monthlyYmAmounts[mInfo.ym] = val;
        if (colIdx >= 0) monthlyAmounts[String(colIdx)] = val;
      } else {
        const fyInflation = fy0 <= currentFy0 ? 1.0 : 1 + 0.05 * (fy0 - currentFy0);
        const wave = expDef.variableAmp > 0 ? 1 + (rand() * 2 - 1) * expDef.variableAmp : 1;
        const val = round2(expDef.baseMonthly * fyInflation * wave);
        monthlyYmAmounts[mInfo.ym] = val;
        if (colIdx >= 0) monthlyAmounts[String(colIdx)] = val;
      }
    }

    expenseItems.push({
      id: itemId,
      client_id: clientId,
      client_name: clientName,
      section: "expense",
      sort_order: 200 + idx,
      sheet_row_num: sheetRowNum,
      name: expDef.name,
      vat_applicable: expDef.vat,
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: monthlyAmounts,
      monthly_ym_amounts: monthlyYmAmounts,
      fy_totals: {},
      raw_scalars: { 0: expDef.name, 1: expDef.vat, 2: "Curr", 3: "Curr", 4: 0 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      row_type: "item",
      category_name: "",
      fy_visibility: {},
    });
  });

  // 5. Reconciled Row 300 Transactions & Row 304/305 VAT Actuals for ALL past months (< currentYm), including FY26 backfill!
  const existingTxByYm = new Map();
  for (const tx of existingTransactions || []) {
    const ym = String(tx?.period_ym || "").trim();
    if (!ym) continue;
    if (!existingTxByYm.has(ym)) existingTxByYm.set(ym, []);
    existingTxByYm.get(ym).push(tx);
  }
  const existingVatByYm = new Map();
  for (const v of existingVatActuals || []) {
    const ym = String(v?.period_ym || "").trim();
    if (ym) existingVatByYm.set(ym, v);
  }

  const periodTransactions = [];
  const vatActuals = [];

  for (let m = 0; m < totalMonths; m++) {
    const mInfo = months[m];
    if (!mInfo?.ym || mInfo.ym >= currentYm) continue;
    const ym = mInfo.ym;
    const bm = m - windowOffsetMonths;
    const colIdx = bm >= 0 && bm < 36 ? bandCols[bm] : -1;

    const prevYmBoundary = addMonthsYm(currentYm, -1);
    // In monthly_rollforward, keep existing transactions only for already-closed months (< prevYm) whose totals reconcile to expenseItems
    const exTx = existingTxByYm.get(ym) || [];
    const exVat = existingVatByYm.get(ym);
    const targetMonthExpSum = round2(
      expenseItems.reduce(
        (acc, it) =>
          acc +
          (Number(it.monthly_ym_amounts?.[ym] ?? (colIdx >= 0 ? it.monthly_amounts?.[String(colIdx)] : 0)) || 0),
        0
      )
    );
    const exTxSum = round2(exTx.reduce((acc, t) => acc + (Number(t?.net_amount) || 0), 0));
    if (
      mode === "monthly_rollforward" &&
      ym < prevYmBoundary &&
      exTx.length >= 12 &&
      exVat &&
      exVat.accrual_vat_actual !== null &&
      Math.abs(targetMonthExpSum) >= 0.01 &&
      Math.abs(exTxSum - targetMonthExpSum) <= 0.05
    ) {
      periodTransactions.push(...exTx.map(omitAuditTimestamps_));
      vatActuals.push(omitAuditTimestamps_(exVat));
      continue;
    }

    let monthVatTotal = 0;
    let txnIdx = 0;
    for (const expItem of expenseItems) {
      const targetNet = round2(
        Number(expItem.monthly_ym_amounts?.[ym] ?? (colIdx >= 0 ? expItem.monthly_amounts?.[String(colIdx)] : 0)) || 0
      );
      if (Math.abs(targetNet) < 0.01) continue;
      const vatYes = String(expItem.vat_applicable || "").toLowerCase() === "yes";
      const { rows, vatSum, netSum } = buildTransactionsForCategoryMonth({
        clientId,
        clientName,
        ym,
        category: expItem.name,
        netTarget: targetNet,
        vatApplicable: vatYes,
        startTxnIdx: txnIdx,
        rand,
      });
      txnIdx += rows.length;
      periodTransactions.push(...rows);
      monthVatTotal = round2(monthVatTotal + vatSum);
      // Keep expense item aligned to exact transaction net sum
      expItem.monthly_ym_amounts[ym] = netSum;
      if (colIdx >= 0) expItem.monthly_amounts[String(colIdx)] = netSum;
    }

    vatActuals.push({
      id: existingVatByYm.get(ym)?.id || deterministicUuid(`${clientId}:vat_actual:${ym}`),
      client_id: clientId,
      client_name: clientName,
      period_ym: ym,
      cash_vat_actual: monthVatTotal,
      accrual_vat_actual: monthVatTotal,
      is_reconciled: true,
    });
  }

  // Keep system rows (225, 226, 238) cleanly
  const existingSys = (rn) => {
    const r = existingSystemRows.find((x) => Number(x.sheet_row_num) === rn);
    return r ? omitAuditTimestamps_(r) : null;
  };
  const systemRows = [
    existingSys(225) || {
      id: deterministicUuid(`${clientId}:outg:row225`),
      client_id: clientId,
      client_name: clientName,
      section: "system",
      sort_order: 900,
      sheet_row_num: 225,
      name: "Recharged expenses (forecast)",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: true,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { 0: "Recharged expenses (forecast)" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      row_type: "item",
      category_name: "",
      fy_visibility: {},
    },
    existingSys(226) || {
      id: deterministicUuid(`${clientId}:outg:row226`),
      client_id: clientId,
      client_name: clientName,
      section: "system",
      sort_order: 901,
      sheet_row_num: 226,
      name: "Recharged expenses recovery",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: true,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { 0: "Recharged expenses recovery" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      row_type: "item",
      category_name: "",
      fy_visibility: {},
    },
    existingSys(238) || {
      id: deterministicUuid(`${clientId}:outg:row238`),
      client_id: clientId,
      client_name: clientName,
      section: "system",
      sort_order: 902,
      sheet_row_num: 238,
      name: "Profit share accrual release",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      is_hidden: false,
      is_system_row: true,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { 0: "Profit share accrual release" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      row_type: "item",
      category_name: "",
      fy_visibility: {},
    },
  ];

  const outgoingItems = [
    ...contractorItems,
    row111Item,
    row112Item,
    dividendItem,
    ...expenseItems,
    ...systemRows,
  ];

  return {
    outgoingItems,
    contractorEntries,
    periodTransactions,
    vatActuals,
  };
}

// ============================================================================
// JOBS, INVOICES, DIRECT EXPENSES & SNAPSHOTS BUILDER
// ============================================================================

export function buildDemoJobsAndInvoices({
  clientId,
  clientName,
  existingJobs = [],
  existingInvoices = [],
  existingExpenses = [],
  existingRetainerPeriods = [],
  tenantKeyInfo = {},
  fyCalendar,
  currentYm,
  currentDay = 15,
  currentMonthIdx,
  currentFy0,
  nextFy0,
  profile,
  isAyefour = false,
  mode = "monthly_rollforward",
  rand,
}) {
  const months = fyCalendar?.months || [];
  const totalMonths = months.length || 36;
  const windowStartYm = months[0]?.ym || "2020-01";
  const jobHorizonMonths = Math.min(totalMonths, (nextFy0 + 1) * 12);
  const customers = AGENCY_CUSTOMERS_BY_CLIENT[clientName] || AGENCY_CUSTOMERS_BY_CLIENT.APPTEST;
  const productLines = ["PL1 - Strategy", "PL2 - Execution", "PL3 - AI Delivery"];

  const targetMonthlyTotalByM = new Array(totalMonths).fill(0);
  const baseAnnual = Number(profile?.annualTargetBaseGbp) || 800000;
  const growthFactor = 1 + (Number(profile?.yoyGrowthPct) || 20) / 100;

  for (let m = 0; m < totalMonths; m++) {
    const fy0 = Math.floor(m / 12);
    const mInFy = m % 12;
    const fyScale = fy0 < currentFy0 ? 0.85 : fy0 === currentFy0 ? 1 : growthFactor ** (fy0 - currentFy0);
    // Gentle progressive growth across the 12 months of each FY + seasonal wave
    const intraFyRamp = 0.9 + (mInFy / 11) * 0.22;
    const seasonal = SEASONAL_CURVE_12[mInFy] || 1;
    const noise = 0.95 + rand() * 0.1;
    targetMonthlyTotalByM[m] = roundToNearest((baseAnnual / 12) * fyScale * intraFyRamp * seasonal * noise, 250);
  }

  // Confirmed coverage curve by months ahead of currentYm:
  // Past months = 100% confirmed, currentYm = 88% confirmed + late-stage pipeline,
  // Future months taper down steadily so Excluding Pipeline cashflow slopes gently downward!
  const confirmedShareForMonth = (m) => {
    if (m < currentMonthIdx) return 1.0;
    const ahead = m - currentMonthIdx;
    if (ahead === 0) return 0.88;
    if (ahead === 1) return 0.68;
    if (ahead === 2) return 0.54;
    if (ahead === 3) return 0.44;
    if (ahead === 4) return 0.38;
    if (ahead <= 6) return 0.33;
    if (ahead <= 9) return 0.29;
    return 0.24;
  };

  // Preserve Prior FY (fy0 < currentFy0) Confirmed jobs/invoices/expenses verbatim
  const currentFyStartYm = months[currentFy0 * 12]?.ym || currentYm;
  const priorFyConfirmedJobs = [];
  const priorFyJobIds = new Set();

  for (const j of existingJobs || []) {
    if (String(j?.tab_type || "").toLowerCase() !== "confirmed") continue;
    const endYm = parseYmFromDateStr(j.end_date) || parseYmFromDateStr(j.start_date);
    if (endYm && endYm >= windowStartYm && endYm < currentFyStartYm) {
      priorFyConfirmedJobs.push(
        omitAuditTimestamps_({
          ...j,
          date_confirmed: j.date_confirmed || formatDMonYy(addMonthsYm(parseYmFromDateStr(j.start_date) || currentFyStartYm, -1), 14),
          lead_source: j.lead_source || pickWeighted(rand, DEFAULT_LEAD_SOURCE_WEIGHTS).source,
          product_line: j.product_line || productLines[priorFyConfirmedJobs.length % productLines.length],
        })
      );
      priorFyJobIds.add(j.id);
    }
  }

  const jobs = [...priorFyConfirmedJobs];
  const retainerPeriods = (existingRetainerPeriods || [])
    .filter((rp) => priorFyJobIds.has(rp.job_id))
    .map(omitAuditTimestamps_);
  const preservedRetainerPeriodIds = new Set(retainerPeriods.map((rp) => rp.id).filter(Boolean));
  const sanitizeChildFk = (row) => {
    const clean = omitAuditTimestamps_(row);
    if (clean.retainer_period_id && !preservedRetainerPeriodIds.has(clean.retainer_period_id)) {
      clean.retainer_period_id = null;
    }
    return clean;
  };
  const invoices = (existingInvoices || []).filter((inv) => priorFyJobIds.has(inv.job_id)).map(sanitizeChildFk);
  const jobExpenses = (existingExpenses || []).filter((exp) => priorFyJobIds.has(exp.job_id)).map(sanitizeChildFk);

  let invSeq = 4100;
  let expSeq = 7100;
  let jobCounter = 0;
  const DEMO_PASS_THROUGH_SUPPLIERS = [
    "Northstar Production Partners",
    "Meridian Media & Print",
    "Apex Digital Studio",
    "Helios Event & Staging",
    "Verge Technical Delivery",
  ];
  const DEMO_PASS_THROUGH_DESCRIPTIONS = [
    "External production & media pass-through",
    "Third-party production & asset licensing",
    "Specialist technical & delivery support",
  ];
  const buildDemoPassThroughLabel = (seedIdx) => {
    const supplier = DEMO_PASS_THROUGH_SUPPLIERS[seedIdx % DEMO_PASS_THROUGH_SUPPLIERS.length];
    const workDesc = DEMO_PASS_THROUGH_DESCRIPTIONS[seedIdx % DEMO_PASS_THROUGH_DESCRIPTIONS.length];
    return `${supplier} (${workDesc})`;
  };

  // Helper to attach invoice slots & child rows to a job
  const attachJobChildren = (job, { invList = [], expList = [] }) => {
    const maxSlots = Math.max(invList.length, expList.length);
    const neededChildRows = maxSlots > 3 ? Math.ceil((maxSlots - 3) / 3) : 0;
    job.sheet_child_row_count = neededChildRows;
    invList.forEach((inv, idx) => {
      invoices.push({
        id: deterministicUuid(`${clientId}:inv:${job.id}:${idx}`),
        client_id: clientId,
        client_name: clientName,
        job_id: job.id,
        accounting_invoice_id: null,
        slot_order: idx,
        row_offset: Math.floor(idx / 3),
        slot_index: idx % 3,
        amount: round2(inv.amount),
        invoice_ref: inv.invoice_ref,
        send_date: inv.send_date,
        days_to_pay: inv.days_to_pay ?? 30,
        status: inv.status,
        of_which_recharged: round2(inv.of_which_recharged || 0),
        cost_month: inv.cost_month || "",
        description: inv.description || "",
        is_placeholder: Boolean(inv.is_placeholder),
        raw_cells: [],
        custom_formulas: {},
        cell_notes: {},
        retainer_period_id: null,
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      });
    });
    expList.forEach((exp, idx) => {
      jobExpenses.push({
        id: deterministicUuid(`${clientId}:jexp:${job.id}:${idx}`),
        client_id: clientId,
        client_name: clientName,
        job_id: job.id,
        accounting_direct_cost_id: null,
        slot_order: idx,
        row_offset: Math.floor(idx / 3),
        slot_index: idx % 3,
        description: exp.description,
        amount: round2(exp.amount),
        vat_applicable: exp.vat_applicable || "Yes",
        received_date: exp.received_date,
        days_to_pay: exp.days_to_pay ?? 30,
        status: exp.status,
        external_app_id: exp.external_app_id,
        is_placeholder: Boolean(exp.is_placeholder),
        raw_cells: [],
        custom_formulas: {},
        cell_notes: {},
        retainer_period_id: null,
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      });
    });
  };

  // Track confirmed & weighted pipeline contribution already allocated per month index (currentFy0*12 .. totalMonths-1)
  const confAllocatedByM = new Array(totalMonths).fill(0);
  const pipeWeightedAllocatedByM = new Array(totalMonths).fill(0);
  const startMonthAbs = currentFy0 * 12;

  // A. Core Confirmed Retainers: parent retainer invoice recurring once automatically across all esMonths
  // NOTE: In jobVectors.buildInvoiceStreams_, invoice index 0 on a parent retainer recurs across esMonths automatically!
  const retainerTemplates = [
    { customerIdx: 0, startOffset: 0, lenMonths: Math.max(9, Math.min(18, currentMonthIdx - startMonthAbs + 5)), monthlyRev: isAyefour ? 12000 : 12500, plIdx: 0, ls: "REC - Referral (client)" },
    { customerIdx: 1, startOffset: 0, lenMonths: Math.max(8, Math.min(15, currentMonthIdx - startMonthAbs + 3)), monthlyRev: isAyefour ? 10000 : 10500, plIdx: 1, ls: "EXI - Existing network/contacts" },
    { customerIdx: 2, startOffset: 1, lenMonths: Math.max(7, Math.min(13, currentMonthIdx - startMonthAbs + 2)), monthlyRev: isAyefour ? 8500 : 9000, plIdx: 2, ls: "PAR - Partnership" },
    { customerIdx: 3, startOffset: 2, lenMonths: Math.max(6, Math.min(11, currentMonthIdx - startMonthAbs + 1)), monthlyRev: isAyefour ? 7500 : 8000, plIdx: 0, ls: "STP - Stretch (proactive)" },
  ];

  // If no existing Prior FY Confirmed jobs (e.g. clean synthetic run), synthesize profitable Prior FY projects so FY(-1) Corp Tax is realistic (not a tax refund)
  if (priorFyConfirmedJobs.length === 0 && currentFy0 > 0) {
    for (let m = 0; m < startMonthAbs; m++) {
      const mInfo = months[m];
      if (!mInfo?.ym) continue;
      const rev = roundToNearest(targetMonthlyTotalByM[m], 250);
      const cust = customers[(jobCounter + 1) % customers.length];
      const topic = PROJECT_TOPICS[jobCounter % PROJECT_TOPICS.length];
      const ls = pickWeighted(rand, DEFAULT_LEAD_SOURCE_WEIGHTS).source;
      const pl = productLines[jobCounter % productLines.length];
      const jobId = deterministicUuid(`${clientId}:job:prior_proj:${m}:${jobCounter}`);
      jobCounter++;
      const confirmYm = addMonthsYm(mInfo.ym, -1);
      const priorDc = isAyefour && jobCounter % 3 === 0 ? roundToNearest(rev * 0.12, 50) : 0;
      const priorJob = {
        id: jobId,
        client_id: clientId,
        client_name: clientName,
        tab_type: "confirmed",
        retainer_series_id: null,
        retainer_period_ym: "",
        sort_order: jobs.length,
        sheet_row_num: 2,
        sheet_child_row_count: 0,
        customer_name: cust,
        job_name: `${topic} — ${MONTHS_SHORT[mInfo.month1 - 1]} ${String(mInfo.year).slice(-2)}`,
        project_code: "",
        lead_owner: "Paul Williams",
        date_confirmed: formatDMonYy(confirmYm, 6 + (jobCounter % 18)),
        lead_source: ls,
        uneven_split: "",
        revenue: rev,
        direct_costs: priorDc,
        recharged_expenses: 0,
        vat_applicable: "Yes",
        job_type: "Project",
        product_line: pl,
        start_date: formatDMonYy(mInfo.ym, 1),
        end_date: formatDMonYy(mInfo.ym, daysInMonthYm(mInfo.ym)),
        no_end_date: false,
        likelihood_pct: null,
        copied_to_confirmed: "",
        is_job_costing: false,
        jc_start_date: "",
        jc_end_date: "",
        jc_fixed_variable: "",
        jc_job_revenue: null,
        jc_likelihood_input: null,
        jc_contractor_costs: null,
        jc_external_costs: null,
        jc_prop_succ_fee_pct: null,
        jc_prop_succ_fee_rec: "",
        jc_inv_no: "",
        raw_scalars: {},
        custom_formulas: {},
        extra_fields: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      };
      attachJobChildren(priorJob, {
        invList: [
          {
            amount: round2(rev * 0.5),
            invoice_ref: `INV-${invSeq++}`,
            send_date: formatDMonYy(mInfo.ym, 5),
            days_to_pay: 25,
            status: "Paid",
            of_which_recharged: 0,
            is_placeholder: false,
          },
          {
            amount: round2(rev - round2(rev * 0.5)),
            invoice_ref: `INV-${invSeq++}`,
            send_date: formatDMonYy(mInfo.ym, 20),
            days_to_pay: 25,
            status: "Paid",
            of_which_recharged: 0,
            is_placeholder: false,
          },
        ],
        expList: priorDc > 0 ? [{
          description: buildDemoPassThroughLabel(expSeq),
          amount: priorDc,
          vat_applicable: "Yes",
          received_date: formatDMonYy(mInfo.ym, 15),
          days_to_pay: 30,
          status: "Paid",
          external_app_id: `BILL-${String(mInfo.ym || "").replace("-", "")}-${expSeq++}`,
          is_placeholder: false,
        }] : [],
      });
      jobs.push(priorJob);
    }
  }

  for (const rt of retainerTemplates) {
    const mStart = startMonthAbs + rt.startOffset;
    const mEnd = Math.min(jobHorizonMonths - 1, mStart + rt.lenMonths - 1);
    if (mStart >= jobHorizonMonths || mEnd < mStart) continue;
    const startYm = months[mStart].ym;
    const endYm = months[mEnd].ym;
    const confirmYm = addMonthsYm(startYm, -1);
    const cust = customers[rt.customerIdx % customers.length];
    const topic = RETAINER_TOPICS[jobCounter % RETAINER_TOPICS.length];
    const jobId = deterministicUuid(`${clientId}:job:conf_ret:${jobCounter}`);
    jobCounter++;

    const job = {
      id: jobId,
      client_id: clientId,
      client_name: clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      retainer_period_ym: "",
      sort_order: jobs.length,
      sheet_row_num: 2,
      sheet_child_row_count: 0,
      customer_name: cust,
      job_name: `${topic} (${MONTHS_SHORT[months[mStart].month1 - 1]} ${String(months[mStart].year).slice(-2)}–${MONTHS_SHORT[months[mEnd].month1 - 1]} ${String(months[mEnd].year).slice(-2)})`,
      project_code: "",
      lead_owner: "Paul Williams",
      date_confirmed: formatDMonYy(confirmYm, 10 + (jobCounter % 15)),
      lead_source: rt.ls,
      uneven_split: "",
      revenue: rt.monthlyRev,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: "Yes",
      job_type: "Retainer",
      product_line: productLines[rt.plIdx % productLines.length],
      start_date: formatDMonYy(startYm, 1),
      end_date: formatDMonYy(endYm, daysInMonthYm(endYm)),
      no_end_date: false,
      likelihood_pct: null,
      copied_to_confirmed: "",
      is_job_costing: false,
      jc_start_date: "",
      jc_end_date: "",
      jc_fixed_variable: "",
      jc_job_revenue: null,
      jc_likelihood_input: null,
      jc_contractor_costs: null,
      jc_external_costs: null,
      jc_prop_succ_fee_pct: null,
      jc_prop_succ_fee_rec: "",
      jc_inv_no: "",
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    };

    const periodCount = mEnd - mStart + 1;
    job.sheet_child_row_count = periodCount;
    for (let pIdx = 0; pIdx < periodCount; pIdx++) {
      const mi = mStart + pIdx;
      const pYm = months[mi].ym;
      const off = pIdx + 1;
      confAllocatedByM[mi] += rt.monthlyRev;
      const periodId = deterministicUuid(`${clientId}:retp:${jobId}:${pIdx}`);
      retainerPeriods.push({
        id: periodId,
        client_id: clientId,
        client_name: clientName,
        tab_type: "confirmed",
        retainer_series_id: null,
        job_id: jobId,
        period_index: pIdx,
        period_ym: pYm,
        customer_name: cust,
        job_name: job.job_name,
        project_code: "",
        start_date: formatDMonYy(pYm, 1),
        end_date: formatDMonYy(pYm, daysInMonthYm(pYm)),
        revenue: rt.monthlyRev,
        direct_costs: 0,
        vat_applicable: "Yes",
        job_type: "Retainer",
        product_line: productLines[rt.plIdx % productLines.length],
        likelihood_pct: null,
        field_formulas: {},
        field_notes: {},
        metadata: {
          childCols: { 0: cust, 1: job.job_name, 34: "Yes" },
          sourceRowOffset: off,
        },
      });
      const isPast = pYm < currentYm;
      const isCurrent = pYm === currentYm;
      const sendDay = isCurrent
        ? Math.max(1, Math.min(15, Math.trunc(Number(currentDay) || 15)))
        : Math.min(28, daysInMonthYm(pYm));
      invoices.push({
        id: deterministicUuid(`${clientId}:inv:${jobId}:rp:${pIdx}`),
        client_id: clientId,
        client_name: clientName,
        job_id: jobId,
        accounting_invoice_id: null,
        slot_order: pIdx,
        row_offset: off,
        slot_index: 0,
        amount: round2(rt.monthlyRev),
        invoice_ref: isPast || isCurrent ? `INV-${invSeq++}` : "PLACEHOLDER",
        send_date: formatDMonYy(pYm, sendDay),
        days_to_pay: 28,
        status: isPast ? "Paid" : isCurrent ? "Sent" : "",
        of_which_recharged: 0,
        cost_month: "",
        description: "",
        is_placeholder: !(isPast || isCurrent),
        raw_cells: [],
        custom_formulas: {},
        cell_notes: {},
        retainer_period_id: periodId,
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      });
    }
    jobs.push(job);
  }

  // B. Confirmed Projects filling remaining Confirmed target per month across Current FY & Next FY
  for (let m = startMonthAbs; m < jobHorizonMonths; m++) {
    const mInfo = months[m];
    if (!mInfo?.ym) continue;
    const confTarget = round2(targetMonthlyTotalByM[m] * confirmedShareForMonth(m));
    let remaining = round2(confTarget - confAllocatedByM[m]);
    if (remaining < 2000) continue;

    // Create 1-2 projects spanning 1-3 months starting at m
    const numProjects = remaining > 24000 ? 2 : 1;
    for (let p = 0; p < numProjects; p++) {
      const spanMonths = m >= jobHorizonMonths - 2 ? 1 : p === 0 && m + 1 < jobHorizonMonths && remaining > 12000 ? 2 : 1;
      const endM = Math.min(jobHorizonMonths - 1, m + spanMonths - 1);
      const monthlySlice = p === numProjects - 1 ? remaining : roundToNearest(remaining * 0.55, 250);
      const totalProjRev = roundToNearest(monthlySlice * spanMonths * (spanMonths > 1 ? 0.85 : 1), 250);
      if (totalProjRev < 1500) continue;

      const perMonth = round2(totalProjRev / spanMonths);
      for (let k = m; k <= endM; k++) {
        confAllocatedByM[k] += perMonth;
      }
      remaining = round2(confTarget - confAllocatedByM[m]);

      const startYm = months[m].ym;
      const endYm = months[endM].ym;
      const hasPassThroughDc = isAyefour && jobCounter % 3 === 0;
      const dcAmt = hasPassThroughDc ? roundToNearest(totalProjRev * 0.14, 50) : 0;
      const confirmOffset = m <= currentMonthIdx ? -(1 + (jobCounter % 2)) : -1;
      const confirmYm = addMonthsYm(startYm, confirmOffset);
      const cust = customers[(jobCounter + 4) % customers.length];
      const topic = PROJECT_TOPICS[jobCounter % PROJECT_TOPICS.length];
      const ls = pickWeighted(rand, DEFAULT_LEAD_SOURCE_WEIGHTS).source;
      const pl = productLines[jobCounter % productLines.length];
      const jobId = deterministicUuid(`${clientId}:job:conf_proj:${m}:${p}:${jobCounter}`);
      jobCounter++;

      const job = {
        id: jobId,
        client_id: clientId,
        client_name: clientName,
        tab_type: "confirmed",
        retainer_series_id: null,
        retainer_period_ym: "",
        sort_order: jobs.length,
        sheet_row_num: 2,
        sheet_child_row_count: 0,
        customer_name: cust,
        job_name: `${topic} — ${MONTHS_SHORT[months[m].month1 - 1]} ${String(months[m].year).slice(-2)}`,
        project_code: "",
        lead_owner: "Paul Williams",
        date_confirmed: formatDMonYy(confirmYm, 4 + (jobCounter % 20)),
        lead_source: ls,
        uneven_split: "",
        revenue: totalProjRev,
        direct_costs: dcAmt,
        recharged_expenses: 0,
        vat_applicable: "Yes",
        job_type: "Project",
        product_line: pl,
        start_date: formatDMonYy(startYm, 1),
        end_date: formatDMonYy(endYm, daysInMonthYm(endYm)),
        no_end_date: false,
        likelihood_pct: null,
        copied_to_confirmed: "",
        is_job_costing: false,
        jc_start_date: "",
        jc_end_date: "",
        jc_fixed_variable: "",
        jc_job_revenue: null,
        jc_likelihood_input: null,
        jc_contractor_costs: null,
        jc_external_costs: null,
        jc_prop_succ_fee_pct: null,
        jc_prop_succ_fee_rec: "",
        jc_inv_no: "",
        raw_scalars: {},
        custom_formulas: {},
        extra_fields: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      };

      // 50-50 invoice split: start month + end month (or 25th if 1-month project)
      const inv1Amt = round2(totalProjRev * 0.5);
      const inv2Amt = round2(totalProjRev - inv1Amt);
      const inv1Ym = startYm;
      const inv2Ym = endYm;
      const invList = [
        {
          amount: inv1Amt,
          invoice_ref: inv1Ym <= currentYm ? `INV-${invSeq++}` : "PLACEHOLDER",
          send_date: formatDMonYy(inv1Ym, 5),
          days_to_pay: 30,
          status: inv1Ym < currentYm ? "Paid" : inv1Ym === currentYm ? "Sent" : "",
          is_placeholder: inv1Ym > currentYm,
        },
        {
          amount: inv2Amt,
          invoice_ref: inv2Ym <= currentYm ? `INV-${invSeq++}` : "PLACEHOLDER",
          send_date: formatDMonYy(inv2Ym, 24),
          days_to_pay: 30,
          status: inv2Ym < currentYm ? "Paid" : inv2Ym === currentYm ? "Sent" : "",
          is_placeholder: inv2Ym > currentYm,
        },
      ];
      const expList = [];
      if (dcAmt > 0) {
        const isPastExp = startYm < currentYm;
        expList.push({
          description: buildDemoPassThroughLabel(expSeq),
          amount: dcAmt,
          vat_applicable: "Yes",
          received_date: formatDMonYy(startYm, 18),
          days_to_pay: 30,
          status: isPastExp ? "Paid" : "",
          external_app_id: isPastExp
            ? `BILL-${String(startYm || "").replace("-", "")}-${expSeq++}`
            : `PLACE-EXP-${expSeq++}`,
          is_placeholder: !isPastExp,
        });
      }
      attachJobChildren(job, { invList, expList });
      jobs.push(job);
    }
  }

  // C. Pipeline Jobs:
  //    - ZERO in past months (< currentMonthIdx)
  //    - Small late-stage high-likelihood deal(s) in currentMonthIdx
  //    - Growing, varied pipeline in future months (> currentMonthIdx) through end of Next FY
  // Include 2 forward pipeline retainers in Next FY + Projects across currentYm..endOfNextFy
  const pipeRetainerStartM = Math.min(jobHorizonMonths - 4, currentMonthIdx + 4);
  if (pipeRetainerStartM >= currentMonthIdx + 1) {
    const pipeRetConfigs = [
      { mOffset: 0, dur: 6, monthlyRev: isAyefour ? 8000 : 9000, lik: 0.75, plIdx: 2 },
      { mOffset: 2, dur: 8, monthlyRev: isAyefour ? 10000 : 11000, lik: 0.5, plIdx: 0 },
    ];
    for (const prc of pipeRetConfigs) {
      const mS = pipeRetainerStartM + prc.mOffset;
      const mE = Math.min(jobHorizonMonths - 1, mS + prc.dur - 1);
      if (mS >= jobHorizonMonths || mE < mS) continue;
      const startYm = months[mS].ym;
      const endYm = months[mE].ym;
      const addedMonthsBack = 1 + (jobCounter % 3);
      const dateAddedYm = addMonthsYm(currentYm, -addedMonthsBack);
      const cust = customers[(jobCounter + 6) % customers.length];
      const topic = RETAINER_TOPICS[(jobCounter + 1) % RETAINER_TOPICS.length];
      const ls = pickWeighted(rand, DEFAULT_LEAD_SOURCE_WEIGHTS).source;
      const jobId = deterministicUuid(`${clientId}:job:pipe_ret:${jobCounter}`);
      jobCounter++;

      const job = {
        id: jobId,
        client_id: clientId,
        client_name: clientName,
        tab_type: "pipeline",
        retainer_series_id: null,
        retainer_period_ym: "",
        sort_order: jobs.length,
        sheet_row_num: 2,
        sheet_child_row_count: 0,
        customer_name: cust,
        job_name: `${topic} (Pipeline)`,
        project_code: jobId,
        lead_owner: "Paul Williams",
        date_confirmed: formatDMonYy(dateAddedYm, 6 + (jobCounter % 18)),
        lead_source: ls,
        uneven_split: "",
        revenue: prc.monthlyRev,
        direct_costs: 0,
        recharged_expenses: 0,
        vat_applicable: "Yes",
        job_type: "Retainer",
        product_line: productLines[prc.plIdx % productLines.length],
        start_date: formatDMonYy(startYm, 1),
        end_date: formatDMonYy(endYm, daysInMonthYm(endYm)),
        no_end_date: false,
        likelihood_pct: prc.lik,
        copied_to_confirmed: "",
        is_job_costing: false,
        jc_start_date: "",
        jc_end_date: "",
        jc_fixed_variable: "",
        jc_job_revenue: null,
        jc_likelihood_input: null,
        jc_contractor_costs: null,
        jc_external_costs: null,
        jc_prop_succ_fee_pct: null,
        jc_prop_succ_fee_rec: "",
        jc_inv_no: "",
        raw_scalars: {},
        custom_formulas: {},
        extra_fields: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      };
      for (let mi = mS; mi <= mE; mi++) {
        pipeWeightedAllocatedByM[mi] += prc.monthlyRev * prc.lik;
      }
      attachJobChildren(job, {
        invList: [
          {
            amount: prc.monthlyRev,
            invoice_ref: "PLACEHOLDER",
            send_date: formatDMonYy(months[mS].ym, 28),
            days_to_pay: 28,
            status: "",
            is_placeholder: true,
          },
        ],
      });
      jobs.push(job);
    }
  }

  // Pipeline Projects filling currentMonthIdx (small late-stage) & future months
  for (let m = currentMonthIdx; m < jobHorizonMonths; m++) {
    const mInfo = months[m];
    if (!mInfo?.ym) continue;
    const isCurrentM = m === currentMonthIdx;
    const targetTotal = targetMonthlyTotalByM[m];
    // Leave small ~6-10% NB-to-Find headroom in far future months so NBtoFind screen also looks active
    const pipeWeightedTarget = isCurrentM
      ? Math.max(4000, round2(targetTotal - confAllocatedByM[m]))
      : round2((targetTotal * 0.94 - confAllocatedByM[m]));
    const remainingWeighted = round2(pipeWeightedTarget - pipeWeightedAllocatedByM[m]);
    if (remainingWeighted < 2500) continue;

    const dealsInM = isCurrentM ? 1 : remainingWeighted > 18000 ? 2 : 1;
    for (let d = 0; d < dealsInM; d++) {
      const remNow = round2(pipeWeightedTarget - pipeWeightedAllocatedByM[m]);
      if (remNow < 2000) break;
      const lik = isCurrentM ? 0.8 : [0.75, 0.5, 0.6, 0.25][(m + d) % 4];
      const span = isCurrentM || m >= jobHorizonMonths - 2 ? 1 : (d === 0 && remNow > 14000 ? 2 : 1);
      const endM = Math.min(jobHorizonMonths - 1, m + span - 1);
      const share = d === dealsInM - 1 ? 1.0 : 0.55;
      const targetWeightedTotal = remNow * share * span * (span > 1 ? 0.82 : 1);
      const unweightedRev = Math.max(2500, roundToNearest(targetWeightedTotal / lik, 250));
      const perMWeighted = round2((unweightedRev * lik) / span);
      for (let k = m; k <= endM; k++) pipeWeightedAllocatedByM[k] += perMWeighted;

      const startYm = months[m].ym;
      const endYm = months[endM].ym;
      const hasDc = isAyefour && jobCounter % 4 === 0;
      const dcAmt = hasDc ? roundToNearest(unweightedRev * 0.12, 50) : 0;
      const addedMonthsBack = isCurrentM ? 2 : Math.min(4, Math.max(0, (jobCounter % 4)));
      const addedYm = addMonthsYm(currentYm, -addedMonthsBack);
      const cust = customers[(jobCounter + 2) % customers.length];
      const topic = PROJECT_TOPICS[(jobCounter + 3) % PROJECT_TOPICS.length];
      const ls = pickWeighted(rand, DEFAULT_LEAD_SOURCE_WEIGHTS).source;
      const pl = productLines[jobCounter % productLines.length];
      const jobId = deterministicUuid(`${clientId}:job:pipe_proj:${m}:${d}:${jobCounter}`);
      jobCounter++;

      const job = {
        id: jobId,
        client_id: clientId,
        client_name: clientName,
        tab_type: "pipeline",
        retainer_series_id: null,
        retainer_period_ym: "",
        sort_order: jobs.length,
        sheet_row_num: 2,
        sheet_child_row_count: 0,
        customer_name: cust,
        job_name: `${topic} — ${MONTHS_SHORT[months[m].month1 - 1]} ${String(months[m].year).slice(-2)}`,
        project_code: jobId,
        lead_owner: "Paul Williams",
        date_confirmed: formatDMonYy(addedYm, 3 + (jobCounter % 20)),
        lead_source: ls,
        uneven_split: "",
        revenue: unweightedRev,
        direct_costs: dcAmt,
        recharged_expenses: 0,
        vat_applicable: "Yes",
        job_type: "Project",
        product_line: pl,
        start_date: formatDMonYy(startYm, isCurrentM ? Math.min(daysInMonthYm(startYm), 15) : 1),
        end_date: formatDMonYy(endYm, daysInMonthYm(endYm)),
        no_end_date: false,
        likelihood_pct: lik,
        copied_to_confirmed: "",
        is_job_costing: false,
        jc_start_date: "",
        jc_end_date: "",
        jc_fixed_variable: "",
        jc_job_revenue: null,
        jc_likelihood_input: null,
        jc_contractor_costs: null,
        jc_external_costs: null,
        jc_prop_succ_fee_pct: null,
        jc_prop_succ_fee_rec: "",
        jc_inv_no: "",
        raw_scalars: {},
        custom_formulas: {},
        extra_fields: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      };

      const inv1 = round2(unweightedRev * 0.5);
      const inv2 = round2(unweightedRev - inv1);
      const invList = isCurrentM
        ? [
            {
              amount: unweightedRev,
              invoice_ref: "PLACEHOLDER",
              send_date: formatDMonYy(startYm, 10),
              days_to_pay: 15,
              status: "",
              is_placeholder: true,
            },
          ]
        : [
            {
              amount: inv1,
              invoice_ref: "PLACEHOLDER",
              send_date: formatDMonYy(startYm, 15),
              days_to_pay: 28,
              status: "",
              is_placeholder: true,
            },
            {
              amount: inv2,
              invoice_ref: "PLACEHOLDER",
              send_date: formatDMonYy(endYm, 25),
              days_to_pay: 28,
              status: "",
              is_placeholder: true,
            },
          ];
      const expList = [];
      if (dcAmt > 0) {
        expList.push({
          description: buildDemoPassThroughLabel(expSeq),
          amount: dcAmt,
          vat_applicable: "Yes",
          received_date: formatDMonYy(startYm, 20),
          days_to_pay: 30,
          status: "",
          external_app_id: `PLACE-EXP-${expSeq++}`,
          is_placeholder: true,
        });
      }
      attachJobChildren(job, { invList, expList });
      jobs.push(job);
    }
  }

  // Allocate clean non-overlapping sheet_row_num + sort_order separately for Confirmed & Pipeline
  for (const tabType of ["confirmed", "pipeline"]) {
    let nextRow = 2;
    let sortIdx = 0;
    for (const j of jobs) {
      if (j.tab_type !== tabType) continue;
      j.sort_order = sortIdx++;
      j.sheet_row_num = nextRow;
      nextRow += 1 + Math.max(0, Number(j.sheet_child_row_count) || 0);
    }
  }

  void existingJobs;
  void tenantKeyInfo;
  return {
    jobs,
    retainerPeriods,
    invoices,
    jobExpenses,
    targetMonthlyTotalByM,
  };
}

// ============================================================================
// BUDGET & NB-TO-FIND BUILDER
// ============================================================================

export function buildDemoBudgetAndNbToFind({
  clientId,
  clientName,
  tenantKeyInfo = {},
  fyCalendar,
  currentYm,
  currentFy0,
  nextFy0,
  windowOffsetMonths = 0,
  calcsRollups = [],
  employees = [],
  outgoingItems = [],
  profile,
  isAyefour = false,
  rand,
}) {
  const months = fyCalendar?.months || [];
  const totalMonths = months.length || 36;
  const fyCount = Math.max(3, Math.ceil(totalMonths / 12));
  const bandCols = MONTHLY_36_BAND_COLS;
  const budgetItems = [];

  const curFyStartYm = months[currentFy0 * 12]?.ym || "";
  const nextFyStartYm = months[nextFy0 * 12]?.ym || "";
  const fyStartYms = Array.from({ length: fyCount }, (_, fy) => months[fy * 12]?.ym || "").filter(Boolean);

  // Build Revenue & Direct Cost budget rows (shared across FYs, fy_start_ym = null)
  // Target revenue in Budget sits slightly (+4%..+8%) above forecast in future months so NBtoFind displays active targets
  const revMonthlyYm = {};
  const revMonthlyCols = {};
  const pipeBudgetYm = {};
  const pipeBudgetCols = {};
  const nbBudgetYm = {};
  const nbBudgetCols = {};
  const dcMonthlyYm = {};
  const dcMonthlyCols = {};

  for (let m = 0; m < totalMonths; m++) {
    const mInfo = months[m];
    if (!mInfo?.ym) continue;
    const ym = mInfo.ym;
    const bm = m - windowOffsetMonths;
    const colIdx = bm >= 0 && bm < 36 ? bandCols[bm] : -1;
    const c = calcsRollups[m] || {};
    const actualRev = Number(c.confirmed_revenue || 0) + Number(c.pipeline_revenue || 0);
    const actualDc = Number(c.confirmed_direct_costs || 0) + Number(c.pipeline_direct_costs || 0);
    // Subtle budget variance: actual months vary +-6%, future months sit +5%..+10% above planned for NB-to-Find room
    const revMult = ym < currentYm ? (0.94 + rand() * 0.12) : (1.05 + rand() * 0.05);
    const budTotalRev = roundToNearest(actualRev * revMult, 250);
    const budConf = round2(budTotalRev * (ym < currentYm ? 1.0 : 0.65));
    const budPipe = round2(budTotalRev * (ym < currentYm ? 0 : 0.25));
    const budNb = round2(budTotalRev - budConf - budPipe);

    revMonthlyYm[ym] = budConf;
    pipeBudgetYm[ym] = budPipe;
    nbBudgetYm[ym] = budNb;
    if (colIdx >= 0) {
      revMonthlyCols[String(colIdx)] = budConf;
      pipeBudgetCols[String(colIdx)] = budPipe;
      nbBudgetCols[String(colIdx)] = budNb;
    }

    if (isAyefour) {
      const dcBud = roundToNearest(actualDc * (0.92 + rand() * 0.16), 50);
      dcMonthlyYm[ym] = dcBud;
      if (colIdx >= 0) dcMonthlyCols[String(colIdx)] = dcBud;
    }
  }

  budgetItems.push(
    {
      id: deterministicUuid(`${clientId}:bud:rev:5`),
      client_id: clientId,
      client_name: clientName,
      section: "revenue",
      sort_order: 0,
      sheet_row_num: 5,
      name: "Confirmed revenue",
      equiv_salary: 0,
      fte_salary: null,
      fte: null,
      pension_opt_in: true,
      start_date: "",
      end_date: "",
      delivery_pct: 0,
      making_up_cos_pct: 0,
      fy_start_ym: null,
      monthly_values: revMonthlyCols,
      monthly_ym_values: revMonthlyYm,
      fy_totals: {},
      raw_scalars: { 0: "Confirmed revenue" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: deterministicUuid(`${clientId}:bud:rev:6`),
      client_id: clientId,
      client_name: clientName,
      section: "revenue",
      sort_order: 1,
      sheet_row_num: 6,
      name: "Pipeline revenue",
      equiv_salary: 0,
      fte_salary: null,
      fte: null,
      pension_opt_in: true,
      start_date: "",
      end_date: "",
      delivery_pct: 0,
      making_up_cos_pct: 0,
      fy_start_ym: null,
      monthly_values: pipeBudgetCols,
      monthly_ym_values: pipeBudgetYm,
      fy_totals: {},
      raw_scalars: { 0: "Pipeline revenue" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: deterministicUuid(`${clientId}:bud:rev:7`),
      client_id: clientId,
      client_name: clientName,
      section: "revenue",
      sort_order: 2,
      sheet_row_num: 7,
      name: "New business to find",
      equiv_salary: 0,
      fte_salary: null,
      fte: null,
      pension_opt_in: true,
      start_date: "",
      end_date: "",
      delivery_pct: 0,
      making_up_cos_pct: 0,
      fy_start_ym: null,
      monthly_values: nbBudgetCols,
      monthly_ym_values: nbBudgetYm,
      fy_totals: {},
      raw_scalars: { 0: "New business to find" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );

  if (isAyefour) {
    budgetItems.push({
      id: deterministicUuid(`${clientId}:bud:dc:13`),
      client_id: clientId,
      client_name: clientName,
      section: "direct_cost",
      sort_order: 10,
      sheet_row_num: 13,
      name: "Pass-through project direct costs",
      equiv_salary: 0,
      fte_salary: null,
      fte: null,
      pension_opt_in: true,
      start_date: "",
      end_date: "",
      delivery_pct: 0,
      making_up_cos_pct: 0,
      fy_start_ym: null,
      monthly_values: dcMonthlyCols,
      monthly_ym_values: dcMonthlyYm,
      fy_totals: {},
      raw_scalars: { 0: "Pass-through project direct costs" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    });
  }

  // Dividend row (shared singleton R118)
  const divSource = outgoingItems.find((o) => Number(o.sheet_row_num) === 118);
  budgetItems.push({
    id: deterministicUuid(`${clientId}:bud:div:118`),
    client_id: clientId,
    client_name: clientName,
    section: "dividend",
    sort_order: 300,
    sheet_row_num: 118,
    name: "Dividends as salary",
    equiv_salary: 0,
    fte_salary: null,
    fte: null,
    pension_opt_in: true,
    start_date: "",
    end_date: "",
    delivery_pct: 0.5,
    making_up_cos_pct: 0,
    fy_start_ym: null,
    monthly_values: { ...(divSource?.monthly_amounts || {}) },
    monthly_ym_values: { ...(divSource?.monthly_ym_amounts || {}) },
    fy_totals: {},
    raw_scalars: { 0: "Dividends as salary", 4: 0.5 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  // Making up CoS budget row (R142)
  const cosPct = profile?.useMakingUpCosFuture ? 0.5 : 0;
  budgetItems.push({
    id: deterministicUuid(`${clientId}:bud:mucos:142`),
    client_id: clientId,
    client_name: clientName,
    section: "making_up_cos",
    sort_order: 400,
    sheet_row_num: 142,
    name: "Making up CoS",
    equiv_salary: cosPct,
    fte_salary: null,
    fte: null,
    pension_opt_in: true,
    start_date: "",
    end_date: "",
    delivery_pct: 1,
    making_up_cos_pct: cosPct,
    fy_start_ym: null,
    monthly_values: {},
    monthly_ym_values: {},
    fy_totals: {},
    raw_scalars: { 0: "Making up CoS", 1: cosPct, 4: 1 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  // Per-FY lists for Salary, Contractor, Expense (Migration 0051 + 0054)
  const outgContractors = outgoingItems.filter((o) => o.section === "contractor");
  const outgExpenses = outgoingItems.filter((o) => o.section === "expense");

  fyStartYms.forEach((fyYm, fyIdx) => {
    // Salaries (R58..)
    employees.forEach((emp, eIdx) => {
      const fteSal = Number(emp.fte_salary) || 0;
      const fte = Number(emp.fte) || 1;
      const eqSal = round2(fteSal * fte);
      const hasPen = String(emp.pension_pct || "Yes").toLowerCase() !== "no";
      budgetItems.push({
        id: deterministicUuid(`${clientId}:bud:sal:${fyYm}:${emp.employee_name}`),
        client_id: clientId,
        client_name: clientName,
        section: "salary",
        sort_order: 100 + eIdx,
        sheet_row_num: 58 + eIdx,
        name: emp.employee_name,
        equiv_salary: eqSal,
        fte_salary: fteSal,
        fte,
        pension_opt_in: hasPen,
        start_date: emp.start_date || "",
        end_date: emp.end_date || "",
        delivery_pct: Number(emp.delivery_pct) || 0,
        making_up_cos_pct: 0,
        fy_start_ym: fyYm,
        monthly_values: {},
        monthly_ym_values: {},
        fy_totals: {},
        raw_scalars: {
          0: emp.employee_name,
          1: eqSal,
          2: emp.start_date || "",
          3: emp.end_date || "",
          4: Number(emp.delivery_pct) || 0,
          _fteSalary: fteSal,
          _fte: fte,
          _pensionOptIn: hasPen,
        },
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
      });
    });

    // Contractors (R126..)
    outgContractors.forEach((cItem, cIdx) => {
      const mVals = {};
      const ymVals = {};
      for (let off = 0; off < 12; off++) {
        const m = fyIdx * 12 + off;
        const mInfo = months[m];
        if (!mInfo?.ym) continue;
        const bm = m - windowOffsetMonths;
        const colIdx = bm >= 0 && bm < 36 ? bandCols[bm] : -1;
        const base = Number(cItem.monthly_ym_amounts?.[mInfo.ym] || 0);
        const budAmt = roundToNearest(base * (0.9 + rand() * 0.2), 20);
        ymVals[mInfo.ym] = budAmt;
        if (colIdx >= 0) mVals[String(colIdx)] = budAmt;
      }
      budgetItems.push({
        id: deterministicUuid(`${clientId}:bud:contr:${fyYm}:${cItem.name}`),
        client_id: clientId,
        client_name: clientName,
        section: "contractor",
        sort_order: 320 + cIdx,
        sheet_row_num: 126 + cIdx,
        name: cItem.name,
        equiv_salary: 0,
        fte_salary: null,
        fte: null,
        pension_opt_in: true,
        start_date: "",
        end_date: "",
        delivery_pct: Number(cItem.delivery_pct ?? 1),
        making_up_cos_pct: 0,
        fy_start_ym: fyYm,
        monthly_values: mVals,
        monthly_ym_values: ymVals,
        fy_totals: {},
        raw_scalars: { 0: cItem.name, 4: Number(cItem.delivery_pct ?? 1) },
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
      });
    });

    // Expenses (R149..)
    outgExpenses.forEach((eItem, eIdx) => {
      const mVals = {};
      const ymVals = {};
      for (let off = 0; off < 12; off++) {
        const m = fyIdx * 12 + off;
        const mInfo = months[m];
        if (!mInfo?.ym) continue;
        const bm = m - windowOffsetMonths;
        const colIdx = bm >= 0 && bm < 36 ? bandCols[bm] : -1;
        const base = Number(eItem.monthly_ym_amounts?.[mInfo.ym] || 0);
        // Realistic +-8% budget variance per category per month
        const budAmt = round2(base * (0.92 + rand() * 0.16));
        ymVals[mInfo.ym] = budAmt;
        if (colIdx >= 0) mVals[String(colIdx)] = budAmt;
      }
      budgetItems.push({
        id: deterministicUuid(`${clientId}:bud:exp:${fyYm}:${eItem.name}`),
        client_id: clientId,
        client_name: clientName,
        section: "expense",
        sort_order: 500 + eIdx,
        sheet_row_num: 149 + eIdx,
        name: eItem.name,
        equiv_salary: 0,
        fte_salary: null,
        fte: null,
        pension_opt_in: true,
        start_date: "",
        end_date: "",
        delivery_pct: Number(eItem.delivery_pct || 0),
        making_up_cos_pct: 0,
        fy_start_ym: fyYm,
        monthly_values: mVals,
        monthly_ym_values: ymVals,
        fy_totals: {},
        raw_scalars: { 0: eItem.name, 4: Number(eItem.delivery_pct || 0) },
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
      });
    });
  });

  // Build pulse_nb_to_find with targets enabled and linked to Budget
  const useNbFlags = {};
  const ymUseNbFlags = {};
  const zeroCols = {};
  const zeroYms = {};
  for (let m = 0; m < totalMonths; m++) {
    const mInfo = months[m];
    if (!mInfo?.ym) continue;
    const flag = mInfo.ym < currentYm ? "No" : "Yes";
    ymUseNbFlags[mInfo.ym] = flag;
    zeroYms[mInfo.ym] = 0;
    const bm = m - windowOffsetMonths;
    const colIdx = bm >= 0 && bm < 36 ? bandCols[bm] : -1;
    if (colIdx >= 0) {
      useNbFlags[String(colIdx)] = flag;
      zeroCols[String(colIdx)] = 0;
    }
  }

  const targetsConfig = {
    defaultUseBudget: true,
    useBudgetByFy: {},
    customTargetsByYm: {},
  };
  if (curFyStartYm) targetsConfig.useBudgetByFy[curFyStartYm] = true;
  if (nextFyStartYm) targetsConfig.useBudgetByFy[nextFyStartYm] = true;

  const nbToFindRecord = {
    client_id: clientId,
    client_name: clientName,
    use_targets: "Yes",
    use_budget_for_targets: "Yes",
    direct_costs_pct: isAyefour ? "0.04" : "0",
    manual_revenue_targets: zeroCols,
    manual_direct_costs: zeroCols,
    total_income_targets: {},
    budget_targets: {},
    dc_calc_row: {},
    use_nb_flags: useNbFlags,
    ym_manual_revenue_targets: zeroYms,
    ym_manual_direct_costs: zeroYms,
    ym_total_income_targets: {},
    ym_budget_targets: {},
    ym_use_nb_flags: ymUseNbFlags,
    reconciled_rollups: {},
    salaries_rollups: {},
    outgoings_rollups: {},
    budget_rollups: {
      targetsConfig,
    },
    raw_cells: {
      "8:0": "Yes",
      "11:0": "Yes",
      "20:0": isAyefour ? 0.04 : 0,
    },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  };

  void tenantKeyInfo;
  return { budgetItems, nbToFindRecord };
}

// ============================================================================
// WEEKLY PIPELINE SNAPSHOTS BACKFILL (20 WEEKS)
// ============================================================================

export function buildDemoPipelineSnapshots({
  clientId,
  clientName,
  pipelineJobs = [],
  tenantKeyInfo = {},
  nbToFindByFyRemaining = 0,
  pipelineInFyWeighted = 0,
  fyLabel = "",
  nowDate = new Date(),
  weeksCount = 20,
  rand,
}) {
  const london = getLondonParts(nowDate);
  const currentMondayYmd = resolveIsoMondayYmd(london.ymd);
  const currentMondayDt = new Date(`${currentMondayYmd}T00:00:00Z`);

  const currentSnap = computeOpenPipelineSnapshotFromJobs({
    pipelineJobs,
    tenantKeyInfo,
    asOfDate: currentMondayYmd,
  });

  const headers = [];
  const items = [];

  for (let w = weeksCount - 1; w >= 0; w--) {
    const dt = new Date(currentMondayDt.getTime() - w * 7 * 86400 * 1000);
    const weekYmd = dt.toISOString().slice(0, 10);
    const progress = (weeksCount - 1 - w) / Math.max(1, weeksCount - 1); // 0 -> 1

    // Evolve a subset of deals realistically over 20 weeks while ending on the exact current pipeline on w === 0
    const activeItemsForWeek = [];
    currentSnap.items.forEach((it, idx) => {
      // Introduce later deals gradually and add slight organic likelihood drift in earlier weeks
      const introThreshold = (idx % 5) * 0.14;
      if (w > 0 && progress < introThreshold) return;
      const likJitter = w === 0 ? 0 : ((rand() - 0.48) * 0.1);
      const lik = Math.max(0.1, Math.min(0.9, round2((it.likelihoodPct || 0.5) + likJitter)));
      const factor = it.unweightedRevenue > 0 ? lik / Math.max(0.01, it.likelihoodPct || 0.5) : 1;
      activeItemsForWeek.push({
        ...it,
        likelihoodPct: w === 0 ? it.likelihoodPct : lik,
        weightedRevenue: w === 0 ? it.weightedRevenue : round2(it.unweightedRevenue * lik),
        weightedIncome: w === 0 ? it.weightedIncome : round2(it.unweightedIncome * lik),
        _factor: factor,
      });
    });

    // Ensure non-zero baseline even in earliest weeks
    if (activeItemsForWeek.length === 0 && currentSnap.items.length > 0) {
      activeItemsForWeek.push(currentSnap.items[0]);
    }

    const snapId = deterministicUuid(`${clientId}:pipe_snap:${weekYmd}`);
    const unweightedRev = round2(activeItemsForWeek.reduce((a, b) => a + b.unweightedRevenue, 0));
    const weightedRev = round2(activeItemsForWeek.reduce((a, b) => a + b.weightedRevenue, 0));
    const unweightedInc = round2(activeItemsForWeek.reduce((a, b) => a + b.unweightedIncome, 0));
    const weightedInc = round2(activeItemsForWeek.reduce((a, b) => a + b.weightedIncome, 0));
    const retItems = activeItemsForWeek.filter((b) => String(b.jobType).toLowerCase() !== "project");
    const projCount = activeItemsForWeek.length - retItems.length;

    headers.push({
      id: snapId,
      client_id: clientId,
      client_name: clientName,
      week_start_date: weekYmd,
      captured_at: `${weekYmd}T03:00:00.000Z`,
      capture_source: w === 0 ? "weekly_cron" : "manual",
      revenue_or_income_mode: currentSnap.summary.revenueOrIncomeMode,
      no_end_date_retainer_months: currentSnap.summary.noEndDateRetainerMonths,
      deal_count: activeItemsForWeek.length,
      project_count: projCount,
      retainer_count: retItems.length,
      unweighted_revenue: unweightedRev,
      weighted_revenue: weightedRev,
      unweighted_income: unweightedInc,
      weighted_income: weightedInc,
      retainer_monthly_unweighted_revenue: round2(retItems.reduce((a, b) => a + (b.monthlyRevenue || 0), 0)),
      retainer_monthly_weighted_revenue: round2(retItems.reduce((a, b) => a + (b.monthlyRevenue || 0) * b.likelihoodPct, 0)),
      retainer_monthly_unweighted_income: round2(retItems.reduce((a, b) => a + (b.monthlyIncome || 0), 0)),
      retainer_monthly_weighted_income: round2(retItems.reduce((a, b) => a + (b.monthlyIncome || 0) * b.likelihoodPct, 0)),
      nb_to_find_fy_label: fyLabel,
      nb_to_find_fy_remaining: nbToFindByFyRemaining,
      pipeline_in_fy_weighted: w === 0 ? pipelineInFyWeighted : round2(weightedRev * 0.6),
    });

    activeItemsForWeek.forEach((it) => {
      items.push({
        id: deterministicUuid(`${snapId}:item:${it.jobId || it.dealFingerprint}`),
        snapshot_id: snapId,
        client_id: clientId,
        client_name: clientName,
        week_start_date: weekYmd,
        job_id: it.jobId,
        deal_fingerprint: it.dealFingerprint,
        customer_name: it.customerName,
        job_name: it.jobName,
        project_code: it.projectCode || "",
        job_type: it.jobType,
        product_line: it.productLineRaw || "",
        lead_source: it.leadSourceRaw || "",
        lead_owner: it.leadOwner || "",
        date_added: it.dateAddedIso || "",
        start_date: it.startDateIso || "",
        end_date: it.endDateIso || "",
        no_end_date: Boolean(it.isNoEndDate),
        contract_months: it.contractMonths || 0,
        likelihood_pct: it.likelihoodPct,
        monthly_revenue: it.monthlyRevenue,
        monthly_income: it.monthlyIncome,
        unweighted_revenue: it.unweightedRevenue,
        weighted_revenue: it.weightedRevenue,
        unweighted_income: it.unweightedIncome,
        weighted_income: it.weightedIncome,
      });
    });
  }

  return { headers, items };
}

// ============================================================================
// IN-MEMORY CALCULATION ENGINE SIMULATION & INVARIANT VALIDATOR
// ============================================================================

function linearSlope(arr) {
  const n = arr.length;
  if (n < 2) return 0;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i++) {
    const y = Number(arr[i]) || 0;
    sumX += i;
    sumY += y;
    sumXY += i * y;
    sumXX += i * i;
  }
  const denom = n * sumXX - sumX * sumX;
  return denom === 0 ? 0 : (n * sumXY - sumX * sumY) / denom;
}

function coeffOfVariation(arr) {
  const vals = arr.map((v) => Number(v) || 0);
  if (vals.length < 2) return 0;
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  if (Math.abs(mean) < 1e-6) return 0;
  const variance = vals.reduce((a, v) => a + (v - mean) ** 2, 0) / vals.length;
  return Math.sqrt(variance) / Math.abs(mean);
}

export function simulateDemoDatasetInMemory({
  tenantKeyInfo,
  jobs,
  retainerPeriods = [],
  invoices,
  jobExpenses,
  employees,
  outgoingItems,
  contractorEntries,
  periodTransactions,
  vatActuals,
  budgetItems,
  nbToFindRecord,
  cashAdjustments = [],
  existingPerfMeta = {},
  nowDate = new Date(),
  currentYm,
  currentFy0,
  nextFy0,
}) {
  const dual = computeDualFyCalendars(tenantKeyInfo || {}, { now: nowDate });
  const fyCalendar = dual.pulseFyCalendar;
  const windowOffsetMonths = (Number(dual.bridgeOffsetYears) || 0) * 12;
  const months = fyCalendar.months || [];
  const totalMonths = months.length || 36;

  const refDateIso = nowDate instanceof Date && !Number.isNaN(nowDate.getTime())
    ? nowDate.toISOString().slice(0, 10)
    : new Date().toISOString().slice(0, 10);

  const confirmedVectors = computeJobVectors({
    jobs,
    invoices,
    expenses: jobExpenses,
    retainerPeriods,
    tenantKeyInfo,
    tabType: "confirmed",
  });
  const pipelineVectors = computeJobVectors({
    jobs,
    invoices,
    expenses: jobExpenses,
    retainerPeriods,
    tenantKeyInfo,
    tabType: "pipeline",
    asOfDate: refDateIso,
  });
  const calcsRollups = computeCalcsRollups({
    confirmedVectors,
    pipelineVectors,
    tenantKeyInfo,
    fyCalendar,
  });
  const { recoveryRow226ByMonth } = computeRechargedExpensesByMonth({
    confirmedJobs: jobs,
    confirmedInvoices: invoices,
    tenantKeyInfo,
    fyCalendar,
  });

  const actualMonthFlags = months.map((m) => (m.ym < currentYm ? "Actual" : "Forecast"));

  const salariesResult = computeSalariesRollups({
    employees,
    tenantKeyInfo,
    fyCalendar,
    windowOffsetMonths,
  });

  const budgetResult = computeBudgetModel({
    budgetItems,
    tenantKeyInfo,
    fyCalendar,
    windowOffsetMonths,
    perFyListsEnabled: true,
  });

  const nbToFindResult = computeNbToFind({
    nbToFindRow: nbToFindRecord,
    calcsRollups,
    budgetResult,
    tenantKeyInfo,
    fyCalendar,
    windowOffsetMonths,
  });

  // Synthesize outgoingsExtraMeta for R300 + R304/R305
  const r300JsonByMonth = new Array(totalMonths).fill("");
  const actualVatCashByMonth = new Array(totalMonths).fill("");
  const actualVatAccrualByMonth = new Array(totalMonths).fill("");
  const txByYm = new Map();
  for (const tx of periodTransactions || []) {
    if (!txByYm.has(tx.period_ym)) txByYm.set(tx.period_ym, []);
    txByYm.get(tx.period_ym).push(tx);
  }
  const vatByYm = new Map();
  for (const vr of vatActuals || []) {
    vatByYm.set(vr.period_ym, vr);
  }
  for (let m = 0; m < totalMonths; m++) {
    const ym = months[m]?.ym;
    if (!ym) continue;
    const txs = txByYm.get(ym);
    if (txs && txs.length > 0) {
      r300JsonByMonth[m] = JSON.stringify(txs.map((t) => ({ c: t.category, n: t.net_amount })));
    }
    const vr = vatByYm.get(ym);
    if (vr) {
      if (vr.cash_vat_actual !== null && vr.cash_vat_actual !== undefined) actualVatCashByMonth[m] = vr.cash_vat_actual;
      if (vr.accrual_vat_actual !== null && vr.accrual_vat_actual !== undefined) actualVatAccrualByMonth[m] = vr.accrual_vat_actual;
    }
  }

  const outgoingsResult = computeOutgoingsRollups({
    outgoingItems,
    contractorEntries,
    salariesResult,
    calcsRollups,
    nbToFindResult,
    rechargedByMonth: recoveryRow226ByMonth,
    actualMonthFlags,
    outgoingsExtraMeta: {
      nonOpIncomeByMonth: new Array(totalMonths).fill(0),
      nonOpExpenseByMonth: new Array(totalMonths).fill(0),
      r300JsonByMonth,
      actualVatCashByMonth,
      actualVatAccrualByMonth,
    },
    tenantKeyInfo,
    fyCalendar,
    windowOffsetMonths,
  });

  const performanceResult = computePerformance({
    calcsRollups,
    nbToFindResult,
    outgoingsResult,
    tenantKeyInfo,
    fyCalendar,
    perfMeta: {
      ...existingPerfMeta,
      actualMonthFlags,
    },
  });

  const vatResult = computeVat({
    calcsRollups,
    outgoingsResult,
    tenantKeyInfo,
    fyCalendar,
  });

  const cashResult = computeCash({
    calcsRollups,
    outgoingsResult,
    performanceResult,
    vatResult,
    cashAdjustments,
    tenantKeyInfo,
    fyCalendar,
    windowOffsetMonths,
  });

  return {
    fyCalendar,
    windowOffsetMonths,
    actualMonthFlags,
    calcsRollups,
    salariesResult,
    budgetResult,
    nbToFindResult,
    outgoingsResult,
    performanceResult,
    vatResult,
    cashResult,
    currentFy0,
    nextFy0,
  };
}

export function validateDemoCalcOutput({
  clientName,
  simResult,
  jobs = [],
  outgoingItems = [],
  periodTransactions = [],
  budgetItems = [],
  nbToFindRecord = null,
  currentYm,
  currentMonthIdx,
  currentFy0,
  nextFy0,
  profile = /** @type {Record<string, any>} */ ({}),
}) {
  const { performanceResult, outgoingsResult, cashResult, fyCalendar } = simResult;
  const months = fyCalendar?.months || [];
  const pRows = performanceResult?.rows || {};
  const cRows = cashResult?.rows || {};
  const revSeries = pRows.R26 || [];
  const gpSeries = pRows.R35 || [];
  const opSeries = pRows.R47 || [];
  const pipeSeries = pRows.R6 || [];

  const curSlice = (arr) => arr.slice(currentFy0 * 12, currentFy0 * 12 + 12).map((v) => Number(v) || 0);
  const nextSlice = (arr) => arr.slice(nextFy0 * 12, nextFy0 * 12 + 12).map((v) => Number(v) || 0);

  const curRev = curSlice(revSeries);
  const nextRev = nextSlice(revSeries);
  const curGp = curSlice(gpSeries);
  const nextGp = nextSlice(gpSeries);
  const curOp = curSlice(opSeries);
  const nextOp = nextSlice(opSeries);

  const sum = (arr) => arr.reduce((a, b) => a + (Number(b) || 0), 0);
  const curRevTot = round2(sum(curRev));
  const nextRevTot = round2(sum(nextRev));
  const curGpTot = round2(sum(curGp));
  const nextGpTot = round2(sum(nextGp));
  const curOpTot = round2(sum(curOp));
  const nextOpTot = round2(sum(nextOp));

  // Rolling forward cashflow from currentMonthIdx through end of Next FY (up to 16m)
  const fwdEnd = Math.min(months.length, currentMonthIdx + 16);
  const cashExcl = (cRows.R34 || []).slice(currentMonthIdx, fwdEnd).map((v) => Number(v) || 0);
  const cashIncl = (cRows.R76 || []).slice(currentMonthIdx, fwdEnd).map((v) => Number(v) || 0);
  const cashExclSlope = linearSlope(cashExcl);
  const cashInclSlope = linearSlope(cashIncl);
  const minCashExcl = cashExcl.length > 0 ? Math.min(...cashExcl) : 0;

  // Check pipeline zero in past months
  let pastPipelineMax = 0;
  for (let m = 0; m < currentMonthIdx; m++) {
    pastPipelineMax = Math.max(pastPipelineMax, Math.abs(Number(pipeSeries[m]) || 0));
  }

  // Check Making up CoS on Ayefour future months
  const muCosFuture = (outgoingsResult?.R111 || []).slice(currentMonthIdx).map((v) => Number(v) || 0);
  const muCosPast = (outgoingsResult?.R111 || []).slice(0, currentMonthIdx).map((v) => Number(v) || 0);
  const hasFutureMakingUpCos = muCosFuture.some((v) => v > 100);
  const pastMakingUpCosZero = muCosPast.every((v) => Math.abs(v) < 0.01);

  // Check transaction breakdown parity across all past months
  const txSumByYm = new Map();
  for (const tx of periodTransactions || []) {
    txSumByYm.set(tx.period_ym, round2((txSumByYm.get(tx.period_ym) || 0) + (Number(tx.net_amount) || 0)));
  }
  const expItems = (outgoingItems || []).filter((o) => o.section === "expense");
  let missingTxMonths = 0;
  let txMismatchMonths = 0;
  for (let m = 0; m < currentMonthIdx; m++) {
    const ym = months[m]?.ym;
    if (!ym) continue;
    const expSum = round2(expItems.reduce((a, it) => a + (Number(it.monthly_ym_amounts?.[ym]) || 0), 0));
    const txSum = txSumByYm.get(ym) || 0;
    if (expSum > 0 && txSum === 0) missingTxMonths++;
    else if (Math.abs(expSum - txSum) > 0.05) txMismatchMonths++;
  }

  const allJobsHaveLeadAndDate = (jobs || [])
    .filter((j) => j.tab_type === "confirmed" || (j.tab_type === "pipeline" && String(j.copied_to_confirmed || "").toLowerCase() !== "yes"))
    .every((j) => Boolean(String(j.lead_source || "").trim() && String(j.date_confirmed || "").trim()));

  const curFyYm = months[currentFy0 * 12]?.ym;
  const nextFyYm = months[nextFy0 * 12]?.ym;
  const hasCurBudget = budgetItems.some((b) => b.fy_start_ym === curFyYm && b.section === "expense");
  const hasNextBudget = budgetItems.some((b) => b.fy_start_ym === nextFyYm && b.section === "expense");
  const nbLinked = String(nbToFindRecord?.use_targets || "").toLowerCase() === "yes" && String(nbToFindRecord?.use_budget_for_targets || "").toLowerCase() === "yes";

  const checks = {
    revUpward: linearSlope(curRev) > 0 && nextRevTot > curRevTot,
    gpUpward: linearSlope(curGp) > 0 && nextGpTot > curGpTot,
    opUpward: linearSlope(curOp) > 0 && nextOpTot > curOpTot,
    linesVaried: coeffOfVariation(curRev) >= 0.02 && coeffOfVariation(curGp) >= 0.02 && coeffOfVariation(curOp) >= 0.02,
    noPastPipeline: pastPipelineMax < 0.01,
    allPastMonthsActual: actualMonthFlagsAllPast_(simResult.actualMonthFlags, currentMonthIdx),
    cashInclUpward: cashInclSlope > 0,
    cashExclDownwardPositive: cashExclSlope < 0 && minCashExcl > 10000,
    makingUpCosOk: profile?.useMakingUpCosFuture ? hasFutureMakingUpCos && pastMakingUpCosZero : true,
    transactionsReconciled: missingTxMonths === 0 && txMismatchMonths === 0,
    bookingsMetadataComplete: allJobsHaveLeadAndDate,
    budgetsAndNbReady: hasCurBudget && hasNextBudget && nbLinked,
  };

  const allPassed = Object.values(checks).every(Boolean);

  return {
    clientName,
    allPassed,
    checks,
    metrics: {
      currentYm,
      currentFyTotals: { revenueOrIncome: curRevTot, grossProfit: curGpTot, operatingProfit: curOpTot, gpMarginPct: curRevTot ? round2((curGpTot / curRevTot) * 100) : 0, opMarginPct: curRevTot ? round2((curOpTot / curRevTot) * 100) : 0 },
      nextFyTotals: { revenueOrIncome: nextRevTot, grossProfit: nextGpTot, operatingProfit: nextOpTot, gpMarginPct: nextRevTot ? round2((nextGpTot / nextRevTot) * 100) : 0, opMarginPct: nextRevTot ? round2((nextOpTot / nextRevTot) * 100) : 0 },
      cashExclSlopeMonthly: round2(cashExclSlope),
      cashInclSlopeMonthly: round2(cashInclSlope),
      minCashExcl: round2(minCashExcl),
      cashExclSeries: cashExcl.map(round2),
      cashInclSeries: cashIncl.map(round2),
      curRevSeries: curRev.map(round2),
      curGpSeries: curGp.map(round2),
      curOpSeries: curOp.map(round2),
      nextRevSeries: nextRev.map(round2),
      nextGpSeries: nextGp.map(round2),
      nextOpSeries: nextOp.map(round2),
      makingUpCosFutureMonthsActive: muCosFuture.filter((v) => v > 1).length,
      missingTxMonths,
      txMismatchMonths,
    },
  };
}

function actualMonthFlagsAllPast_(flags = [], currentMonthIdx = 0) {
  for (let m = 0; m < currentMonthIdx; m++) {
    if (String(flags[m] || "").toLowerCase() !== "actual") return false;
  }
  for (let m = currentMonthIdx; m < flags.length; m++) {
    if (String(flags[m] || "").toLowerCase() !== "forecast") return false;
  }
  return true;
}

// ============================================================================
// TOP-LEVEL DATASET GENERATOR WITH CASHFLOW OPENING/CLOSING ANCHOR CALIBRATION
// ============================================================================

export function generateDemoClientDataset({
  clientId = undefined,
  clientName = undefined,
  tenantKeyInfo = {},
  existingEmployees = [],
  existingOutgoingItems = [],
  existingTransactions = [],
  existingVatActuals = [],
  existingJobs = [],
  existingInvoices = [],
  existingExpenses = [],
  existingRetainerPeriods = [],
  existingCashAdjustments = [],
  profileOverride = null,
  mode = "monthly_rollforward",
  nowDate = new Date(),
} = {}) {
  const canonicalName = getCanonicalDemoClientName(clientName) || clientName;
  const baseProfile = DEFAULT_DEMO_CLIENT_PROFILES[canonicalName] || DEFAULT_DEMO_CLIENT_PROFILES.APPTEST;
  const profile = { ...baseProfile, ...(profileOverride || {}) };
  const isAyefour = canonicalName.toLowerCase() === "ayefour design";

  const london = getLondonParts(nowDate);
  const currentYm = london.ym;
  const dual = computeDualFyCalendars(tenantKeyInfo || {}, { now: nowDate });
  const fyCalendar = dual.pulseFyCalendar;
  const windowOffsetMonths = (Number(dual.bridgeOffsetYears) || 0) * 12;
  const months = fyCalendar?.months || [];
  const totalMonths = months.length || 36;

  let currentMonthIdx = months.findIndex((m) => m.ym === currentYm);
  if (currentMonthIdx < 0) currentMonthIdx = Math.min(totalMonths - 1, 12);
  const currentFy0 = Math.floor(currentMonthIdx / 12);
  const nextFy0 = Math.min(Math.floor(totalMonths / 12) - 1, currentFy0 + 1);

  const rand = createSeededPrng(`${canonicalName}:${currentYm}:${profile.seedSalt || 1}`);

  // 1. Jobs, Invoices, Job Expenses
  const jobsBundle = buildDemoJobsAndInvoices({
    clientId,
    clientName: canonicalName,
    existingJobs,
    existingInvoices,
    existingExpenses,
    existingRetainerPeriods,
    tenantKeyInfo,
    fyCalendar,
    currentYm,
    currentDay: london.day,
    currentMonthIdx,
    currentFy0,
    nextFy0,
    profile,
    isAyefour,
    mode,
    rand,
  });

  // 2. Employees (with exact UK payroll actuals for < currentYm)
  const employees = buildDemoEmployeesWithActuals({
    clientId,
    clientName: canonicalName,
    existingEmployees,
    tenantKeyInfo,
    fyCalendar,
    currentYm,
    currentFy0,
    nextFy0,
    windowOffsetMonths,
    isAyefour,
    mode,
  });

  // 3. Outgoings, Contractor Entries, Row 300 Transactions & VAT Actuals
  const outgBundle = buildDemoOutgoingsAndTransactions({
    clientId,
    clientName: canonicalName,
    existingOutgoingItems,
    existingTransactions,
    existingVatActuals,
    fyCalendar,
    currentYm,
    currentFy0,
    nextFy0,
    windowOffsetMonths,
    profile,
    isAyefour,
    targetMonthlyTotalByM: jobsBundle.targetMonthlyTotalByM,
    mode,
    rand,
  });

  // 4. First-pass job vectors to compute Budget & NBtoFind
  const refDateIso = nowDate instanceof Date && !Number.isNaN(nowDate.getTime())
    ? nowDate.toISOString().slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const prelimConfirmedVectors = computeJobVectors({
    jobs: jobsBundle.jobs,
    retainerPeriods: jobsBundle.retainerPeriods,
    invoices: jobsBundle.invoices,
    expenses: jobsBundle.jobExpenses,
    tenantKeyInfo,
    tabType: "confirmed",
  });
  const prelimPipelineVectors = computeJobVectors({
    jobs: jobsBundle.jobs,
    retainerPeriods: jobsBundle.retainerPeriods,
    invoices: jobsBundle.invoices,
    expenses: jobsBundle.jobExpenses,
    tenantKeyInfo,
    tabType: "pipeline",
    asOfDate: refDateIso,
  });
  const prelimCalcs = computeCalcsRollups({
    confirmedVectors: prelimConfirmedVectors,
    pipelineVectors: prelimPipelineVectors,
    tenantKeyInfo,
    fyCalendar,
  });

  const budgetBundle = buildDemoBudgetAndNbToFind({
    clientId,
    clientName: canonicalName,
    tenantKeyInfo,
    fyCalendar,
    currentYm,
    currentFy0,
    nextFy0,
    windowOffsetMonths,
    calcsRollups: prelimCalcs,
    employees,
    outgoingItems: outgBundle.outgoingItems,
    profile,
    isAyefour,
    rand,
  });

  // 5. Simulate once with clean M0 opening balance / Row 36 past actuals so Cashflow starts safely positive
  const baseSim = simulateDemoDatasetInMemory({
    tenantKeyInfo,
    jobs: jobsBundle.jobs,
    retainerPeriods: jobsBundle.retainerPeriods,
    invoices: jobsBundle.invoices,
    jobExpenses: jobsBundle.jobExpenses,
    employees,
    outgoingItems: outgBundle.outgoingItems,
    contractorEntries: outgBundle.contractorEntries,
    periodTransactions: outgBundle.periodTransactions,
    vatActuals: outgBundle.vatActuals,
    budgetItems: budgetBundle.budgetItems,
    nbToFindRecord: budgetBundle.nbToFindRecord,
    cashAdjustments: [],
    nowDate,
    currentYm,
    currentFy0,
    nextFy0,
  });

  // Calibrate M0 opening balance + prevYm Row 36 Actual closing balance so minCashExcl stays comfortably >= openingCashFloorGbp
  const fwdEnd = Math.min(totalMonths, currentMonthIdx + 14);
  const rawExclSlice = (baseSim.cashResult?.rows?.R34 || []).slice(currentMonthIdx, fwdEnd).map((v) => Number(v) || 0);
  const rawMinExcl = rawExclSlice.length > 0 ? Math.min(...rawExclSlice) : 0;
  const targetFloor = Number(profile.openingCashFloorGbp) || 75000;
  const prevM = Math.max(0, currentMonthIdx - 1);
  const currentClosingAtPrevM = Number(baseSim.cashResult?.rows?.R34?.[prevM]) || 0;
  const requiredBoost = rawMinExcl < targetFloor ? roundToNearest(targetFloor - rawMinExcl + 15000, 1000) : 0;
  const targetClosingAtPrevM = round2(Math.max(targetFloor + 45000, currentClosingAtPrevM + requiredBoost));

  // Build Row 36 Actual Closing Balances for completed months (< currentYm) + preserve M0 opening balance if any
  const cashAdjustments = [];
  const existingRow4M0 = (existingCashAdjustments || []).find((a) => Number(a.sheet_row_num) === 4 && (a.period_ym === months[0]?.ym || Number(a.sheet_col_idx) === 1));
  const m0OpenVal = round2((Number(existingRow4M0?.numeric_value ?? 65000) || 65000) + requiredBoost);
  if (months[0]?.ym) {
    cashAdjustments.push({
      id: existingRow4M0?.id || deterministicUuid(`${clientId}:cash:r4:${months[0].ym}`),
      client_id: clientId,
      client_name: canonicalName,
      sheet_row_num: 4,
      sheet_col_idx: 1,
      period_ym: months[0].ym,
      section_key: "primary",
      line_key: "Opening bank balance",
      semantic_line_key: "Opening bank balance",
      numeric_value: m0OpenVal,
      raw_value: String(m0OpenVal),
      formula: "",
      cell_note: "",
      semantic_formula: "",
      managed_by_tax_bills: false,
      managed_tax_bill_ids: [],
    });
  }

  // Re-simulate with M0 opening balance to read exact closing cash at each past month, then anchor Row 36 cleanly
  const withOpenSim = simulateDemoDatasetInMemory({
    tenantKeyInfo,
    jobs: jobsBundle.jobs,
    retainerPeriods: jobsBundle.retainerPeriods,
    invoices: jobsBundle.invoices,
    jobExpenses: jobsBundle.jobExpenses,
    employees,
    outgoingItems: outgBundle.outgoingItems,
    contractorEntries: outgBundle.contractorEntries,
    periodTransactions: outgBundle.periodTransactions,
    vatActuals: outgBundle.vatActuals,
    budgetItems: budgetBundle.budgetItems,
    nbToFindRecord: budgetBundle.nbToFindRecord,
    cashAdjustments,
    nowDate,
    currentYm,
    currentFy0,
    nextFy0,
  });

  const prevSimVal = Number(withOpenSim.cashResult?.rows?.R34?.[prevM]) || 0;
  const prevDelta = targetClosingAtPrevM - prevSimVal;

  for (let m = 0; m < currentMonthIdx; m++) {
    const ym = months[m]?.ym;
    if (!ym) continue;
    const bm = m - windowOffsetMonths;
    const sheetCol = bm >= 0 && bm < 36 ? bm + 1 : null;
    const rawR34 = Number(withOpenSim.cashResult?.rows?.R34?.[m]) || 0;
    const anchoredVal = round2(Math.max(targetFloor * 0.7, rawR34 + (m === prevM ? prevDelta : prevDelta * (m / Math.max(1, prevM)))));
    cashAdjustments.push({
      id: deterministicUuid(`${clientId}:cash:r36:${ym}`),
      client_id: clientId,
      client_name: canonicalName,
      sheet_row_num: 36,
      sheet_col_idx: sheetCol,
      period_ym: ym,
      section_key: "primary",
      line_key: "Actual closing balance",
      semantic_line_key: "Actual closing balance",
      numeric_value: anchoredVal,
      raw_value: String(anchoredVal),
      formula: "",
      cell_note: "",
      semantic_formula: "",
      managed_by_tax_bills: false,
      managed_tax_bill_ids: [],
    });
  }

  // Final simulation & validation
  const simResult = simulateDemoDatasetInMemory({
    tenantKeyInfo,
    jobs: jobsBundle.jobs,
    retainerPeriods: jobsBundle.retainerPeriods,
    invoices: jobsBundle.invoices,
    jobExpenses: jobsBundle.jobExpenses,
    employees,
    outgoingItems: outgBundle.outgoingItems,
    contractorEntries: outgBundle.contractorEntries,
    periodTransactions: outgBundle.periodTransactions,
    vatActuals: outgBundle.vatActuals,
    budgetItems: budgetBundle.budgetItems,
    nbToFindRecord: budgetBundle.nbToFindRecord,
    cashAdjustments,
    nowDate,
    currentYm,
    currentFy0,
    nextFy0,
  });

  const pipelineJobs = jobsBundle.jobs.filter((j) => j.tab_type === "pipeline");
  const nbRemainingCurFy = (simResult.nbToFindResult?.R18 || [])
    .slice(currentFy0 * 12, currentFy0 * 12 + 12)
    .reduce((a, b) => a + (Number(b) || 0), 0);
  const pipeInFyWeighted = (simResult.performanceResult?.rows?.R6 || [])
    .slice(currentFy0 * 12, currentFy0 * 12 + 12)
    .reduce((a, b) => a + (Number(b) || 0), 0);
  const curFyEndM = months[currentFy0 * 12 + 11] || months[currentMonthIdx];
  const fyLabel = curFyEndM ? `FY${String(curFyEndM.year).slice(-2)}` : "";

  const snapshotsBundle = buildDemoPipelineSnapshots({
    clientId,
    clientName: canonicalName,
    pipelineJobs,
    tenantKeyInfo,
    nbToFindByFyRemaining: round2(nbRemainingCurFy),
    pipelineInFyWeighted: round2(pipeInFyWeighted),
    fyLabel,
    nowDate,
    weeksCount: 20,
    rand,
  });

  const validation = validateDemoCalcOutput({
    clientName: canonicalName,
    simResult,
    jobs: jobsBundle.jobs,
    outgoingItems: outgBundle.outgoingItems,
    periodTransactions: outgBundle.periodTransactions,
    budgetItems: budgetBundle.budgetItems,
    nbToFindRecord: budgetBundle.nbToFindRecord,
    currentYm,
    currentMonthIdx,
    currentFy0,
    nextFy0,
    profile,
  });

  return {
    clientName: canonicalName,
    mode,
    currentYm,
    currentMonthIdx,
    currentFy0,
    nextFy0,
    fyCalendar,
    windowOffsetMonths,
    employees,
    outgoingItems: outgBundle.outgoingItems,
    contractorEntries: outgBundle.contractorEntries,
    periodTransactions: outgBundle.periodTransactions,
    vatActuals: outgBundle.vatActuals,
    jobs: jobsBundle.jobs,
    retainerPeriods: jobsBundle.retainerPeriods,
    invoices: jobsBundle.invoices,
    jobExpenses: jobsBundle.jobExpenses,
    budgetItems: budgetBundle.budgetItems,
    nbToFindRecord: budgetBundle.nbToFindRecord,
    cashAdjustments,
    pipelineSnapshots: snapshotsBundle.headers,
    pipelineSnapshotItems: snapshotsBundle.items,
    actualMonthFlags: simResult.actualMonthFlags,
    simResult,
    validation,
  };
}
