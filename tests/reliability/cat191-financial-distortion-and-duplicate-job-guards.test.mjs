import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { getSpecificAppAmount_ } from "../../services/nativeExpenseAutomatorService.js";
import { auditAllOutgoingsGapsOnRepo } from "../../services/automators/pureExpenseAutomatorService.js";
import { auditRetainerInvoicesOnRepo_ } from "../../services/automators/pureInvoiceAutomatorService.js";
import { computeNbToFindCashflowSeries } from "../../services/calcEngine/nbCashSeriesCalc.js";
import { computeVat } from "../../services/calcEngine/statementsCalc.js";
import { computeFyCalendar } from "../../services/tenantKeyInfoService.js";
import { checkDuplicateConfirmedJobsFromEntities_ } from "../../services/proactiveEntityChecks.js";
import { buildProactiveFinancialImpactNote } from "../../utils/proactiveFinancialImpact.js";
import { getJobInvoiceItems, getJobExpenseItems } from "../../utils/jobItemsHelpers.js";
import { DAG_VECTORS_VERSION } from "../../services/calcEngine/pureRelationalCalcEngine.js";

test("Cat191.1: getSpecificAppAmount_ parses negative supplier credit notes without repeating subtraction", () => {
  const note =
    "Bill line\n{App ID: BILL-1}{Amt: 1000.00}\n{App ID: CN-1}{Amt: -500.00}\n{App ID: CN-2}{Amt: -125.50}";
  assert.equal(getSpecificAppAmount_(note, "BILL-1"), 1000);
  assert.equal(getSpecificAppAmount_(note, "CN-1"), -500);
  assert.equal(getSpecificAppAmount_(note, "CN-2"), -125.5);

  const src = fs.readFileSync("services/automators/pureExpenseAutomatorService.js", "utf8");
  assert.ok(
    src.includes("if (appData.id && incomingAmt > 0)"),
    "Negative supplier credit notes must not absorb PLACE-EXP/PLACE-COMM placeholders"
  );
});

test("Cat191.2: auditAllOutgoingsGapsOnRepo handles multi-slot retainer invoices and nets supplier credit notes", () => {
  const projJob = {
    id: "j-proj-1",
    customer_name: "Acme",
    job_name: "Website",
    job_type: "Project",
    direct_costs: 1000,
    start_date: "1-Jan-27",
    end_date: "31-Jan-27",
  };
  const retJob = {
    id: "j-ret-1",
    customer_name: "Beta",
    job_name: "Monthly Retainer",
    job_type: "Retainer",
    revenue: 2000,
    direct_costs: 500,
    start_date: "1-Jan-27",
    end_date: "31-Jan-27",
    sheet_child_row_count: 1,
  };
  const invsByJob = new Map([
    [projJob.id, []],
    [
      retJob.id,
      [
        // Slot 0 empty; real invoice sits in slot 1!
        { id: "ri-2", job_id: retJob.id, row_offset: 1, slot_index: 1, amount: 2000, of_which_recharged: 0, invoice_ref: "INV-9", send_date: "5-Jan-27", status: "Sent" },
      ],
    ],
  ]);
  const expsByJob = new Map([
    [
      projJob.id,
      [
        { id: "pe-1", job_id: projJob.id, row_offset: 0, slot_index: 0, amount: 1000, external_app_id: "BILL-1", received_date: "5-Jan-27", status: "Paid" },
        { id: "pe-2", job_id: projJob.id, row_offset: 0, slot_index: 1, amount: -1000, external_app_id: "CN-1", received_date: "10-Jan-27", status: "Paid" },
      ],
    ],
    [retJob.id, []],
  ]);
  const periodsByJob = new Map([
    [retJob.id, [{ id: "rp-1", job_id: retJob.id, period_index: 0, metadata: { sourceRowOffset: 1 } }]],
  ]);

  let seq = 1;
  const repo = {
    clientId: "cid-1",
    clientName: "TestCo",
    tenantKeyInfo: { fy_start_date: "2026-04-01", direct_costs_mode: "Contractors", vat_rate: 0.2 },
    newUuid: () => `u-${seq++}`,
    getA112Value: () => 0,
    getActiveOutgoingItems: () => [],
    outgoingItems: [],
    confirmedJobs: [projJob, retJob],
    pipelineJobs: [],
    getJobs: (tab) => (tab === "Confirmed" ? [projJob, retJob] : []),
    getInvoicesForJob: (id) => invsByJob.get(id) || [],
    getExpensesForJob: (id) => expsByJob.get(id) || [],
    getPeriodsForJob: (id) => periodsByJob.get(id) || [],
    getMonthHeaders: () => [],
    computeJobCalcMeta: () => new Map(),
    seriesById: new Map(),
    syncExpenseRawCells: () => {},
    upsertExpense: (e) => {
      const list = expsByJob.get(e.job_id) || [];
      const i = list.findIndex((x) => x.id === e.id);
      if (i >= 0) list[i] = e;
      else list.push(e);
      expsByJob.set(e.job_id, list);
    },
    removeExpense: (jobId, expId) => {
      const list = (expsByJob.get(jobId) || []).filter((x) => x.id !== expId);
      expsByJob.set(jobId, list);
    },
    markJobTabDirty: () => {},
  };

  auditAllOutgoingsGapsOnRepo(repo, { nowDate: new Date("2026-12-22T00:00:00Z") });

  const projAutos = (expsByJob.get(projJob.id) || []).filter((e) => String(e.external_app_id || "").startsWith("PLACE-"));
  assert.ok(projAutos.length > 0, "Crediting £1,000 bill on £1,000 DC project must restore a £1,000 placeholder");
  assert.equal(projAutos.reduce((s, e) => s + Number(e.amount || 0), 0), 1000);

  const retAutos = (expsByJob.get(retJob.id) || []).filter((e) => String(e.external_app_id || "").startsWith("PLACE-"));
  assert.ok(retAutos.length > 0, "Retainer period with active invoice in Slot 2 must still receive £500 DC placeholder");
  assert.equal(retAutos.reduce((s, e) => s + Number(e.amount || 0), 0), 500);
});

test("Cat191.3: auditRetainerInvoicesOnRepo_ ignores standalone credit-note rows when capping finite retainers", () => {
  const job = {
    id: "ret-fin-1",
    customer_name: "FiniteCo",
    job_name: "3m Retainer",
    job_type: "Retainer",
    revenue: 1000,
    start_date: "1-Dec-26",
    end_date: "28-Feb-27",
    vat_applicable: "Yes",
    sheet_child_row_count: 2,
  };
  const invs = [
    { id: "i1", job_id: job.id, row_offset: 1, slot_index: 0, amount: 1000, of_which_recharged: 0, invoice_ref: "INV-1", send_date: "1-Dec-26", status: "Paid" },
    // Standalone credit-note row offsetting INV-1
    { id: "i2", job_id: job.id, row_offset: 2, slot_index: 0, amount: -1000, of_which_recharged: 0, invoice_ref: "CN-1", send_date: "15-Dec-26", status: "Paid" },
    // Replacement invoice in Slot 2 only (Slot 1 empty)
    { id: "i3", job_id: job.id, row_offset: 3, slot_index: 1, amount: 1000, of_which_recharged: 0, invoice_ref: "INV-2", send_date: "1-Jan-27", status: "Sent" },
  ];
  const periods = [
    { id: "p1", job_id: job.id, period_index: 0, metadata: { sourceRowOffset: 1 } },
    { id: "p2", job_id: job.id, period_index: 1, metadata: { sourceRowOffset: 2 } },
    { id: "p3", job_id: job.id, period_index: 2, metadata: { sourceRowOffset: 3 } },
  ];
  let seq = 1;
  const repo = {
    clientId: "cid-1",
    clientName: "TestCo",
    tenantKeyInfo: { date_adjustment_rules: { retainerDur: "Raw date rounding" } },
    newUuid: () => `ri-${seq++}`,
    confirmedJobs: [job],
    pipelineJobs: [],
    getJobs: (tab) => (tab === "Confirmed" ? [job] : []),
    getInvoicesForJob: () => invs,
    getExpensesForJob: () => [],
    getPeriodsForJob: () => periods,
    seriesById: new Map(),
    syncInvoiceRawCells: () => {},
    upsertInvoice: (inv) => invs.push(inv),
    removeInvoice: () => {},
    upsertPeriod: (p) => periods.push(p),
    removeExpense: () => {},
    upsertJob: () => {},
    markJobTabDirty: () => {},
  };

  auditRetainerInvoicesOnRepo_(repo, { nowDate: new Date("2026-12-22T00:00:00Z") });
  const febPlace = invs.filter((i) => String(i.send_date || "") === "1-Feb-27" && Number(i.amount) === 1000);
  assert.equal(febPlace.length, 1, "Finite 3m retainer must still generate its Feb 2027 placeholder after a credit-note row");
});

test("Cat191.4: nbCashSeriesCalc matches computeVat quarterly settlement & avoids double-deducting nb23 in Revenue+Contractors", () => {
  assert.ok(DAG_VECTORS_VERSION >= 6);
  const fyCalendar = computeFyCalendar("2026-04-01", { fyCount: 3 });
  const R18 = new Array(36).fill(0);
  const R23 = new Array(36).fill(0);
  R18[0] = 10000; // Apr 2026 (Q1: Apr-Jun)
  R23[0] = 4000;

  const tenantKeyInfo = {
    vat_rate: 0.2,
    vat_payment_scheme: "Accrual",
    vat_quarters: "Jan-Mar, Apr-Jun, Jul-Sep, Oct-Dec",
    tax_payment_method: "Standard",
    revenue_or_income_mode: "Revenue",
    direct_costs_mode: "Contractors",
    default_days_to_pay: 0,
    use_gross_profit_method: "Yes",
    profit_share_accrual: "Monthly",
    profit_share_payment: "Monthly",
    profit_share_pct: 0.1,
  };

  const vatRef = computeVat({
    calcsRollups: [{ confirmed_output_vat_on_inv_sent: 2000 }],
    outgoingsResult: { R304: new Array(36).fill(""), R305: new Array(36).fill("") },
    tenantKeyInfo,
    fyCalendar,
  });
  const nb = computeNbToFindCashflowSeries({
    fyCalendar,
    fyCount: 3,
    tenantKeyInfo,
    nbToFindResult: { R18, R23 },
    outgoingsResult: { R111: new Array(36).fill(0), R112HardZero: new Array(36).fill(true) },
  });

  // Apr-Jun VAT settles in August (index 4), matching computeVat R32!
  assert.equal(vatRef.rows.R32[4], -2000);
  assert.equal(nb.series.nb_vat_delta[4], -(2000 - 800), "Apr-Jun net VAT (1,200) must settle at index 4 (Aug)");
  assert.equal(nb.series.nb_vat_delta[3], 0);
  // In Revenue + Contractors mode, prePsOp does NOT deduct nb23 (since R111/R227 handles delivery CoS)
  assert.equal(nb.embeddedInTable2.nb_profit_share_delta[0], -1000);
});

test("Cat191.5: checkDuplicateConfirmedJobsFromEntities_ flags duplicate placeholders and skips distinct-invoice pairs", () => {
  const sharedData = {
    relationalBundle: {
      jobsByTab: {
        Confirmed: [
          { id: "y1", sheet_row_num: 58, customer_name: "Yondr | Editorial", job_name: "Editorial work - Apr 2027", job_type: "Retainer", revenue: 4170, direct_costs: 2250, start_date: "1-Apr-27", end_date: "30-Apr-27" },
          { id: "y2", sheet_row_num: 97, customer_name: "Yondr | Editorial", job_name: "Editorial work - Apr 2027", job_type: "Retainer", revenue: 4170, direct_costs: 2250, start_date: "1-Apr-27", end_date: "30-Apr-27" },
          { id: "a1", sheet_row_num: 228, customer_name: "Get Better Limited", job_name: "Airwallex", job_type: "Project", revenue: 199.5, direct_costs: 0, start_date: "1-Aug-25", end_date: "31-Aug-25" },
          { id: "a2", sheet_row_num: 245, customer_name: "Get Better Limited", job_name: "Airwallex", job_type: "Project", revenue: 199.5, direct_costs: 0, start_date: "1-Aug-25", end_date: "31-Aug-25" },
        ],
      },
      invoicesByJobId: new Map([
        ["y1", [{ invoice_ref: "", status: "" }]],
        ["y2", [{ invoice_ref: "PLACE-INV-Dec-26-1234", status: "" }]],
        ["a1", [{ invoice_ref: "1142", status: "Paid" }]],
        ["a2", [{ invoice_ref: "1160", status: "Paid" }]],
      ]),
    },
  };
  const alerts = checkDuplicateConfirmedJobsFromEntities_("TestCo", sharedData);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].alertType, "duplicate_confirmed_job");
  assert.equal(alerts[0].duplicatedRevenue, "4170.00");
  assert.equal(alerts[0].duplicatedDirectCosts, "2250.00");
  const note = buildProactiveFinancialImpactNote(alerts[0]);
  assert.ok(note.headline.includes("£4,170.00"));
});

test("Cat191.6: getJobInvoiceItems & getJobExpenseItems keep unlabelled negative credit notes", () => {
  const job = {
    rows: [
      {
        rowNum: 5,
        invoiceSlots: [{ slotNum: 1, ref: "", amount: "-450.00", status: "" }],
        expenseSlots: [{ slotNum: 1, description: "", transactionId: "", amount: "-120.00", status: "" }],
      },
    ],
  };
  assert.equal(getJobInvoiceItems(job, false).length, 1);
  assert.equal(getJobExpenseItems(job, false).length, 1);
});

test("Cat191.7: nativeOutgoingsSyncService accumulates depreciation, accepts negative reversals, and preserves Cat86 safeguard", () => {
  const src = fs.readFileSync("services/nativeOutgoingsSyncService.js", "utf8");
  assert.ok(src.includes('!/^total\\b/i.test(rawName)'), "Must skip Total Depreciation lines");
  assert.ok(src.includes("(entry.depreciation || 0) + val"), "Must accumulate multiple depreciation accounts");
  assert.ok(src.includes("typeof freshPl.depreciation === \"number\" && Number.isFinite(freshPl.depreciation) && freshPl.depreciation !== 0"), "Must accept negative/non-zero freshPl.depreciation without violating Cat86.3 zero safeguard");
  assert.ok(src.includes("} else if (plMonthData && Number(plMonthData.depreciation || 0) !== 0) {\n            targetVal = Number(plMonthData.depreciation);") || src.includes("} else if (plMonthData && Number(plMonthData.depreciation || 0) !== 0) {\r\n            targetVal = Number(plMonthData.depreciation);"), "Must apply negative/non-zero depreciation while preserving curCatVal when P&L depreciation is 0 (Cat86.3)");
});
