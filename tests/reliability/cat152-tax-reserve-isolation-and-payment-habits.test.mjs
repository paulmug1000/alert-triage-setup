import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeCustomerStatsKey,
  aggregateCustomerPaymentStats,
} from "../../services/customerPaymentStatsService.js";
import {
  normalizeCustomerHabitKey,
  extractSandboxCandidateInvoices,
  buildHabitShiftsMap,
} from "../../utils/cashWhatIfSandboxHelper.js";
import {
  summarizeBankAccountsByRole,
  resolveOperatingCashAccounts,
} from "../../utils/cashflowHorizonAndBasisHelper.js";
import {
  buildRow36FormulaFromAccounts,
  resolveMonthlyBankBreakdown,
} from "../../services/cashBankBreakdownService.js";
import { computeTaxPotAdequacySummary } from "../../services/taxBillsService.js";

test("Cat152.1: normalizeCustomerStatsKey and normalizeCustomerHabitKey match identically across corporate suffixes", () => {
  const pairs = [
    ["DIVERTIMENTI LIMITED", "Divertimenti"],
    ["PRIMAL STRENGTH LIMITED", "Primal Strength"],
    ["By Suzannah Ltd", "By Suzannah"],
    ["Accelerated Manufacturing Solutions, Inc.", "Accelerated Manufacturing Solutions"],
    ["Bodywise (UK) Ltd", "Bodywise"],
    ["GLOWWA BEAUTY LTD", "Glowwa Beauty"],
  ];

  for (const [a, b] of pairs) {
    assert.equal(
      normalizeCustomerStatsKey(a),
      normalizeCustomerStatsKey(b),
      `Stats key mismatch for ${a} vs ${b}`
    );
    assert.equal(
      normalizeCustomerHabitKey(a),
      normalizeCustomerHabitKey(b),
      `Habit key mismatch for ${a} vs ${b}`
    );
    assert.equal(
      normalizeCustomerStatsKey(a),
      normalizeCustomerHabitKey(b),
      `Cross-module key mismatch for ${a} vs ${b}`
    );
  }
});

test("Cat152.2: aggregateCustomerPaymentStats parses Xero /Date(...)/ and 5-digit Excel serial dates", () => {
  // Excel serial 46342 = 2026-11-16 UTC; 46356 = 2026-11-30 UTC (+14d)
  // /Date(1796947200000+0000)/ = 2026-12-11 UTC (+25d from issue)
  const paidRows = [
    {
      contact_name: "DIVERTIMENTI LIMITED",
      issue_date: "46342",
      due_date: "46356",
      fully_paid_date: "/Date(1796947200000+0000)/",
      status: "PAID",
      invoice_type: "ACCREC",
      record_kind: "invoice",
      total: 4200,
    },
    {
      contact_name: "Accelerated Manufacturing Solutions, Inc.",
      issue_date: 46300,
      due_date: 46330,
      fully_paid_date: "/Date(1794614400000)/",
      status: "PAID",
      invoice_type: "ACCREC",
      record_kind: "invoice",
      total: 1800,
    },
  ];

  const stats = aggregateCustomerPaymentStats(paidRows, {
    referenceDate: new Date("2026-12-19T00:00:00Z"),
    lookbackMonths: 18,
  });

  assert.equal(stats.divertimenti?.sampleCount, 1);
  assert.equal(stats.divertimenti?.medianDaysToPay, 25);
  assert.equal(stats.divertimenti?.avgSlippageDays, 11);
  assert.equal(stats["accelerated manufacturing solutions"]?.sampleCount, 1);
  assert.equal(stats["accelerated manufacturing solutions"]?.medianDaysToPay, 40);

  const candidates = extractSandboxCandidateInvoices({
    rawWeeklyRoot: {
      upcomingUnpaidInvoices: [
        {
          id: "inv-1",
          customerName: "Divertimenti",
          grossAmount: 4200,
          weightedGrossAmount: 4200,
          confirmedGrossAmount: 4200,
          assumedDaysToPay: 14,
          expectedDateYmd: "2027-01-15",
          isPipeline: false,
        },
        {
          id: "inv-2",
          customerName: "Accelerated Manufacturing Solutions, Inc.",
          grossAmount: 1800,
          weightedGrossAmount: 1800,
          confirmedGrossAmount: 1800,
          assumedDaysToPay: 30,
          expectedDateYmd: "2027-01-20",
          isPipeline: false,
        },
      ],
    },
    basisKey: "weighted",
    statsByCustomer: stats,
    defaultDaysToPay: 30,
  });

  const habit = buildHabitShiftsMap(candidates);
  assert.equal(habit.matchedCount, 2);
  assert.equal(habit.shiftsById["inv-1"], 11);
  assert.equal(habit.shiftsById["inv-2"], 10);
});

test("Cat152.3: 3-bucket Tax reserve isolation excludes tax_reserve from operating cashflow in Transfers mode", () => {
  const accounts = [
    { name: "Main Current", accountId: "op-1", amount: 50000, accountRole: "operating" },
    { name: "Reserve Saver", accountId: "sav-1", amount: 25000, accountRole: "savings" },
    { name: "Tax Pot", accountId: "tax-1", amount: 40000, accountRole: "tax_reserve" },
  ];

  const pot = summarizeBankAccountsByRole(accounts, []);
  assert.equal(pot.operatingCash, 50000);
  assert.equal(pot.savingsCash, 25000);
  assert.equal(pot.taxReserveCash, 40000);
  assert.equal(pot.operatingAndSavingsCash, 75000);
  assert.equal(pot.totalCash, 115000);
  assert.equal(pot.hasRoleSplit, true);

  const transfersSplit = resolveOperatingCashAccounts(accounts, { isTransfersMode: true });
  assert.equal(transfersSplit.operatingTotal, 75000);
  assert.equal(transfersSplit.taxReserveTotal, 40000);
  assert.equal(transfersSplit.fullTotal, 115000);
  assert.equal(transfersSplit.operatingAccounts.length, 2);

  const stdSplit = resolveOperatingCashAccounts(accounts, { isTransfersMode: false });
  assert.equal(stdSplit.operatingTotal, 115000);
  assert.equal(stdSplit.operatingAccounts.length, 3);

  assert.equal(
    buildRow36FormulaFromAccounts(accounts, { excludeTaxReserve: true }),
    "=50000+25000"
  );
  assert.equal(
    buildRow36FormulaFromAccounts(accounts, { excludeTaxReserve: false }),
    "=50000+25000+40000"
  );

  // resolveMonthlyBankBreakdown treats Row 36 matching operating subtotal as reconciled
  const resolved = resolveMonthlyBankBreakdown({
    monthKey: "2026-11",
    cellNumericValue: 75000,
    hasCellValue: true,
    formula: "=50000+25000",
    storedEntry: { monthKey: "2026-11", accounts },
    configuredBankAccounts: accounts,
  });
  assert.equal(resolved.matchesCell, true);
  assert.equal(resolved.operatingTotal, 75000);
  assert.equal(resolved.total, 115000);
});

test("Cat152.4: computeTaxPotAdequacySummary compares Tax reserve pot against accrued unpaid VAT + Corp tax", () => {
  const taxSchedule = {
    vatBills: [
      // Completed quarter not yet due (due Jan 2027, asOf Nov 2026) -> 100% accrued unpaid
      {
        periodStartYm: "2026-09",
        periodEndYm: "2026-11",
        defaultDueYm: "2027-01",
        modelledAmount: 18000,
        isPlaceholder: false,
        existingBill: null,
      },
      // Already paid quarter -> excluded
      {
        periodStartYm: "2026-06",
        periodEndYm: "2026-08",
        defaultDueYm: "2026-10",
        modelledAmount: 15000,
        isPlaceholder: false,
        existingBill: { status: "paid", actualAmount: 15000, defaultDueYm: "2026-10", paymentSchedule: [] },
      },
    ],
    corpTaxBills: [
      // Active FY partially elapsed through Nov 2026 -> uses exact monthlyAccrualsByYm
      {
        periodStartYm: "2026-09",
        periodEndYm: "2027-08",
        defaultDueYm: "2028-05",
        modelledAmount: 48000,
        isPlaceholder: false,
        monthlyAccrualsByYm: { "2026-09": 4000, "2026-10": 4500, "2026-11": 3500, "2026-12": 5000 },
        existingBill: null,
      },
    ],
  };

  const funded = computeTaxPotAdequacySummary({
    taxSchedule,
    asOfYm: "2026-11",
    taxReserveCash: 35000,
    hasTaxReserveAccount: true,
  });
  assert.equal(funded.accruedUnpaidVat, 18000);
  assert.equal(funded.accruedUnpaidCorpTax, 12000);
  assert.equal(funded.accruedUnpaidTotal, 30000);
  assert.equal(funded.surplusOrShortfall, 5000);
  assert.equal(funded.status, "funded");

  const shortfall = computeTaxPotAdequacySummary({
    taxSchedule,
    asOfYm: "2026-11",
    taxReserveCash: 22000,
    hasTaxReserveAccount: true,
  });
  assert.equal(shortfall.surplusOrShortfall, -8000);
  assert.equal(shortfall.status, "shortfall");
});
