import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isConfirmedFixedRetainerJob,
  isConfirmedVariableRetainerMonthJob,
  resolveFixedRetainerPlacementPeriod,
  evaluateRetainerDirectCostPlacementPrompt,
} from "../../utils/retainerPlacementPromptHelpers.js";
import { runRebalanceAndNormalizeJobItems } from "../../services/domain/jobItemsDomainService.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function buildIncredibbleFixedRetainer({ withPeriod0Bill = false, period0DcOverride = null, period1RevOverride = null } = {}) {
  const extraFields = {};
  if (period0DcOverride !== null) {
    extraFields._periodDirectCostOverrides = {
      "0": { amount: period0DcOverride, ym: "2026-11", rowOffset: 1 },
    };
  }
  if (period1RevOverride !== null) {
    extraFields._periodRevenueOverrides = {
      "1": { amount: period1RevOverride, ym: "2026-12", rowOffset: 2 },
    };
  }

  return {
    id: "confirmed-94",
    jobUuid: "23cb2119-820f-493c-9cc5-11d1b58c75d2",
    rowNumber: 94,
    type: "Confirmed",
    tabName: "Confirmed",
    client: "Judilica UK LTD",
    jobName: "Megan McDonough (Nov-Dec 26)",
    projectRetainer: "Retainer",
    isRetainer: true,
    isVariableRetainer: false,
    revenue: 12316.25,
    directCosts: 7375,
    startDate: "2026-11-09",
    endDate: "2027-01-09",
    childRowNumbers: [95, 96],
    extraFields,
    retainerPeriods: [
      {
        id: "per-0",
        period_index: 0,
        period_ym: "2026-11",
        revenue: 12316.25,
        direct_costs: period0DcOverride !== null ? period0DcOverride : 0,
        metadata: {
          sourceRowOffset: 1,
          ...(period0DcOverride !== null ? { directCostOverridden: true } : {}),
        },
      },
      {
        id: "per-1",
        period_index: 1,
        period_ym: "2026-12",
        revenue: period1RevOverride !== null ? period1RevOverride : 12316.25,
        direct_costs: 0,
        metadata: {
          sourceRowOffset: 2,
          ...(period1RevOverride !== null ? { revenueOverridden: true } : {}),
        },
      },
    ],
    rows: [
      {
        rowNum: 94,
        isParent: true,
        client: "Judilica UK LTD",
        jobName: "Megan McDonough (Nov-Dec 26)",
        projectRetainer: "Retainer",
        revenue: 12316.25,
        directCosts: 7375,
        startDate: "2026-11-09",
        endDate: "2027-01-09",
        invoiceSlots: [],
        expenseSlots: [],
      },
      {
        rowNum: 95,
        isParent: false,
        client: "Judilica UK LTD",
        jobName: "Megan McDonough (Nov-Dec 26)",
        invoiceSlots: [
          {
            slotNum: 1,
            amount: 12316.25,
            ref: "INV-101",
            sentDate: "2026-11-09",
            status: "Paid",
            ofWhichRechgd: "",
          },
        ],
        expenseSlots: withPeriod0Bill
          ? [
              {
                slotNum: 1,
                amount: 6490,
                description: "Megan McDonough",
                date: "2026-11-30",
                status: "Paid",
                transactionId: "BILL-001",
              },
            ]
          : [
              {
                slotNum: 1,
                amount: 7375,
                description: "Placeholder cost",
                date: "2026-11-28",
                status: "",
                transactionId: "PLACE-EXP-1",
              },
            ],
      },
      {
        rowNum: 96,
        isParent: false,
        client: "Judilica UK LTD",
        jobName: "Megan McDonough (Nov-Dec 26)",
        invoiceSlots: [
          {
            slotNum: 1,
            amount: period1RevOverride !== null ? period1RevOverride : 12316.25,
            ref: "",
            sentDate: "2026-12-09",
            status: "",
            ofWhichRechgd: "",
          },
        ],
        expenseSlots: [
          {
            slotNum: 1,
            amount: 7375,
            description: "Placeholder cost",
            date: "2026-12-28",
            status: "",
            transactionId: "PLACE-EXP-2",
          },
        ],
      },
    ],
  };
}

test("Cat182.1: Fixed Retainer Month-2+ normal invoice resolves period 2 cleanly with zero false overrun, and all modals gate cumulative checks behind !isFixedRetainer", () => {
  const job = buildIncredibbleFixedRetainer();
  assert.equal(isConfirmedFixedRetainerJob(job), true);
  assert.equal(isConfirmedVariableRetainerMonthJob(job), false);

  const period = resolveFixedRetainerPlacementPeriod({
    job,
    itemType: "invoice",
    itemMonthKeys: ["2026-12"],
  });
  assert.ok(period);
  assert.equal(period.spansMultiplePeriods, false);
  assert.equal(period.periodIndex, 1);
  assert.equal(period.rowOffset, 2);
  assert.equal(period.rowNum, 96);
  assert.equal(period.periodYm, "2026-12");
  assert.equal(period.expectedPeriodAmount, 12316.25);
  assert.equal(period.existingCommittedAmount, 0);
  // Exact Month-2 invoice (£12,316.25) has 0 delta -> zero overrun prompt
  const delta = Math.round((period.existingCommittedAmount + 12316.25 - period.expectedPeriodAmount) * 100) / 100;
  assert.equal(delta, 0);

  // Verify source-level guards eliminating cumulative multi-month vs single-month false overruns
  const placeInvSrc = readRel("components/PlaceInvoiceModal.jsx");
  assert.ok(placeInvSrc.includes("const isFixedRetainer = useMemo("), "PlaceInvoiceModal must define isFixedRetainer");
  assert.ok(placeInvSrc.includes("showFixedRetRevenuePrompt"), "PlaceInvoiceModal must render Fixed Retainer period fee prompt");
  assert.ok(placeInvSrc.includes("!isFixedRetainer &&\n    !showVarRetRevenuePrompt"), "PlaceInvoiceModal must exclude Fixed Retainers from cumulative excess check");

  const invEditSrc = readRel("components/InvoicesEditModal.jsx");
  assert.ok(invEditSrc.includes("if (!isFixedRetainer && jobBillable > 0 && newAmtNum !== oldAmtNum)"), "InvoicesEditModal save must skip cumulative check for Fixed Retainers");
  assert.ok(invEditSrc.includes("if (isConfirmedFixedRetainerJob(targetJob))"), "InvoicesEditModal move must use period-aware Fixed Retainer logic");

  const assignModalSrc = readRel("components/AssignAccountingItemsModal.jsx");
  assert.ok(assignModalSrc.includes("!jobBudgets.isFixedRetainer && !jobBudgets.isVariableRetainer"), "AssignAccountingItemsModal must exclude retainers from cumulative dcBudget checks");

  const dcEditSrc = readRel("components/DirectCostsEditModal.jsx");
  assert.ok(dcEditSrc.includes("if (isConfirmedFixedRetainerJob(targetJob))"), "DirectCostsEditModal move must skip cumulative check for Fixed Retainers");
});

test("Cat182.2: Fixed Retainer differing invoice detects exact period fee delta and respects pre-billing periodRevenueOverrides", () => {
  const job = buildIncredibbleFixedRetainer();
  const periodDec = resolveFixedRetainerPlacementPeriod({
    job,
    itemType: "invoice",
    targetRowNum: 96,
  });
  assert.equal(periodDec.periodYm, "2026-12");
  assert.equal(periodDec.expectedPeriodAmount, 12316.25);

  const lowerDelta = Math.round((10500 - periodDec.expectedPeriodAmount) * 100) / 100;
  assert.equal(lowerDelta, -1816.25);
  const higherDelta = Math.round((15000 - periodDec.expectedPeriodAmount) * 100) / 100;
  assert.equal(higherDelta, 2683.75);

  const overriddenJob = buildIncredibbleFixedRetainer({ period1RevOverride: 9500 });
  const periodOverridden = resolveFixedRetainerPlacementPeriod({
    job: overriddenJob,
    itemType: "invoice",
    itemMonthKeys: ["2026-12"],
  });
  assert.equal(periodOverridden.isOverridden, true);
  assert.equal(periodOverridden.expectedPeriodAmount, 9500);
});

test("Cat182.3: Fixed & Variable Retainer direct cost placement prompt detects BOTH under-budget and over-budget per period, and Month-2 normal bill triggers zero prompt", () => {
  // Incredibble Month 1: £6,490 bill vs £7,375 budget -> underrun prompt
  const freshJob = buildIncredibbleFixedRetainer({ withPeriod0Bill: false });
  const m1Under = evaluateRetainerDirectCostPlacementPrompt({
    job: freshJob,
    incomingNetAmount: 6490,
    itemMonthKeys: ["2026-11"],
  });
  assert.equal(m1Under.shouldPrompt, true);
  assert.equal(m1Under.retainerKind, "fixed");
  assert.equal(m1Under.isUnderrun, true);
  assert.equal(m1Under.isOverrun, false);
  assert.equal(m1Under.periodIndex, 0);
  assert.equal(m1Under.rowOffset, 1);
  assert.equal(m1Under.periodYm, "2026-11");
  assert.equal(m1Under.currentBudget, 7375);
  assert.equal(m1Under.projectedTotal, 6490);
  assert.equal(m1Under.remainingPlaceholderIfKept, 885);

  // Month 1 capped at £6,490 -> placing Month 2 normal £7,375 bill triggers ZERO prompt (no cumulative £13,865 vs £7,375 false overrun)
  const cappedJob = buildIncredibbleFixedRetainer({ withPeriod0Bill: true, period0DcOverride: 6490 });
  const m2Normal = evaluateRetainerDirectCostPlacementPrompt({
    job: cappedJob,
    incomingNetAmount: 7375,
    itemMonthKeys: ["2026-12"],
  });
  assert.equal(m2Normal.shouldPrompt, false);

  // Month 2 £8,000 bill vs £7,375 budget -> overrun prompt
  const m2Over = evaluateRetainerDirectCostPlacementPrompt({
    job: cappedJob,
    incomingNetAmount: 8000,
    itemMonthKeys: ["2026-12"],
  });
  assert.equal(m2Over.shouldPrompt, true);
  assert.equal(m2Over.retainerKind, "fixed");
  assert.equal(m2Over.isOverrun, true);
  assert.equal(m2Over.isUnderrun, false);
  assert.equal(m2Over.periodIndex, 1);
  assert.equal(m2Over.currentBudget, 7375);
  assert.equal(m2Over.projectedTotal, 8000);

  // Variable Retainer month job checks
  const varRetJob = {
    id: "var-1",
    type: "Confirmed",
    tabName: "Confirmed",
    client: "Acme Ltd",
    jobName: "Retainer (Nov 26)",
    projectRetainer: "Retainer",
    isRetainer: true,
    isVariableRetainer: true,
    revenue: 10000,
    directCosts: 7375,
    dcNum: 7375,
    startDate: "2026-11-01",
    endDate: "2026-11-30",
    rows: [
      {
        rowNum: 10,
        isParent: true,
        isVariableRetainer: true,
        projectRetainer: "Retainer",
        revenue: 10000,
        directCosts: 7375,
        startDate: "2026-11-01",
        endDate: "2026-11-30",
        expenseSlots: [],
      },
    ],
  };
  const varUnder = evaluateRetainerDirectCostPlacementPrompt({ job: varRetJob, incomingNetAmount: 6490 });
  assert.equal(varUnder.shouldPrompt, true);
  assert.equal(varUnder.retainerKind, "variable");
  assert.equal(varUnder.isUnderrun, true);
  assert.equal(varUnder.remainingPlaceholderIfKept, 885);

  const varExact = evaluateRetainerDirectCostPlacementPrompt({ job: varRetJob, incomingNetAmount: 7375 });
  assert.equal(varExact.shouldPrompt, false);

  const varOver = evaluateRetainerDirectCostPlacementPrompt({ job: varRetJob, incomingNetAmount: 8000 });
  assert.equal(varOver.shouldPrompt, true);
  assert.equal(varOver.retainerKind, "variable");
  assert.equal(varOver.isOverrun, true);
  assert.equal(varOver.projectedTotal, 8000);
});

test("Cat182.4: Capping Period 0 direct cost override to £6,490 removes Period 0 £885 PLACE-EXP while preserving Period 1 £7,375 PLACE-EXP", () => {
  const job = {
    id: "23cb2119-820f-493c-9cc5-11d1b58c75d2",
    client_id: "6c84e141-f0f0-46fa-8d52-2213a4f6ce3c",
    tab_type: "confirmed",
    customer_name: "Judilica UK LTD",
    job_name: "Megan McDonough (Nov-Dec 26)",
    job_type: "Retainer",
    uneven_split: "",
    revenue: 12316.25,
    direct_costs: 7375,
    start_date: "2026-11-09",
    end_date: "2027-01-09",
    sheet_row_num: 94,
    extra_fields: {
      _periodDirectCostOverrides: {
        "0": { amount: 6490, ym: "2026-11", rowOffset: 1 },
      },
    },
  };
  const retainerPeriods = [
    {
      id: "per-0",
      period_index: 0,
      period_ym: "2026-11",
      revenue: 12316.25,
      direct_costs: 6490,
      metadata: { sourceRowOffset: 1, directCostOverridden: true },
    },
    {
      id: "per-1",
      period_index: 1,
      period_ym: "2026-12",
      revenue: 12316.25,
      direct_costs: 0,
      metadata: { sourceRowOffset: 2 },
    },
  ];
  const invoices = [
    {
      id: "inv-0",
      row_offset: 1,
      slot_index: 0,
      amount: 12316.25,
      invoice_ref: "INV-101",
      send_date: "2026-11-09",
      days_to_pay: 30,
      status: "Paid",
      is_placeholder: false,
    },
    {
      id: "inv-1",
      row_offset: 2,
      slot_index: 0,
      amount: 12316.25,
      invoice_ref: "",
      send_date: "2026-12-09",
      days_to_pay: 30,
      status: "",
      is_placeholder: true,
    },
  ];
  const expenses = [
    {
      id: "exp-real-0",
      row_offset: 1,
      slot_index: 0,
      description: "Megan McDonough",
      amount: 6490,
      vat_applicable: "Yes",
      received_date: "2026-11-30",
      days_to_pay: 30,
      status: "Paid",
      external_app_id: "BILL-001",
      is_placeholder: false,
    },
    {
      id: "exp-ph-0",
      row_offset: 1,
      slot_index: 1,
      description: "Placeholder cost",
      amount: 885,
      vat_applicable: "Yes",
      received_date: "2026-12-28",
      days_to_pay: 30,
      status: "",
      external_app_id: "PLACE-EXP-1",
      is_placeholder: true,
    },
    {
      id: "exp-ph-1",
      row_offset: 2,
      slot_index: 0,
      description: "Placeholder cost",
      amount: 7375,
      vat_applicable: "Yes",
      received_date: "2026-12-28",
      days_to_pay: 30,
      status: "",
      external_app_id: "PLACE-EXP-2",
      is_placeholder: true,
    },
  ];

  const reb = runRebalanceAndNormalizeJobItems({
    tabName: "Confirmed",
    job,
    retainerPeriods,
    invoices,
    expenses,
    tolerances: { retainerExpenseDay: 28, defaultDaysToPay: 30 },
    normalizeKind: "expense",
    clientId: job.client_id,
    clientName: "Incredibble",
  });

  const p0Exps = (reb.expenses || []).filter((e) => Number(e.row_offset) === 1);
  const p1Exps = (reb.expenses || []).filter((e) => Number(e.row_offset) === 2);
  assert.equal(p0Exps.length, 1, "Period 0 £885 PLACE-EXP placeholder must be removed once capped at £6,490");
  assert.equal(Number(p0Exps[0].amount), 6490);
  assert.equal(p1Exps.length, 1, "Period 1 £7,375 PLACE-EXP placeholder must remain untouched");
  assert.equal(Number(p1Exps[0].amount), 7375);
});
