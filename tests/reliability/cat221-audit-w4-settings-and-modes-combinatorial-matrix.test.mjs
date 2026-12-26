import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { computeNbToFindCashflowSeries } from "../../services/calcEngine/nbCashSeriesCalc.js";
import { normalizeApPaymentRunConfig } from "../../utils/expensePaymentDateEngine.js";
import { buildDepreciationFyList } from "../../utils/depreciationTreatmentHelpers.js";
import { resolveInvoicePaymentDates } from "../../utils/invoicePaymentDateEngine.js";
import { computeExpensesOverheadsKpis, computeSalariesAndDividendsKpis } from "../../utils/portalKeyDataKpis.js";
import { computeJobVectors } from "../../services/calcEngine/jobVectors.js";

const ROOT = path.resolve(process.cwd());

test("Cat221 W4: nbCashSeriesCalc subtracts nb23 when useGpNo or making_up_cos_pct=0 & rejects unknown profit_share_payment (B03-03, B03-15)", () => {
  const baseArgs = {
    fyCalendar: { months: Array.from({ length: 12 }, (_, i) => ({ ym: `2026-${String(i + 1).padStart(2, "0")}` })) },
    tenantKeyInfo: {
      revenue_or_income_mode: "Revenue",
      direct_costs_mode: "Contractors",
      use_gross_profit_method: "No",
      making_up_cos_pct: 0.4,
      profit_share_pct: 0.2,
      profit_share_accrual: "Monthly",
      profit_share_payment: "Monthly",
      vat_rate: 0.2,
    },
    nbToFindResult: {
      R18: [10000, ...new Array(11).fill(0)],
      R23: [3000, ...new Array(11).fill(0)],
    },
  };
  const res = computeNbToFindCashflowSeries(baseArgs);
  // prePsOp = 10000 - 3000 = 7000; deltaPs = 7000 * 0.2 = 1400
  assert.equal(Math.round(res.series.nb_profit_share_delta[0] * 100) / 100, -1400);

  // Unknown profit_share_payment string yields 0 payout (not YearlyM12 fallback)
  const unknownPs = computeNbToFindCashflowSeries({
    ...baseArgs,
    tenantKeyInfo: { ...baseArgs.tenantKeyInfo, profit_share_payment: "Quarterly" },
  });
  assert.ok(unknownPs.series.nb_profit_share_delta.every((v) => v === 0));
});

test("Cat221 W4: normalizeApPaymentRunConfig defaults monthDays to [28] matching UI (B03-12, B15a-10)", () => {
  const cfg = normalizeApPaymentRunConfig({ mode: "monthly_days" });
  assert.deepEqual(cfg.monthDays, [28]);
  const pillSrc = fs.readFileSync(path.join(ROOT, "components/portal/directCosts/ApPaymentRunSchedulePill.jsx"), "utf8");
  const panelSrc = fs.readFileSync(path.join(ROOT, "components/AutomationSettingsPanel.jsx"), "utf8");
  assert.ok(pillSrc.includes(": [28]"), "ApPaymentRunSchedulePill must default monthDays to [28]");
  assert.ok(panelSrc.includes("monthDays: [28]"), "AutomationSettingsPanel must default monthDays to [28]");
});

test("Cat221 W4: buildDepreciationFyList supports >6 FYs up to 15 (B02c-11)", () => {
  const list = buildDepreciationFyList("2025-01-01", { fyCount: 10 });
  assert.equal(list.length, 10);
});

test("Cat221 W4: invoicePaymentDateEngine does not treat legacy unsourced 30-day slot as override over due_date terms (B02b-13)", () => {
  const res = resolveInvoicePaymentDates({
    expectedPaymentDateMode: "terms",
    sendDateYmd: "2026-04-01",
    acctDueDateYmd: "2026-05-16",
    existingDaysToPay: 30,
    storedPaymentDateSource: "",
    defaultDaysToPay: 14,
    hasAttachedJobSlot: true,
    todayYmd: "2026-04-02",
  });
  assert.equal(res.effectivePaymentDateYmd, "2026-05-16");
});

test("Cat221 W4: portalKeyDataKpis splits overheads by (1 - deliveryPct) and respects useGrossProfitMethod='No' (B02b-05)", () => {
  const oh = computeExpensesOverheadsKpis({
    expenses: [
      {
        name: "Split software",
        isDelivery: true,
        deliveryPct: "50%",
        allocations: { 1: new Array(12).fill("1000") },
      },
    ],
    headers: { 1: Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}-01`) },
    monthYms: { 1: Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`) },
    selectedYear: 1,
    todayYmd: "2026-01-15",
    useGrossProfitMethod: "Yes",
  });
  // 50% overhead share of 1000 = 500
  assert.equal(Math.round(oh.thisMonth.netAmount), 500);

  const sal = computeSalariesAndDividendsKpis({
    employees: [
      { name: "Dev", fteSalaryNum: 60000, fte: "1", deliveryPct: "100%", startDate: "2020-01-01" },
      { name: "Admin", fteSalaryNum: 60000, fte: "1", deliveryPct: "0%", startDate: "2020-01-01" },
    ],
    outgoingsMeta: {
      salariesDel: [new Array(12).fill(10000)],
      salariesNonDel: [new Array(12).fill(0)],
    },
    monthYms: { 1: Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`) },
    headers: { 1: Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}-01`) },
    selectedYear: 1,
    todayYmd: "2026-01-15",
    useGrossProfitMethod: "No",
  });
  assert.equal(Math.round(sal.deliverySplit.deliveryTotal), 60000);
  assert.equal(Math.round(sal.deliverySplit.nonDeliveryTotal), 60000);
});

test("Cat221 W4: jobVectors restricts compiledSchedule to projects and honors custom_schedule when uneven_split=No (B03-06, B03-14)", () => {
  const vecs = computeJobVectors({
    jobs: [
      {
        id: "j_ret",
        tab_type: "confirmed",
        job_type: "Retainer",
        customer_name: "Acme",
        job_name: "Ret",
        revenue: 2000,
        start_date: "2026-01-01",
        end_date: "2050-12-31",
        no_end_date: true,
        field_notes: { _recognitionSchedule: { rows: [{ period_ym: "2026-01", revenue_mode: "locked_amount", revenue_amount: 500 }] } },
      },
      {
        id: "j_proj",
        tab_type: "confirmed",
        job_type: "Project",
        customer_name: "Acme",
        job_name: "Proj",
        revenue: 10000,
        direct_costs: 0,
        start_date: "2026-01-28",
        end_date: "2026-02-28",
        recognition_mode: "custom_schedule",
      },
    ],
    jobRecognitionSchedules: [
      { job_id: "j_proj", period_ym: "2026-01", revenue_mode: "locked_amount", revenue_amount: 3000 },
      { job_id: "j_proj", period_ym: "2026-02", revenue_mode: "locked_amount", revenue_amount: 7000 },
    ],
    tenantKeyInfo: { uneven_split: "No", revenue_spread_method: "EvenByDay", date_adjustment_rules: { projectStartDate: "5-day adjust" } },
    tabType: "confirmed",
  });
  const retVec = vecs.find((v) => v.jobId === "j_ret");
  const projVec = vecs.find((v) => v.jobId === "j_proj");
  assert.equal(retVec.hasCompiledCustomSchedule, false);
  assert.equal(projVec.hasCompiledCustomSchedule, true);
  assert.equal(projVec.splitMap.get("jan-26"), 3000);
});

test("Cat221 W4: static invariants for B03-11, B03-13, B03-17, B03-18, B03-19, B15a-02", () => {
  const synthSrc = fs.readFileSync(path.join(ROOT, "services/sheetBridge/sheetBridgeCalcsSynthesizer.js"), "utf8");
  assert.ok(synthSrc.includes("amSerial === NO_END_DATE_SERIAL || Boolean(src.no_end_date)"));
  const ytdSrc = fs.readFileSync(path.join(ROOT, "components/portal/PerformanceYTDView.jsx"), "utf8");
  assert.ok(ytdSrc.includes('lbl.includes("outgoings as %")'));
  const monthSrc = fs.readFileSync(path.join(ROOT, "components/portal/MonthView.jsx"), "utf8");
  assert.ok(monthSrc.includes("isNoGrossProfitMode={isNoGrossProfitMode}"));
  const pdsSrc = fs.readFileSync(path.join(ROOT, "services/portalDataService.js"), "utf8");
  const mssSrc = fs.readFileSync(path.join(ROOT, "services/metricSeriesService.js"), "utf8");
  assert.ok(pdsSrc.includes("const isNoGrossProfitMode"));
  assert.ok(mssSrc.includes("const isNoGrossProfitMode"));
  const yeSrc = fs.readFileSync(path.join(ROOT, "components/expenses/YeJournalReviewModal.jsx"), "utf8");
  assert.ok(yeSrc.includes("fixed monthly depreciation is active"));
});
