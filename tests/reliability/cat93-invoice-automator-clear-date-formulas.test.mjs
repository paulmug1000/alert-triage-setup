import test from "node:test";
import assert from "node:assert/strict";
import {
  clearInvoiceAmountFormulas_,
  clearInvoiceSendDateFormulas_,
  clearInvoiceDaysToPayFormulas_,
  updateStaleUnsentInvoicesOnRepo_,
  updateOverdueInvoicesOnRepo_,
} from "../../services/automators/pureInvoiceAutomatorService.js";

function makeMockAutomatorRepo({ confirmedJobs = [], invoicesByJob = {} } = {}) {
  const upserted = [];
  const rawSynced = [];
  const dirtyTabs = new Set();
  return {
    confirmedJobs,
    upserted,
    rawSynced,
    dirtyTabs,
    getInvoicesForJob(jobId) {
      return invoicesByJob[jobId] || [];
    },
    syncInvoiceRawCells(inv) {
      rawSynced.push(inv.id);
    },
    upsertInvoice(inv) {
      upserted.push(inv);
    },
    markJobTabDirty(tabName) {
      dirtyTabs.add(tabName);
    },
  };
}

test("Cat93.1: clearInvoiceSendDateFormulas_ & clearInvoiceDaysToPayFormulas_ clear target keys and preserve unrelated formulas", () => {
  const inv = {
    id: "inv-1",
    amount: 300,
    send_date: "22-Dec-26",
    days_to_pay: 14,
    custom_formulas: {
      0: "=AG10/2",
      "fg:0": "=AG10/2",
      "fg:1": "'INV-001",
      2: "=BF1725+7",
      "fg:2": "=BF1725+7",
      send_date: "=BF1725+7",
      3: "=AM10",
      "fg:3": "=AM10",
      days_to_pay: "=AM10",
    },
    field_formulas: {
      amount: "=AG10/2",
      send_date: "=BF1725+7",
      days_to_pay: "=AM10",
    },
    semantic_formulas: {
      amount: "=AG10/2",
      send_date: "=BF1725+7",
      days_to_pay: "=AM10",
      _exact: {
        amount: "=AG10/2",
        send_date: "=BF1725+7",
        days_to_pay: "=AM10",
      },
    },
  };

  clearInvoiceSendDateFormulas_(inv);

  assert.equal(inv.custom_formulas["2"], undefined);
  assert.equal(inv.custom_formulas["fg:2"], undefined);
  assert.equal(inv.custom_formulas.send_date, undefined);
  assert.equal(inv.field_formulas.send_date, undefined);
  assert.equal(inv.semantic_formulas.send_date, undefined);
  assert.equal(inv.semantic_formulas._exact.send_date, undefined);

  // Amount & days_to_pay formulas preserved
  assert.equal(inv.custom_formulas["0"], "=AG10/2");
  assert.equal(inv.custom_formulas["fg:0"], "=AG10/2");
  assert.equal(inv.custom_formulas["fg:1"], "'INV-001");
  assert.equal(inv.field_formulas.amount, "=AG10/2");
  assert.equal(inv.custom_formulas["3"], "=AM10");
  assert.equal(inv.field_formulas.days_to_pay, "=AM10");

  clearInvoiceDaysToPayFormulas_(inv);

  assert.equal(inv.custom_formulas["3"], undefined);
  assert.equal(inv.custom_formulas["fg:3"], undefined);
  assert.equal(inv.custom_formulas.days_to_pay, undefined);
  assert.equal(inv.field_formulas.days_to_pay, undefined);
  assert.equal(inv.semantic_formulas.days_to_pay, undefined);
  assert.equal(inv.semantic_formulas._exact.days_to_pay, undefined);

  // Amount formula still preserved
  assert.equal(inv.custom_formulas["0"], "=AG10/2");
  assert.equal(inv.semantic_formulas._exact.amount, "=AG10/2");

  clearInvoiceAmountFormulas_(inv);
  assert.equal(inv.custom_formulas["0"], undefined);
  assert.equal(inv.custom_formulas["fg:0"], undefined);
  assert.equal(inv.field_formulas.amount, undefined);
  assert.equal(inv.semantic_formulas.amount, undefined);
  assert.equal(inv.semantic_formulas._exact.amount, undefined);
  assert.equal(inv.custom_formulas["fg:1"], "'INV-001");
});

test("Cat93.2: updateStaleUnsentInvoicesOnRepo_ clears stale send_date formulas when pushing send_date forward", () => {
  const jobId = "job-studio-10";
  const inv = {
    id: "inv-stale-1",
    job_id: jobId,
    amount: 300,
    invoice_ref: "",
    send_date: "21-Nov-26",
    days_to_pay: 14,
    status: "",
    custom_formulas: {
      0: "=AG10/2",
      2: "=BF1725+7",
      "fg:2": "=BF1725+7",
    },
    field_formulas: {
      amount: "=AG10/2",
      send_date: "=BF1725+7",
    },
    semantic_formulas: {
      amount: "=AG10/2",
      send_date: "=BF1725+7",
      _exact: {
        amount: "=AG10/2",
        send_date: "=BF1725+7",
      },
    },
    field_notes: {},
    cell_notes: {},
  };

  const repo = makeMockAutomatorRepo({
    confirmedJobs: [{ id: jobId, customer_name: "Studio 10", job_name: "Klaviyo support (Nov 2026-Feb 2027)" }],
    invoicesByJob: { [jobId]: [inv] },
  });

  const nowDate = new Date(2026, 11, 12, 12, 50, 0);
  const res = updateStaleUnsentInvoicesOnRepo_(repo, { nowDate, pushDays: 10 });

  assert.equal(res.count, 1);
  assert.equal(inv.send_date, "22-Dec-26");
  assert.equal(inv.custom_formulas["2"], undefined);
  assert.equal(inv.custom_formulas["fg:2"], undefined);
  assert.equal(inv.field_formulas.send_date, undefined);
  assert.equal(inv.semantic_formulas.send_date, undefined);
  assert.equal(inv.semantic_formulas._exact.send_date, undefined);
  // Amount formula remains intact
  assert.equal(inv.custom_formulas["0"], "=AG10/2");
  assert.equal(inv.field_formulas.amount, "=AG10/2");
  assert.equal(inv.semantic_formulas._exact.amount, "=AG10/2");
  assert.ok(repo.dirtyTabs.has("Confirmed"));
  assert.deepEqual(repo.upserted, [inv]);
});

test("Cat93.3: updateOverdueInvoicesOnRepo_ clears days_to_pay formulas when auto-fixing blank days or rolling overdue days", () => {
  const jobId = "job-overdue-1";
  const blankDaysInv = {
    id: "inv-blank-days",
    job_id: jobId,
    amount: 500,
    invoice_ref: "INV-100",
    send_date: "15-Dec-26",
    days_to_pay: "",
    status: "Sent",
    custom_formulas: {
      2: "=AL10",
      3: "=AM10",
      "fg:3": "=AM10",
    },
    field_formulas: {
      days_to_pay: "=AM10",
    },
    semantic_formulas: {
      days_to_pay: "=AM10",
      _exact: { days_to_pay: "=AM10" },
    },
    field_notes: {},
    cell_notes: {},
  };
  const overdueSentInv = {
    id: "inv-overdue-sent",
    job_id: jobId,
    amount: 750,
    invoice_ref: "INV-101",
    send_date: "1-Nov-26",
    days_to_pay: 30,
    status: "Sent",
    custom_formulas: {
      0: "=AG12",
      3: "=AN12",
      "fg:3": "=AN12",
    },
    field_formulas: {
      amount: "=AG12",
      days_to_pay: "=AN12",
    },
    semantic_formulas: {
      days_to_pay: "=AN12",
      _exact: { days_to_pay: "=AN12" },
    },
    field_notes: {},
    cell_notes: {},
  };

  const repo = makeMockAutomatorRepo({
    confirmedJobs: [{ id: jobId, customer_name: "Acme", job_name: "Retainer" }],
    invoicesByJob: { [jobId]: [blankDaysInv, overdueSentInv] },
  });

  const nowDate = new Date(2026, 11, 12, 12, 50, 0);
  const res = updateOverdueInvoicesOnRepo_(repo, { nowDate, pushDays: 10, enforceGate: false });

  assert.equal(res.count, 2);
  assert.equal(blankDaysInv.days_to_pay, 30);
  assert.equal(blankDaysInv.custom_formulas["3"], undefined);
  assert.equal(blankDaysInv.custom_formulas["fg:3"], undefined);
  assert.equal(blankDaysInv.field_formulas.days_to_pay, undefined);
  assert.equal(blankDaysInv.semantic_formulas.days_to_pay, undefined);
  assert.equal(blankDaysInv.semantic_formulas._exact.days_to_pay, undefined);
  assert.equal(blankDaysInv.custom_formulas["2"], "=AL10");

  assert.ok(overdueSentInv.days_to_pay > 30);
  assert.equal(overdueSentInv.custom_formulas["3"], undefined);
  assert.equal(overdueSentInv.custom_formulas["fg:3"], undefined);
  assert.equal(overdueSentInv.field_formulas.days_to_pay, undefined);
  assert.equal(overdueSentInv.semantic_formulas.days_to_pay, undefined);
  assert.equal(overdueSentInv.semantic_formulas._exact.days_to_pay, undefined);
  assert.equal(overdueSentInv.custom_formulas["0"], "=AG12");
  assert.equal(overdueSentInv.field_formulas.amount, "=AG12");
});
