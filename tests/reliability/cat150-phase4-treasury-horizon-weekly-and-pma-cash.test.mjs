import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
/**
 * Reliability Suite: Cat 150 — Phase 4 Strategic Treasury, Horizon Switcher,
 * 13-Week Rolling Cashflow Engine, What-if Sandbox & PMA Cash Selector Fix.
 */
import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

const {
  buildAvailableCashHorizons,
  sliceCashDataForHorizon,
  propagateWaterfallDeltas,
  computeCashBasisSeries,
  normalizeCashReserveConfig,
  resolveEffectiveCashReserveAmount,
  formatCashReserveBasisText,
  summarizeBankAccountsByRole,
  formatPulseDateDmy,
  formatPulseMonthYm,
  CASH_PIPELINE_BASIS_OPTIONS,
  resolveEffectiveBasisKey,
  parseBasisKeyToScenarioState,
} = await import("../../utils/cashflowHorizonAndBasisHelper.js");

const { computePortalCashflowKpis } = await import("../../utils/portalKeyDataKpis.js");
const { normalizeComparisonMetric } = await import("../../services/figureComparisonHelper.js");
const { buildCashflowExpansionNodes } = await import("../../services/performanceExpansionHelper.js");
const { sanitizeBreakdownAccounts } = await import("../../services/cashBankBreakdownService.js");
const {
  DEFAULT_PAYMENT_DAY_PROFILE,
  learnOverheadPaymentDaysFromRecon,
  compileWeeklyCashflowModel,
} = await import("../../services/weeklyCashflowEngine.js");
const {
  extractSandboxCandidateInvoices,
  applyWhatIfSandboxToMonthly,
  applyWhatIfSandboxToWeekly,
} = await import("../../utils/cashWhatIfSandboxHelper.js");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

function makeSampleMonthlyCashData() {
  const allMonthKeys = [];
  const allMonths = [];
  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  for (let i = 0; i < 36; i++) {
    const y = 2026 + Math.floor(i / 12);
    const m = i % 12;
    allMonthKeys.push(`${y}-${String(m + 1).padStart(2, "0")}`);
    allMonths.push(`${monthNames[m]} ${String(y).slice(-2)}`);
  }
  const makeRow = (metricKey, label, vals) => ({
    metricKey,
    label,
    allRawValues: vals,
    allValues: vals.map((v) => `£${v}`),
    allNotes: vals.map(() => ""),
    rollingRawValues: vals.slice(0, 7),
    rollingValues: vals.slice(0, 7).map((v) => `£${v}`),
    rollingNotes: vals.slice(0, 7).map(() => ""),
  });
  const op = allMonthKeys.map((_, i) => 50000 + i * 2000);
  const net = allMonthKeys.map(() => 2000);
  const cl = allMonthKeys.map((_, i) => 52000 + i * 2000);
  return {
    currentMonthIdx: 1,
    currentMonth: allMonths[1],
    rollingMonths: allMonths.slice(0, 7),
    rollingMonthKeys: allMonthKeys.slice(0, 7),
    allMonths,
    allMonthKeys,
    excludingPipeline: [
      makeRow("opening_balance", "Opening balance", op),
      makeRow("net_cash_movement", "Net cash movement", net),
      makeRow("closing_balance", "Closing balance", cl),
    ],
    includingPipeline: [
      makeRow("opening_balance", "Opening balance", op),
      makeRow("net_cash_movement", "Net cash movement", net.map((v) => v + 1000)),
      makeRow("closing_balance", "Closing balance", cl.map((v, i) => v + (i + 1) * 1000)),
    ],
    treasuryMeta: {
      cashReserveConfig: { mode: "fixed", value: 55000 },
      highConfidencePipelineByYm: {
        "2026-03": { cashIn: 5000, directCostsOut: -1000, netDelta: 4000 },
      },
    },
    nbCashSeries: {
      months: allMonthKeys,
      series: {
        nb_cash_in: allMonthKeys.map((_, i) => (i === 2 ? 10000 : 0)),
        nb_direct_costs_out: allMonthKeys.map((_, i) => (i === 2 ? -2000 : 0)),
        nb_vat_delta: allMonthKeys.map((_, i) => (i === 3 ? -1600 : 0)),
        nb_net_cash_delta: allMonthKeys.map((_, i) => (i === 2 ? 8000 : i === 3 ? -1600 : 0)),
      },
    },
  };
}

test("Cat150.1: PMA CashView renders EditClientSelector only when !activeClient with valid props", () => {
  const src = readRel("components/CashView.jsx");
  assert.ok(src.includes("unwrapPortalKeyData"), "exports unwrapPortalKeyData");
  assert.ok(/\{!activeClient\s*&&\s*\([\s\S]*?<EditClientSelector/.test(src), "EditClientSelector gated behind !activeClient");
  assert.ok(!src.includes("selectedClient={"), "no unsupported selectedClient prop passed to EditClientSelector");
  assert.ok(!src.includes("onClear={"), "no unsupported onClear prop passed to EditClientSelector");
  assert.ok(src.includes('surface="pma"'), "mounts unified CashflowView with surface='pma'");
  assert.ok(src.includes("onSelectClient={handleSelectClient}"), "wires client selection callback");
});

test("Cat150.2: Horizon slicing keeps 7m verbatim and projects 13m / FY1-FY3 / high_prob / full_plan", () => {
  const base = makeSampleMonthlyCashData();
  const horizons = buildAvailableCashHorizons(base);
  assert.deepEqual(
    horizons.map((h) => h.key),
    ["7m", "13m"]
  );
  assert.strictEqual(sliceCashDataForHorizon(base, "7m"), base, "7m returns exact original reference");

  const s13 = sliceCashDataForHorizon(base, "13m");
  assert.equal(s13.rollingMonths.length, 13);
  assert.equal(s13.rollingMonthKeys[12], "2027-01");

  const fy2 = sliceCashDataForHorizon(base, "fy2");
  assert.equal(fy2.rollingMonths.length, 12);
  assert.equal(fy2.rollingMonthKeys[0], "2027-01");

  const prop = propagateWaterfallDeltas({
    baseOpeningNums: [100, 110, 120],
    baseNetNums: [10, 10, 10],
    baseClosingNums: [110, 120, 130],
    actualClosingMask: [true, false, false],
    deltasByMonth: [999, 50, -20],
  });
  assert.deepEqual(prop.closing, [110, 170, 160], "actual month 0 pinned; deltas propagate forward");

  const exclOp = base.excludingPipeline[0].rollingRawValues;
  const exclNet = base.excludingPipeline[1].rollingRawValues;
  const exclCl = base.excludingPipeline[2].rollingRawValues;
  const hp = computeCashBasisSeries({
    slicedData: base,
    basisKey: "high_prob",
    exclOpeningNums: exclOp,
    exclNetNums: exclNet,
    exclClosingNums: exclCl,
    hasActualClosingForLatest: true,
  });
  assert.equal(hp.showExcl, true);
  assert.equal(hp.showIncl, false);
  assert.equal(hp.closingNums[0], exclCl[0]);
  assert.equal(hp.closingNums[2], exclCl[2] + 4000, "high-conf delta layered cleanly onto Mar 26");
  assert.equal(hp.closingNums[3], exclCl[3] + 4000, "delta propagates into Apr 26");

  const fp = computeCashBasisSeries({
    slicedData: base,
    basisKey: "full_plan",
    inclOpeningNums: base.includingPipeline[0].rollingRawValues,
    inclNetNums: base.includingPipeline[1].rollingRawValues,
    inclClosingNums: base.includingPipeline[2].rollingRawValues,
    hasActualClosingForLatest: false,
  });
  assert.equal(fp.showExcl, false);
  assert.equal(fp.showIncl, true);
  assert.equal(fp.closingNums[2], base.includingPipeline[2].rollingRawValues[2] + 8000);
  assert.equal(fp.closingNums[3], base.includingPipeline[2].rollingRawValues[3] + 8000 - 1600);
});

test("Cat150.3: Reserve target modes, KPI headroom/breach, and bank pot roles", () => {
  assert.deepEqual(normalizeCashReserveConfig({ mode: "fixed", value: -10 }), { mode: "none", value: 0 });
  assert.equal(
    resolveEffectiveCashReserveAmount({
      reserveConfig: { mode: "months_of_overheads", value: 3 },
      overheadMonthlyOutflows: [10000, 20000, 30000],
    }),
    60000
  );

  const kpis = computePortalCashflowKpis({
    rollingMonths: ["Jan 26", "Feb 26", "Mar 26"],
    rollingMonthKeys: ["2026-01", "2026-02", "2026-03"],
    currentMonth: "Feb 26",
    currentMonthIdx: 1,
    exclClosingNums: [50000, 42000, 38000],
    exclRawNet: [0, -8000, -4000],
    reserveThreshold: 40000,
  });
  assert.equal(kpis.reserve.threshold, 40000);
  assert.equal(kpis.reserve.isBreached, true);
  assert.equal(kpis.reserve.headroom, -2000);
  assert.equal(kpis.reserve.firstBreachMonthLabel, "Mar 26");

  const sanitized = sanitizeBreakdownAccounts([
    { name: "Current", amount: 50000, accountRole: "operating" },
    { name: "VAT Saver", amount: 15000, accountRole: "tax_reserve" },
    { name: "Reserve", amount: 10000, accountRole: "savings" },
    { name: "Other", amount: 5000, accountRole: "invalid_role" },
  ]);
  assert.equal(sanitized[0].accountRole, "operating");
  assert.equal(sanitized[1].accountRole, "tax_reserve");
  assert.equal(sanitized[2].accountRole, "savings");
  assert.equal(sanitized[3].accountRole, undefined, "invalid role is omitted so legacy entries stay clean");

  const summary = summarizeBankAccountsByRole(sanitized);
  assert.equal(summary.hasRoleSplit, true);
  assert.equal(summary.operatingCash, 55000);
  assert.equal(summary.taxReserveCash, 15000);
  assert.equal(summary.savingsCash, 10000);
  assert.equal(summary.totalCash, 80000);
});

test("Cat150.4: Weekly engine learns payment days, detects intra-month troughs, and redacts Senior payroll", () => {
  const learnedDays = learnOverheadPaymentDaysFromRecon([
    { txn_date: "2026-01-28", payee: "Salaries Payroll", category: "Salaries", out_amount: 10000 },
    { txn_date: "2026-02-27", payee: "Monthly Payroll", category: "Salaries", out_amount: 10000 },
    { txn_date: "2026-03-28", payee: "Staff Payroll", category: "Wages", out_amount: 10000 },
    { txn_date: "2026-01-07", payee: "HMRC VAT Direct Debit", category: "VAT", out_amount: 4000 },
    { txn_date: "2026-02-07", payee: "HMRC VAT", category: "VAT", out_amount: 4000 },
    { txn_date: "2026-03-08", payee: "HMRC VAT", category: "VAT", out_amount: 4000 },
  ]);
  assert.ok(learnedDays instanceof Map, "returns a Map of normalized category/payee keys to median payment day");
  assert.equal(learnedDays.get("salaries"), 28);
  assert.equal(learnedDays.get("vat"), 7);
  assert.equal(DEFAULT_PAYMENT_DAY_PROFILE.netPayDay, 28);
  assert.equal(DEFAULT_PAYMENT_DAY_PROFILE.corpTaxDay, 1);

  const commonArgs = {
    todayYmd: "2026-05-01",
    openingBalance: 10000,
    paymentDayProfile: { netPayDay: 25, dividendsDay: 28, vatDdDay: 7, corpTaxDay: 1 },
    jobs: [
      {
        id: "j1",
        tab_type: "confirmed",
        customer_name: "Acme Ltd",
        job_name: "Retainer",
        vat_applicable: "No",
      },
    ],
    invoices: [
      {
        id: "inv1",
        job_id: "j1",
        amount: 20000,
        invoice_ref: "INV-101",
        send_date: "2026-05-20",
        days_to_pay: 0,
        status: "Sent",
      },
    ],
    jobExpenses: [],
    contractorEntries: [],
    outgoingItems: [],
    monthlyCashflowSeries: [
      { period_ym: "2026-05", metric_key: "R8", numeric_value: -15000 },
      { period_ym: "2026-05", metric_key: "R10", numeric_value: -3000 },
    ],
    cashAdjustmentItems: [],
  };

  const full = compileWeeklyCashflowModel({ ...commonArgs, isSeniorUser: false });
  assert.equal(full.weeks.length, 13);
  assert.ok(full.intraMonthTroughsByYm["2026-05"], "records intra-month trough for May 2026");
  const mayItems = full.weeks.flatMap((w) => w.items);
  assert.ok(mayItems.some((i) => i.category === "salaries" && i.amount === -15000), "non-senior sees salaries event");
  assert.ok(mayItems.some((i) => i.category === "dividends" && i.amount === -3000), "non-senior sees dividends event");

  const senior = compileWeeklyCashflowModel({ ...commonArgs, isSeniorUser: true });
  const seniorItems = senior.weeks.flatMap((w) => w.items);
  assert.ok(!seniorItems.some((i) => i.category === "dividends"), "senior must not receive separate dividends items");
  assert.ok(
    seniorItems.some((i) => i.id === "sal_combined_2026-05" && i.amount === -18000),
    "senior sees combined salaries+dividends line"
  );
});

test("Cat150.5: What-if sandbox shifts invoices across months/weeks and Phase 4 guards pass", () => {
  const weekly = compileWeeklyCashflowModel({
    todayYmd: "2026-05-01",
    openingBalance: 10000,
    jobs: [{ id: "j1", tab_type: "confirmed", customer_name: "Beta Corp", job_name: "Build", vat_applicable: "No" }],
    invoices: [{ id: "inv1", job_id: "j1", amount: 15000, invoice_ref: "INV-200", send_date: "2026-05-10", days_to_pay: 0, status: "Sent" }],
    jobExpenses: [],
    contractorEntries: [],
    outgoingItems: [],
    monthlyCashflowByYm: new Map(),
    cashAdjustmentItems: [],
  });
  const candidates = extractSandboxCandidateInvoices({ weeklyData: weekly });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].grossAmount, 15000);

  const monthlySim = applyWhatIfSandboxToMonthly({
    baseOpeningNums: [10000, 25000, 25000],
    baseNetNums: [15000, 0, 0],
    baseClosingNums: [25000, 25000, 25000],
    windowMonthKeys: ["2026-05", "2026-06", "2026-07"],
    invoiceShiftsById: { [candidates[0].id]: 30 },
    candidateInvoices: candidates,
  });
  assert.equal(monthlySim.hasActiveMutations, true);
  assert.deepEqual(monthlySim.sandboxClosingNums, [10000, 25000, 25000], "+30d moves £15k from May into June");

  const weeklySim = applyWhatIfSandboxToWeekly({
    weeklyData: weekly,
    invoiceShiftsById: { [candidates[0].id]: 14 },
    candidateInvoices: candidates,
  });
  assert.equal(weeklySim.hasSandboxOverlay, true);
  assert.equal(weeklySim.weeks[1].closingBalance, 10000, "week 2 balance lowered by delayed invoice");
  assert.equal(weeklySim.weeks[3].closingBalance, 25000, "week 4 balance receives shifted invoice");

  const weeklyApi = readRel("pages/api/portal/cash-weekly.js");
  for (const guard of [
    "resolveLiveSessionUser",
    "checkRateLimit",
    "resolveAuthorizedApiTenant",
    "assertClientPortalLive",
    "sanitizeSpreadsheetTerms",
  ]) {
    assert.ok(weeklyApi.includes(guard), `/api/portal/cash-weekly enforces ${guard}`);
  }

  const adjApi = readRel("pages/api/pma/cash-adjustments.js");
  assert.ok(adjApi.includes("save_treasury_settings"), "cash-adjustments API supports save_treasury_settings");

  const newUiFiles = [
    "components/cash/WeeklyCashflowView.jsx",
    "components/cash/CashWhatIfSandboxBar.jsx",
    "components/CashView.jsx",
  ];
  for (const f of newUiFiles) {
    const content = readRel(f);
    assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(content), `${f} contains zero decorative emojis`);
    assert.ok(!/google\s*sheets|importrange/i.test(content), `${f} leaks zero spreadsheet terms`);
  }
});

test("Cat150.6: d-Mmm-yy formatting, two-tier scenario selectors, 3-line graph, stacked horizon & interactive 13-week chart", () => {
  assert.equal(formatPulseDateDmy("2026-12-19"), "19-Dec-26");
  assert.equal(formatPulseDateDmy("2027-01-05"), "5-Jan-27");
  assert.equal(formatPulseDateDmy(""), "—");

  assert.equal(resolveEffectiveBasisKey("excl_pipeline", "weighted"), "confirmed");
  assert.equal(resolveEffectiveBasisKey("incl_pipeline", "weighted"), "weighted");
  assert.equal(resolveEffectiveBasisKey("incl_pipeline", "high_prob"), "high_prob");
  assert.equal(resolveEffectiveBasisKey("incl_new_business", "weighted"), "full_plan");

  assert.deepEqual(parseBasisKeyToScenarioState("confirmed"), { scenarioKey: "excl_pipeline", pipelineSubKey: "weighted" });
  assert.deepEqual(parseBasisKeyToScenarioState("weighted"), { scenarioKey: "incl_pipeline", pipelineSubKey: "weighted" });
  assert.deepEqual(parseBasisKeyToScenarioState("high_prob"), { scenarioKey: "incl_pipeline", pipelineSubKey: "high_prob" });
  assert.deepEqual(parseBasisKeyToScenarioState("full_plan"), { scenarioKey: "incl_new_business", pipelineSubKey: "weighted" });

  const weekly = compileWeeklyCashflowModel({
    todayYmd: "2026-05-01",
    openingBalance: 10000,
    jobs: [],
    invoices: [],
    jobExpenses: [],
    contractorEntries: [],
    outgoingItems: [],
    monthlyCashflowSeries: [],
    cashAdjustmentItems: [],
  });
  assert.equal(weekly.weeks[0].rangeLabel, "1-May-26 – 7-May-26");
  assert.equal(weekly.weeks[0].label, "1-May-26");

  const cashflowSrc = readRel("components/portal/CashflowView.jsx");
  assert.ok(cashflowSrc.includes('surface !== "pma"'), "hides duplicate page title inside PMA");
  assert.ok(cashflowSrc.includes("cashflow-workspace-stacked"), "stacks graph beneath table for horizons != Rolling 7m");
  assert.ok(cashflowSrc.includes("Including new business"), "renders Including new business scenario & graph series");
  assert.ok(cashflowSrc.includes("CASH_PIPELINE_BASIS_OPTIONS"), "renders conditional pipeline confidence selector");

  const weeklySrc = readRel("components/cash/WeeklyCashflowView.jsx");
  assert.ok(weeklySrc.includes("hoveredIdx"), "13-week chart includes interactive hover popup state");
  assert.ok(weeklySrc.includes("formatPulseDateDmy"), "13-week view formats dates in d-Mmm-yy");
  assert.ok(weeklySrc.includes("computeNiceAxisScale"), "13-week chart uses round-number Y-axis intervals");
  assert.ok(weeklySrc.includes("WeeklyKpiStrip"), "exports reusable WeeklyKpiStrip for top-of-page KPI placement");

  const cashApiSrc = readRel("pages/api/portal/cash.js");
  const weeklyEngineSrc = readRel("services/weeklyCashflowEngine.js");
  assert.ok(cashApiSrc.includes("computeHighConfidencePipelineByYm"), "cash API delegates 75%+ pipeline rollup to shared canonical helper");
  assert.ok(weeklyEngineSrc.includes("frac >= 0.75 - 1e-6"), "includes pipeline at 75% and above");
});

test("Cat150.7: Action row ordering, 300px table/chart height alignment, and orange-above-green SVG layering", () => {
  const cashflowSrc = readRel("components/portal/CashflowView.jsx");

  const actionsIdx = cashflowSrc.indexOf("What-if planner");
  const scenarioIdx = cashflowSrc.indexOf('aria-label="Forecast scenario"');
  const periodIdx = cashflowSrc.indexOf('aria-label="Time period"');
  assert.ok(actionsIdx > 0 && scenarioIdx > 0 && periodIdx > 0, "control sections exist");
  assert.ok(actionsIdx < scenarioIdx, "five action buttons row renders before forecast scenario selector row");
  assert.ok(scenarioIdx < periodIdx, "forecast scenario selector renders before time period selector");

  assert.match(cashflowSrc, /\.cashflow-chart-card\s*\{[^}]*height:\s*300px;/, "side-by-side chart card matches 300px unexpanded table height");
  assert.ok(cashflowSrc.includes('height: "56px"'), "thead row height is 56px");
  assert.ok(cashflowSrc.includes('height: "52px"'), "section banner row height is 52px");
  assert.ok(cashflowSrc.includes('height: "60px"'), "opening balance row height is 60px");
  assert.ok(cashflowSrc.includes('height: "62px"'), "net cash movement row height is 62px");
  assert.ok(cashflowSrc.includes('height: "68px"'), "closing balance row height is 68px");

  const nbStrokeIdx = cashflowSrc.indexOf('stroke="#0d9488"');
  const inclStrokeIdx = cashflowSrc.indexOf('stroke="#e69138"');
  assert.ok(nbStrokeIdx > 0 && inclStrokeIdx > 0, "both NB teal and incl. pipeline amber strokes exist");
  assert.ok(nbStrokeIdx < inclStrokeIdx, "orange incl. pipeline line paints above green NB line");

  const cyNbCircleIdx = cashflowSrc.indexOf("cy={cyNb}");
  const cyInCircleIdx = cashflowSrc.indexOf("cy={cyIn}");
  assert.ok(cyNbCircleIdx > 0 && cyInCircleIdx > 0, "both NB and incl. pipeline circle markers exist");
  assert.ok(cyNbCircleIdx < cyInCircleIdx, "orange incl. pipeline circle marker paints above green NB marker");
  assert.ok(cashflowSrc.includes("hasNewBusinessSeriesDiff"), "gates NB emphasis/area when NB matches incl. pipeline");
});

test("Cat150.8: Mmm-yy formatting, 13-week title removal, 1:1 chart resize, bank month default & reserve persistence", () => {
  assert.equal(formatPulseMonthYm("2026-04"), "Apr-26");
  assert.equal(formatPulseMonthYm("Apr 26"), "Apr-26");
  assert.equal(formatPulseMonthYm("Nov 2026"), "Nov-26");
  assert.equal(formatPulseMonthYm("2027-01-15"), "Jan-27");
  assert.equal(formatPulseMonthYm(""), "—");

  const weeklySrc = readRel("components/cash/WeeklyCashflowView.jsx");
  assert.ok(!weeklySrc.includes("13-week balance curve"), "13-week chart title removed");

  const cashAdjApiSrc = readRel("pages/api/pma/cash-adjustments.js");
  assert.match(
    cashAdjApiSrc,
    /upsertTenantKeyInfo\(\s*\{[\s\S]*?clientId[\s\S]*?\},\s*patch,\s*\{\s*supabase:\s*sb\s*\}\s*\)/,
    "save_treasury_settings calls upsertTenantKeyInfo with 3 positional args"
  );
  assert.ok(cashAdjApiSrc.includes("hasActualValue"), "buildActualClosingByMonth computes hasActualValue");
  assert.ok(cashAdjApiSrc.includes("isPreviousMonth"), "buildActualClosingByMonth exposes isPreviousMonth");

  const roleExtSrc = readRel("components/cash/CashRoleExtensions.jsx");
  assert.ok(roleExtSrc.includes("resolveLatestClosedYm"), "resolves latest closed month <= currentYm instead of FY3");
  assert.ok(!roleExtSrc.includes("Object.keys(meta.actualClosingByMonth || {}).sort().reverse()[0]"), "does not default bank modal to last FY3 month");

  const drawerSrc = readRel("components/cash/CashAdjustmentsDrawer.jsx");
  assert.ok(drawerSrc.includes('useState("forecast")'), "adjustments drawer defaults to forecast months");
  assert.ok(drawerSrc.includes("formatPulseMonthYm"), "adjustments drawer formats months as Mmm-yy");
  assert.ok(drawerSrc.includes("Reconciled to actual bank total"), "clarifies legacy closed-month pin titles");

  const cashflowSrc = readRel("components/portal/CashflowView.jsx");
  assert.ok(cashflowSrc.includes("ResizeObserver"), "monthly chart tracks live container box via ResizeObserver");
  assert.ok(cashflowSrc.includes("chartContainerRef"), "binds ResizeObserver ref to SVG wrapper");
  assert.ok(cashflowSrc.includes("formatPulseMonthYm"), "monthly table and chart format months as Mmm-yy");
});

test("Cat150.9: Reserve basis tooltip text, Tax transfers label, clean flat-row adj label, and PMA title-bar portal", () => {
  assert.equal(
    formatCashReserveBasisText({ mode: "months_of_overheads", value: 3 }, { reserveThreshold: 60000 }),
    "3 × monthly outgoings (£20,000/mo avg)"
  );
  assert.equal(
    formatCashReserveBasisText({ mode: "fixed", value: 50000 }),
    "Fixed cash buffer (£50,000)"
  );
  assert.equal(formatCashReserveBasisText({ mode: "none", value: 0 }), "");

  assert.equal(normalizeComparisonMetric("Tax transfers", { isCash: true }).metricKey, "cash_taxes");

  const nodes = buildCashflowExpansionNodes({
    ddType: "cashTaxes",
    rollingMonths: ["Oct-26", "Nov-26"],
    parentValues: [-5000, -10478],
    getBreakdown: (m) => ({
      baseItems: [{ title: "VAT", amount: m === 0 ? -5000 : -8000 }],
      adjTotal: m === 0 ? 0 : -2478,
    }),
    getNote: (m) => (m === 0 ? "Oct 26 VAT transfer not made" : ""),
    sectionKey: "excl",
  });
  const adjNode = nodes.find((n) => n.isAdjustment);
  assert.ok(adjNode, "emits flat-row manual adjustment node");
  assert.equal(adjNode.label, "Manual adjustment", "does not bake single-month note into multi-month row label");

  const cashflowSrc = readRel("components/portal/CashflowView.jsx");
  assert.ok(cashflowSrc.includes("Tax transfers"), "supports Tax transfers label in Transfers mode");
  assert.ok(cashflowSrc.includes("reserveBasisText"), "renders reserve basis tooltip text on chart");
  assert.ok(cashflowSrc.includes("createPortal(renderUtilityIcons"), "portals utility icons into PMA header");
  assert.ok(cashflowSrc.includes("cleanCashCellNoteText"), "cleans duplicate [Note: ...] wrappers and template hints");

  const cashViewSrc = readRel("components/CashView.jsx");
  assert.ok(cashViewSrc.includes("setPmaHeaderActionsEl"), "mounts utility icons slot inside PMA page title bar");
  assert.ok(cashViewSrc.includes("pmaHeaderActionsEl={pmaHeaderActionsEl}"), "passes portal slot to CashflowView");
});

test("Cat150.10: Sub-zero-only trough badge, fixed scenario column widths, and Weighted / All 75%+ labels", () => {
  assert.deepEqual(
    CASH_PIPELINE_BASIS_OPTIONS.map((o) => o.label),
    ["Weighted", "All 75%+"]
  );

  const cashflowSrc = readRel("components/portal/CashflowView.jsx");
  assert.ok(!cashflowSrc.includes("dipsReserve"), "Low badge triggers only on sub-zero intra-month dips");
  assert.ok(cashflowSrc.includes("var(--cf-first-col-w, 204px)"), "locks first column width across scenarios");
  assert.ok(cashflowSrc.includes("var(--cf-month-col-w, 88px)"), "locks month column widths across scenarios");
  assert.ok(!cashflowSrc.includes('width: "max-content"'), "uses definite table width so table-layout: fixed applies");
  assert.ok(cashflowSrc.includes("Including pipeline — all 75%+"), "banner displays All 75%+ wording");
});
