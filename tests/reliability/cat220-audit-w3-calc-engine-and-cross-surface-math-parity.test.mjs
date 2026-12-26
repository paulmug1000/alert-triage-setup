import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { normalizePercentPoints } from "../../services/figureComparisonHelper.js";
import { compileAccountingPaymentsToTranches } from "../../utils/paymentTranchesEngine.js";
import { parseDateToExcelSerial } from "../../services/calcEngine/jobVectors.js";
import { parseStarterPlDate } from "../../utils/starterPlCalc.js";
import { computeTaxesKpiSummary } from "../../utils/taxesKpiHelper.js";
import { recomputeScenarioBelowOperatingProfit } from "../../utils/corpTaxCalcHelper.js";
import { decomposeAutoCommissionItem } from "../../services/cashAdjustmentsDecomposer.js";
import { reconcileScheduleForJobMutation } from "../../utils/jobRecognitionScheduleEngine.js";
import { computeExpectedCashAdjustmentsForTaxType } from "../../services/taxBillsService.js";
import { getBudgetFyMetaCols } from "../../utils/budgetCalcHelper.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("Cat220 W3: normalizePercentPoints does not multiply [-1.5, +1.5] pp values by 100 when disp is empty (B02b-04)", () => {
  assert.equal(normalizePercentPoints(1.2, ""), 1.2);
  assert.equal(normalizePercentPoints(-0.8, ""), -0.8);
  assert.equal(normalizePercentPoints(15.4, ""), 15.4);
  assert.equal(normalizePercentPoints(0.15, "15%"), 15);
});

test("Cat220 W3: compileAccountingPaymentsToTranches drops spurious negative residual on £0-due invoice & keeps mixed-VAT gross (B02a-F5)", () => {
  const paidRes = compileAccountingPaymentsToTranches({
    parentNetAmount: 100,
    parentGrossAmount: 120,
    vatRate: 0.2,
    vatApplicable: true,
    payments: Array.from({ length: 6 }, (_, i) => ({
      paymentId: `p${i}`,
      date: `2026-01-0${i + 1}`,
      amount: 20,
    })),
    amountPaidGross: 120,
    amountDueGross: 0,
  });
  assert.equal(paidRes.tranches.filter((t) => t.trancheKind === "remaining_balance").length, 0);

  const mixedRes = compileAccountingPaymentsToTranches({
    parentNetAmount: 1000,
    parentGrossAmount: 1100,
    vatRate: 0.2,
    vatApplicable: true,
    payments: [{ paymentId: "p1", date: "2026-02-01", amount: 550 }],
    amountPaidGross: 550,
    amountDueGross: 550,
  });
  const leg0 = mixedRes.tranches[0];
  assert.equal(leg0.amountNet, 500);
  assert.equal(leg0.amountVat, 50);
  assert.equal(leg0.amountGross, 550);
});

test("Cat220 W3: parseDateToExcelSerial parses date-only human strings in UTC (B01-16) & starterPlCalc supports YYYY-MM (B02c-09)", () => {
  assert.equal(parseDateToExcelSerial("May 15, 2026"), parseDateToExcelSerial("2026-05-15"));
  const dt = parseStarterPlDate("2027-06");
  assert.ok(dt instanceof Date);
  assert.equal(dt.getFullYear(), 2027);
  assert.equal(dt.getMonth(), 5);
});

test("Cat220 W3: taxesKpiHelper uses statutory +2m VAT and +10m CT due dates (B02a-F4)", () => {
  const kpi = computeTaxesKpiSummary({
    todayYm: "2026-05",
    vatScheme: "Accrual",
    fyConfigs: [
      {
        id: "fy1",
        label: "FY26",
        fyStartYm: "2025-04",
        monthCols: Array.from({ length: 12 }, (_, i) => {
          const abs = 2025 * 12 + 3 + i;
          return { year: Math.floor(abs / 12), monthIdx: abs % 12, label: `M${i + 1}` };
        }),
      },
    ],
    defaultFyIndex: 0,
    sections: [
      {
        key: "total",
        vatReturnTotalsByFy: {
          fy1: {
            groups: [
              {
                periodStartAbs: 2026 * 12 + 0,
                periodEndAbs: 2026 * 12 + 2, // Jan-Mar 2026 -> due 2026-05
                periodLabel: "Jan–Mar 26",
                total: 5000,
              },
            ],
          },
        },
      },
    ],
    corpTax: {
      unifiedByFy: {
        fy1: {
          monthStatuses: new Array(12).fill("Actual"),
          modelledTaxMonths: new Array(12).fill(1000),
          modelledTaxTotal: 12000,
          effectiveRatePct: 19,
        },
      },
    },
    taxBills: null,
  });
  assert.equal(kpi.nextVatReturn?.dueYm, "2026-05");
  assert.equal(kpi.corpTaxYtd?.dueLabel, "Jan 27");
});

test("Cat220 W3: corpTaxCalcHelper returns £0 CT on still-loss-making restricted scenario months (B02c-06)", () => {
  const restricted = recomputeScenarioBelowOperatingProfit({
    baseBop: {
      fyId: "fy2",
      isBudget: false,
      dividendsRedacted: true,
      actualMonthsCount: 0,
      effectiveRate: 0.25,
      operatingProfitMonths: new Array(12).fill(-20000),
      modelledTaxMonths: new Array(12).fill(0),
      nonOpIncomeMonths: new Array(12).fill(0),
      nonOpExpenseMonths: new Array(12).fill(0),
      monthStatuses: new Array(12).fill("Forecast"),
    },
    scenarioRevenueMonths: new Array(12).fill(10000),
    scenarioOperatingProfitMonths: new Array(12).fill(-10000),
  });
  assert.equal(restricted.modelledTaxTotal, 0);
});

test("Cat220 W3: decomposeAutoCommissionItem Subcase 1 resets pin_total to delta (B02a-F8)", () => {
  const res = decomposeAutoCommissionItem({
    item: {
      id: "a1",
      client_id: "c1",
      target_row_key: "salaries_adjustment",
      period_ym: "2026-06",
      effect_mode: "pin_total",
      amount: 500,
      client_note: "[Auto Commission Cash: 500]",
      source_kind: "manual",
    },
  });
  assert.equal(res?.action, "update_in_place");
  assert.equal(res?.patch?.effect_mode, "delta");
});

test("Cat220 W3: reconcileScheduleForJobMutation keeps closed_pin on downward direct-cost revision (B02b-09)", () => {
  const res = reconcileScheduleForJobMutation({
    existingScheduleRows: [
      { period_ym: "2026-01", revenue_mode: "closed_pin", revenue_amount: 5000, direct_cost_mode: "closed_pin", direct_cost_amount: 2000 },
      { period_ym: "2026-02", revenue_mode: "auto", revenue_amount: 5000, direct_cost_mode: "auto", direct_cost_amount: 2000 },
    ],
    prevJob: { tab_type: "confirmed", job_type: "Project", start_date: "2026-01-01", end_date: "2026-02-28", revenue: 10000, direct_costs: 4000, direct_cost_phasing_mode: "custom_schedule" },
    nextJob: { tab_type: "confirmed", job_type: "Project", start_date: "2026-01-01", end_date: "2026-02-28", revenue: 10000, direct_costs: 1500, direct_cost_phasing_mode: "custom_schedule" },
    reconciledThroughYm: "2026-01",
    spreadMethod: "EvenByMonth",
  });
  assert.ok(res && Array.isArray(res.scheduleRows));
  const m1 = res.scheduleRows.find((r) => r.periodYm === "2026-01");
  const m2 = res.scheduleRows.find((r) => r.periodYm === "2026-02");
  assert.equal(m1.directCostMode, "closed_pin");
  assert.equal(m1.directCostAmount, 2000);
  assert.equal(m2.directCostAmount, -500);
});

test("Cat220 W3: computeExpectedCashAdjustmentsForTaxType emits paired Row 64 secondary VAT adjustment (B01-02)", () => {
  const plan = computeExpectedCashAdjustmentsForTaxType({
    taxType: "vat",
    bills: [
      {
        id: "b1",
        taxType: "vat",
        status: "confirmed",
        periodKey: "2026-01..2026-03",
        periodLabel: "Jan–Mar 26",
        defaultDueYm: "2026-05",
        actualAmount: 11000,
        cashflowMode: "standard",
        paymentSchedule: [{ id: "i1", payment_ym: "2026-05", amount: 11000 }],
      },
    ],
    isTransfersMode: false,
    fyCalendar: { months: [{ ym: "2026-05" }] },
    bridgeFyCalendar: { months: [{ ym: "2026-05" }] },
    existingAdjustments: [],
  });
  assert.equal(plan.adjRowNum, 22);
  assert.equal(plan.secondaryAdjRowNum, 64);
  assert.equal(plan.secondaryDesiredByYm.get("2026-05")?.semanticFormula, "=-11000.00-@{cash.secondary.vat_incl_pipeline}");
});

test("Cat220 W3: computeJobVectors applies job fxMult to unsynced foreign children without double-converting synced rows (B01-07)", async () => {
  const { computeJobVectors } = await import("../../services/calcEngine/jobVectors.js");
  const vecs = computeJobVectors({
    jobs: [
      {
        id: "j_fx",
        tab_type: "confirmed",
        job_type: "Project",
        customer_name: "Euro Client",
        job_name: "FX Project",
        revenue: 10000,
        direct_costs: 2000,
        currency_code: "EUR",
        fx_rate: 0.85,
        vat_applicable: "No",
        start_date: "2026-04-01",
        end_date: "2026-04-30",
      },
    ],
    invoices: [
      {
        id: "inv_unsynced",
        job_id: "j_fx",
        tab_type: "confirmed",
        amount: 6000,
        send_date: "2026-04-01",
        days_to_pay: 0,
      },
      {
        id: "inv_synced",
        job_id: "j_fx",
        tab_type: "confirmed",
        accounting_invoice_id: "xero-123",
        amount: 3400,
        send_date: "2026-04-15",
        days_to_pay: 0,
      },
    ],
    expenses: [],
    tenantKeyInfo: { primary_currency: "GBP", vat_rate: 0.2 },
    tabType: "confirmed",
  });
  const totalCash = (vecs || []).reduce((s, v) => {
    const invSum = (v.invoiceStreams || []).reduce((is, st) => is + (Number(st?.cashGross?.amount) || 0), 0);
    return s + invSum;
  }, 0);
  // 6000 * 0.85 (unsynced EUR) + 3400 * 1 (already synced GBP) = 5100 + 3400 = 8500
  assert.equal(Math.round(totalCash * 100) / 100, 8500);
});

test("Cat220 W3: getBudgetFyMetaCols supports FY4+ (B02b-10) & structural invariants", () => {
  const fy4 = getBudgetFyMetaCols(3, true);
  assert.equal(fy4.fyIdx, 3);
  assert.equal(fy4.monthStartCol, 51);
  assert.equal(fy4.totalCol, 64);

  assert.match(readSrc("services/metricSeriesService.js"), /const NUM_BUDGET_ROWS = 49;/);
  assert.match(readSrc("services/leadSourceAnalysisService.js"), /tenantKeyInfo\?\.primary_currency/);
  assert.match(readSrc("services/unifiedRetainerService.js"), /const targetDc = cp\.expectsInvoice \? cp\.expectedGroupDirectCosts : 0;/);
  assert.match(readSrc("services/commissionsPortalModelsService.js"), /Retain 0% pipeline jobs/);
  assert.match(readSrc("services/accountingCrossCheckService.js"), /yeDeltas\?\.depreciationNetDeltaByYm/);
  assert.match(readSrc("services/portalDirectCostsService.js"), /entryId:\s*ce\.id/);
});
