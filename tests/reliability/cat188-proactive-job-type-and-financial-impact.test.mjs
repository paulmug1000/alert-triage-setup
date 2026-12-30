import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const { SYSTEM_VERSION } = await import("../../config/version.js");
const {
  resolveProactiveJobTypeLabel,
  resolveProactiveJobKind,
  computeFixedRetainerPeriodRecognitionSnapshot_,
  buildProactiveFinancialImpactNote,
} = await import("../../utils/proactiveFinancialImpact.js");
const {
  checkUninvoicedRevenueFromEntities_,
  checkRevenueMismatchFromEntities_,
  checkDirectCostsMismatchFromEntities_,
  checkUnreceivedExpensesFromEntities_,
} = await import("../../services/proactiveEntityChecks.js");
const {
  checkUninvoicedRevenue_,
  checkRevenueMismatch_,
  checkDirectCostsMismatch_,
  checkUnreceivedExpenses_,
} = await import("../../services/proactiveChecks.js");
const { hydrateRevenueMismatchPlaceholderInfo_ } = await import("../../services/triageShared.js");

const CLIENT_ID = "00000000-0000-4000-8000-000000001880";
const CLIENT_NAME = "ImpactTestCo";
const BANNED_COPY_RE = /\b(sheet|spreadsheet|tab|cell|workbook|row|slot|formula)\b/i;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function assertCleanImpactNote(note, label) {
  assert.ok(note && typeof note === "object", `${label}: expected impact note object`);
  assert.ok(note.severity === "warning" || note.severity === "info", `${label}: invalid severity ${note.severity}`);
  assert.ok(note.headline && typeof note.headline === "string", `${label}: missing headline`);
  assert.ok(note.detail && typeof note.detail === "string", `${label}: missing detail`);
  assert.doesNotMatch(note.headline, BANNED_COPY_RE, `${label}: banned term in headline "${note.headline}"`);
  assert.doesNotMatch(note.detail, BANNED_COPY_RE, `${label}: banned term in detail "${note.detail}"`);
  assert.doesNotMatch(note.headline, EMOJI_RE, `${label}: emoji in headline "${note.headline}"`);
  assert.doesNotMatch(note.detail, EMOJI_RE, `${label}: emoji in detail "${note.detail}"`);
}

function makeMockSupabase(tables) {
  return {
    from(tableName) {
      const sourceRows = Array.isArray(tables[tableName]) ? tables[tableName] : [];
      const state = { filters: [] };
      const execute = () => {
        let rows = sourceRows.filter((r) => state.filters.every((fn) => fn(r)));
        return { data: rows.map((r) => ({ ...r })), error: null };
      };
      const builder = {
        select() { return builder; },
        eq(col, val) {
          state.filters.push((r) => r[col] === val);
          return builder;
        },
        in(col, vals) {
          const set = new Set(vals || []);
          state.filters.push((r) => set.has(r[col]));
          return builder;
        },
        order() { return builder; },
        limit(n) {
          const res = execute();
          return Promise.resolve({ data: res.data.slice(0, n), error: null });
        },
        range(from, to) {
          const res = execute();
          return Promise.resolve({ data: res.data.slice(from, to + 1), error: null });
        },
        then(onFulfilled, onRejected) {
          return Promise.resolve(execute()).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  };
}

test("Cat188.1: resolveProactiveJobTypeLabel and resolveProactiveJobKind handle all job shapes and legacy cached alerts", () => {
  assert.equal(resolveProactiveJobTypeLabel({ jobType: "Project" }), "Project");
  assert.equal(resolveProactiveJobTypeLabel({ jobType: "Monthly Retainer" }), "Retainer");
  assert.equal(resolveProactiveJobTypeLabel({ isRetainer: true }), "Retainer");
  assert.equal(resolveProactiveJobTypeLabel({ metadata: { isFixedRetainerPeriod: true } }), "Retainer");
  assert.equal(resolveProactiveJobTypeLabel({ metadata: { isVariableRetainer: true } }), "Retainer");
  assert.equal(resolveProactiveJobTypeLabel({ isRetainer: false }), "Project");
  assert.equal(resolveProactiveJobTypeLabel({ heading: "Completed retainer period has uninvoiced revenue" }), "Retainer");
  assert.equal(resolveProactiveJobTypeLabel({ heading: "Completed job has uninvoiced revenue" }), "Project");

  assert.equal(resolveProactiveJobKind({ jobType: "Project" }), "project");
  assert.equal(resolveProactiveJobKind({ jobType: "Retainer", isVariableRetainer: true }), "variable_retainer");
  assert.equal(resolveProactiveJobKind({ jobType: "Retainer", isFixedRetainerPeriod: true }), "fixed_retainer_period");
  assert.equal(resolveProactiveJobKind({ jobType: "Retainer", periodLabel: "Nov 2026" }), "fixed_retainer_period");
  assert.equal(resolveProactiveJobKind({ jobType: "Retainer" }), "fixed_retainer_single");
});

test("Cat188.2: computeFixedRetainerPeriodRecognitionSnapshot_ mirrors jobVectors.js v5 multi-slot / credit-note logic", () => {
  // 1) Partial real invoice in Slot 1 + placeholder in Slot 2 -> full £1,250 recognised (with £125 placeholder flagged)
  const snapPartial = computeFixedRetainerPeriodRecognitionSnapshot_({
    periodInvoices: [
      { slot_index: 0, amount: 1125, of_which_recharged: 0, invoice_ref: "INV-101", status: "Sent" },
      { slot_index: 1, amount: 125, of_which_recharged: 0, invoice_ref: "PLACE-INV-1", status: "" },
    ],
    periodExpenses: [
      { amount: 200, external_app_id: "EXP-1", status: "Paid" },
      { amount: 50, external_app_id: "PLACE-EXP-1", status: "" },
    ],
    baseMonthlyRevenue: 1250,
    baseMonthlyDirectCosts: 300,
    rowInterval: 1,
  });
  assert.equal(snapPartial.recognitionSource, "period_invoices");
  assert.equal(snapPartial.recognisedRevenue, "1250.00");
  assert.equal(snapPartial.recognisedDirectCosts, "250.00");
  assert.equal(snapPartial.placeholderOrDraftFee, "125.00");
  assert.equal(snapPartial.slot1IsPlaceholder, false);
  assert.equal(snapPartial.slot1IsDraft, false);
  assert.equal(snapPartial.extraRealInvoiceFee, "0.00");
  assert.equal(snapPartial.extraPlaceholderInvoiceFee, "125.00");
  assert.equal(snapPartial.spreadMonthMismatch, false);
  assert.equal(snapPartial.recognizedSpreadMonths, 1);

  // 2) Two real invoices in Slot 1 + Slot 2 -> both count in P&L revenue (£1,500.00)
  const snapTwoReal = computeFixedRetainerPeriodRecognitionSnapshot_({
    periodInvoices: [
      { slot_index: 0, amount: 1000, of_which_recharged: 0, invoice_ref: "INV-201", status: "Paid" },
      { slot_index: 1, amount: 500, of_which_recharged: 0, invoice_ref: "INV-202", status: "Sent" },
    ],
    baseMonthlyRevenue: 1000,
    rowInterval: 1,
  });
  assert.equal(snapTwoReal.recognitionSource, "period_invoices");
  assert.equal(snapTwoReal.recognisedRevenue, "1500.00");
  assert.equal(snapTwoReal.extraRealInvoiceFee, "500.00");

  // 3) Draft in Slot 1 (still recognised in P&L!)
  const snapDraft = computeFixedRetainerPeriodRecognitionSnapshot_({
    periodInvoices: [
      { slot_index: 0, amount: 1250, of_which_recharged: 0, invoice_ref: "INV-301", status: "Draft" },
    ],
    baseMonthlyRevenue: 1250,
    rowInterval: 1,
  });
  assert.equal(snapDraft.recognitionSource, "period_invoices");
  assert.equal(snapDraft.slot1IsDraft, true);
  assert.equal(snapDraft.placeholderOrDraftFee, "1250.00");
  assert.equal(snapDraft.recognisedRevenue, "1250.00");

  // 4) Placeholder in Slot 1
  const snapPh = computeFixedRetainerPeriodRecognitionSnapshot_({
    periodInvoices: [
      { slot_index: 0, amount: 1250, of_which_recharged: 0, invoice_ref: "PLACE-INV-1", status: "" },
    ],
    baseMonthlyRevenue: 1250,
    rowInterval: 1,
  });
  assert.equal(snapPh.recognitionSource, "period_invoices");
  assert.equal(snapPh.slot1IsPlaceholder, true);
  assert.equal(snapPh.placeholderOrDraftFee, "1250.00");
  assert.equal(snapPh.recognisedRevenue, "1250.00");

  // 5) Real invoice only in Slot 2 is now recognised (not falling back to retainer_budget)
  const snapSlot2Only = computeFixedRetainerPeriodRecognitionSnapshot_({
    periodInvoices: [
      { slot_index: 1, amount: 500, of_which_recharged: 0, invoice_ref: "INV-402", status: "Sent" },
    ],
    baseMonthlyRevenue: 1250,
    baseMonthlyDirectCosts: 300,
    rowInterval: 1,
  });
  assert.equal(snapSlot2Only.recognitionSource, "period_invoices");
  assert.equal(snapSlot2Only.recognisedRevenue, "500.00");

  // 5b) Empty period falls back to retainer_budget
  const snapFallback = computeFixedRetainerPeriodRecognitionSnapshot_({
    periodInvoices: [],
    baseMonthlyRevenue: 1250,
    baseMonthlyDirectCosts: 300,
    rowInterval: 1,
  });
  assert.equal(snapFallback.recognitionSource, "retainer_budget");
  assert.equal(snapFallback.recognisedRevenue, "1250.00");
  assert.equal(snapFallback.recognisedDirectCosts, "300.00");

  // 5c) Slot 1 £1,800 + Slot 2 credit note -£450 -> net £1,350 recognised (1 month span)
  const snapCredit = computeFixedRetainerPeriodRecognitionSnapshot_({
    periodInvoices: [
      { slot_index: 0, amount: 1800, of_which_recharged: 0, invoice_ref: "1542", status: "Paid" },
      { slot_index: 1, amount: -450, of_which_recharged: 0, invoice_ref: "CN-1595", status: "Paid" },
    ],
    baseMonthlyRevenue: 1350,
    rowInterval: 1,
  });
  assert.equal(snapCredit.recognitionSource, "period_invoices");
  assert.equal(snapCredit.recognisedRevenue, "1350.00");
  assert.equal(snapCredit.recognizedSpreadMonths, 1);
  assert.equal(snapCredit.spreadMonthMismatch, false);

  // 6) Over-billed single invoice in Slot 1: <=149% stays 1 month; >=150% spreads across 2 months
  const snap140 = computeFixedRetainerPeriodRecognitionSnapshot_({
    periodInvoices: [{ slot_index: 0, amount: 1400, of_which_recharged: 0, invoice_ref: "INV-501", status: "Sent" }],
    baseMonthlyRevenue: 1000,
    rowInterval: 1,
  });
  assert.equal(snap140.recognizedSpreadMonths, 1);
  assert.equal(snap140.spreadMonthMismatch, false);

  const snap160 = computeFixedRetainerPeriodRecognitionSnapshot_({
    periodInvoices: [{ slot_index: 0, amount: 1600, of_which_recharged: 0, invoice_ref: "INV-502", status: "Sent" }],
    baseMonthlyRevenue: 1000,
    rowInterval: 1,
  });
  assert.equal(snap160.recognizedSpreadMonths, 2);
  assert.equal(snap160.spreadMonthMismatch, true);
});

test("Cat188.3: buildProactiveFinancialImpactNote explains exact recognition impact across all 10 alert types with clean copy", () => {
  // uninvoiced_revenue - Project
  const uninvProj = buildProactiveFinancialImpactNote({
    alertType: "uninvoiced_revenue",
    jobType: "Project",
    isRetainer: false,
    feeRevenue: "5000.00",
    feeInvoiced: "4000.00",
    uninvoicedAmount: "1000.00",
    uninvoicedFee: "1000.00",
  });
  assertCleanImpactNote(uninvProj, "uninvoiced_revenue project");
  assert.equal(uninvProj.severity, "warning");
  assert.match(uninvProj.detail, /confirmed job revenue/i);
  assert.match(uninvProj.detail, /overstated/i);

  // uninvoiced_revenue - fixed retainer period already matching invoiced
  const uninvRetMatch = buildProactiveFinancialImpactNote({
    alertType: "uninvoiced_revenue",
    jobType: "Retainer",
    isRetainer: true,
    isFixedRetainerPeriod: true,
    feeRevenue: "1250.00",
    feeInvoiced: "1125.00",
    uninvoicedAmount: "125.00",
    recognitionSource: "period_invoices",
    recognisedRevenue: "1125.00",
    placeholderOrDraftFee: "0.00",
    extraPlaceholderInvoiceFee: "0.00",
    extraRealInvoiceFee: "0.00",
    slot1IsDraft: false,
    slot1IsPlaceholder: false,
    spreadMonthMismatch: false,
  });
  assertCleanImpactNote(uninvRetMatch, "uninvoiced_revenue fixed retainer matched");
  assert.equal(uninvRetMatch.severity, "info");
  assert.match(uninvRetMatch.headline, /already matches/i);

  // uninvoiced_revenue - fixed retainer period including placeholder invoice in Slot 2
  const uninvRetWithPh = buildProactiveFinancialImpactNote({
    alertType: "uninvoiced_revenue",
    jobType: "Retainer",
    isRetainer: true,
    isFixedRetainerPeriod: true,
    feeRevenue: "1250.00",
    feeInvoiced: "1125.00",
    uninvoicedAmount: "125.00",
    recognitionSource: "period_invoices",
    recognisedRevenue: "1250.00",
    placeholderOrDraftFee: "125.00",
    extraPlaceholderInvoiceFee: "125.00",
    extraRealInvoiceFee: "0.00",
  });
  assertCleanImpactNote(uninvRetWithPh, "uninvoiced_revenue fixed retainer with placeholder");
  assert.equal(uninvRetWithPh.severity, "warning");
  assert.match(uninvRetWithPh.headline, /placeholder/i);

  // revenue_mismatch - over-invoiced project (extra invoiced ignored)
  const revOverProj = buildProactiveFinancialImpactNote({
    alertType: "revenue_mismatch",
    jobType: "Project",
    isRetainer: false,
    feeRevenue: "2000.00",
    billableBudget: "2000.00",
    totalInvoiced: "2500.00",
    feeInvoiced: "2500.00",
  });
  assertCleanImpactNote(revOverProj, "revenue_mismatch over-invoiced project");
  assert.equal(revOverProj.severity, "warning");
  assert.match(revOverProj.headline, /ignored/i);
  assert.match(revOverProj.detail, /not being counted/i);

  // revenue_mismatch - zero budget
  const revZero = buildProactiveFinancialImpactNote({
    alertType: "revenue_mismatch",
    jobType: "Project",
    isRetainer: false,
    billableBudget: "0.00",
    totalInvoiced: "1500.00",
  });
  assertCleanImpactNote(revZero, "revenue_mismatch zero budget");
  assert.match(revZero.headline, /£0\.00/);
  assert.match(revZero.headline, /ignored/i);

  // revenue_mismatch - recharged-only
  const revRech = buildProactiveFinancialImpactNote({
    alertType: "revenue_mismatch",
    jobType: "Project",
    isRetainer: false,
    rechargedOnlyMismatch: true,
    rechargedExpenses: "300.00",
    rechargedInvoiced: "450.00",
    billableBudget: "2300.00",
    totalInvoiced: "2300.00",
  });
  assertCleanImpactNote(revRech, "revenue_mismatch recharged only");
  assert.match(revRech.detail, /expense recovery/i);

  // revenue_mismatch - fixed retainer period over-billed via primary invoice (spread mismatch)
  const revRetSpread = buildProactiveFinancialImpactNote({
    alertType: "revenue_mismatch",
    jobType: "Retainer",
    isRetainer: true,
    isFixedRetainerPeriod: true,
    feeRevenue: "1000.00",
    feeInvoiced: "1600.00",
    totalInvoiced: "1600.00",
    billableBudget: "1000.00",
    recognitionSource: "primary_invoice",
    recognisedRevenue: "1600.00",
    extraRealInvoiceFee: "0.00",
    spreadMonthMismatch: true,
    recognizedSpreadMonths: 2,
    expectedPeriodMonths: 1,
  });
  assertCleanImpactNote(revRetSpread, "revenue_mismatch fixed retainer spread");
  assert.equal(revRetSpread.severity, "warning");
  assert.match(revRetSpread.headline, /2 months instead of 1/i);

  // uninvoiced_new_job
  const newJobNote = buildProactiveFinancialImpactNote({
    alertType: "uninvoiced_new_job",
    jobType: "Retainer",
    isRetainer: true,
    feeRevenue: "3000.00",
  });
  assertCleanImpactNote(newJobNote, "uninvoiced_new_job");
  assert.match(newJobNote.headline, /already being recognised/i);

  // retainer_invoice
  const retInvNote = buildProactiveFinancialImpactNote({
    alertType: "retainer_invoice",
    jobType: "Retainer",
    isRetainer: true,
    revenue: "2000.00",
    possibleMatchCase: "changed",
    possibleMatchAmount: "2400.00",
  });
  assertCleanImpactNote(retInvNote, "retainer_invoice changed");
  assert.match(retInvNote.headline, /instead of/i);

  // pipeline_confirmed_overlap
  const overlapNote = buildProactiveFinancialImpactNote({
    alertType: "pipeline_confirmed_overlap",
    jobType: "Project",
    likelihood: "0.75",
  });
  assertCleanImpactNote(overlapNote, "pipeline_confirmed_overlap");
  assert.match(overlapNote.headline, /double-counted/i);
  assert.match(overlapNote.detail, /75%/);

  // direct_costs_mismatch - project over-spent
  const dcProj = buildProactiveFinancialImpactNote({
    alertType: "direct_costs_mismatch",
    jobType: "Project",
    isRetainer: false,
    directCosts: "1000.00",
    totalExpenses: "1400.00",
  });
  assertCleanImpactNote(dcProj, "direct_costs_mismatch project");
  assert.match(dcProj.headline, /ignored/i);

  // direct_costs_mismatch - fixed retainer period
  const dcRet = buildProactiveFinancialImpactNote({
    alertType: "direct_costs_mismatch",
    jobType: "Retainer",
    isRetainer: true,
    isFixedRetainerPeriod: true,
    directCosts: "300.00",
    childExp: "450.00",
    expectedForRow: "300.00",
    recognitionSource: "primary_invoice",
  });
  assertCleanImpactNote(dcRet, "direct_costs_mismatch fixed retainer period");
  assert.equal(dcRet.severity, "info");
  assert.match(dcRet.headline, /already being recognised/i);

  // unreceived_expenses - project
  const unrecProj = buildProactiveFinancialImpactNote({
    alertType: "unreceived_expenses",
    jobType: "Project",
    isRetainer: false,
    directCosts: "800.00",
    unreceivedAmount: "250.00",
  });
  assertCleanImpactNote(unrecProj, "unreceived_expenses project");
  assert.match(unrecProj.headline, /reducing P&L profit/i);

  // unreceived_expenses - fixed retainer period with no placeholders
  const unrecRetClean = buildProactiveFinancialImpactNote({
    alertType: "unreceived_expenses",
    jobType: "Retainer",
    isRetainer: true,
    isFixedRetainerPeriod: true,
    directCosts: "500.00",
    unreceivedAmount: "200.00",
    placeholderCount: "0",
    placeholderTotal: "0.00",
    recognitionSource: "primary_invoice",
  });
  assertCleanImpactNote(unrecRetClean, "unreceived_expenses fixed retainer clean");
  assert.equal(unrecRetClean.severity, "info");
  assert.match(unrecRetClean.detail, /not currently reducing/i);

  // deleted_invoice (non-retainer)
  const delInvProj = buildProactiveFinancialImpactNote({
    alertType: "deleted_invoice",
    isRetainer: false,
  });
  assertCleanImpactNote(delInvProj, "deleted_invoice project");
  assert.match(delInvProj.headline, /unaffected/i);

  // deleted_expense (outgoings & fixed retainer period & project)
  assertCleanImpactNote(buildProactiveFinancialImpactNote({ alertType: "deleted_expense", isOutgoings: true }), "deleted_expense outgoings");
  assertCleanImpactNote(buildProactiveFinancialImpactNote({ alertType: "deleted_expense", isFixedRetainerPeriod: true }), "deleted_expense fixed retainer");
  assertCleanImpactNote(buildProactiveFinancialImpactNote({ alertType: "deleted_expense", isRetainer: false }), "deleted_expense project");

  // retainer_shrink_blocked
  assertCleanImpactNote(buildProactiveFinancialImpactNote({ alertType: "retainer_shrink_blocked" }), "retainer_shrink_blocked");
});

test("Cat188.4: Entity & grid producers emit identical jobType and recognition fields while preserving alertKey", async () => {
  const now = new Date("2026-12-22T00:00:00Z");
  const projJobId = "00000000-0000-4000-8000-000000001881";
  const retJobId = "00000000-0000-4000-8000-000000001882";
  const p1Id = "00000000-0000-4000-8000-000000001883";
  const p2Id = "00000000-0000-4000-8000-000000001884";

  const projJob = {
    id: projJobId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 2,
    sheet_child_row_count: 0,
    customer_name: "Alpha Ltd",
    job_name: "Website Build",
    project_code: "WEB-1",
    revenue: 5000,
    direct_costs: 1000,
    recharged_expenses: 0,
    job_type: "Project",
    start_date: "2026-10-01",
    end_date: "2026-11-15",
    raw_scalars: {},
    extra_fields: {},
  };

  const retJob = {
    id: retJobId,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    sheet_row_num: 4,
    sheet_child_row_count: 2,
    customer_name: "Kormotech LLC",
    job_name: "Optimeal Retainer",
    project_code: "869EAJC4U",
    revenue: 1250,
    direct_costs: 300,
    recharged_expenses: 0,
    job_type: "Retainer",
    start_date: "2026-11-01",
    end_date: "2026-12-31",
    raw_scalars: {},
    extra_fields: {},
  };

  const invoicesByJobId = new Map([
    [
      projJobId,
      [
        { id: "00000000-0000-4000-8000-000000001891", job_id: projJobId, row_offset: 0, slot_index: 0, amount: 4000, of_which_recharged: 0, invoice_ref: "INV-1", send_date: "2026-10-15", status: "Paid" },
      ],
    ],
    [
      retJobId,
      [
        { id: "00000000-0000-4000-8000-000000001892", job_id: retJobId, retainer_period_id: p1Id, row_offset: 1, slot_index: 0, amount: 1125, of_which_recharged: 0, invoice_ref: "INV-2", send_date: "2026-11-28", status: "Paid" },
        { id: "00000000-0000-4000-8000-000000001893", job_id: retJobId, retainer_period_id: p1Id, row_offset: 1, slot_index: 1, amount: 125, of_which_recharged: 0, invoice_ref: "PLACE-INV-1", send_date: "2026-12-05", status: "" },
        { id: "00000000-0000-4000-8000-000000001894", job_id: retJobId, retainer_period_id: p2Id, row_offset: 2, slot_index: 0, amount: 1250, of_which_recharged: 0, invoice_ref: "PLACE-INV-2", send_date: "2026-12-28", status: "" },
      ],
    ],
  ]);

  const expensesByJobId = new Map([
    [
      projJobId,
      [
        { id: "00000000-0000-4000-8000-000000001895", job_id: projJobId, row_offset: 0, slot_index: 0, amount: 600, description: "Design", received_date: "2026-10-20", status: "Paid", external_app_id: "EXP-1" },
      ],
    ],
    [
      retJobId,
      [
        { id: "00000000-0000-4000-8000-000000001896", job_id: retJobId, retainer_period_id: p1Id, row_offset: 1, slot_index: 0, amount: 150, description: "Hosting", received_date: "2026-11-10", status: "Paid", external_app_id: "EXP-2" },
      ],
    ],
  ]);

  const entityData = {
    now,
    postMonthEndAlertDays: 5,
    relationalBundle: {
      clientId: CLIENT_ID,
      clientName: CLIENT_NAME,
      confirmedJobs: [projJob, retJob],
      pipelineJobs: [],
      invoicesByJobId,
      expensesByJobId,
      retainerPeriodsByJobId: new Map([[retJobId, [
        { id: p1Id, job_id: retJobId, period_index: 0, period_ym: "2026-11", metadata: { sourceRowOffset: 1 } },
        { id: p2Id, job_id: retJobId, period_index: 1, period_ym: "2026-12", metadata: { sourceRowOffset: 2 } },
      ]]]),
      masterMeta: { postMonthEndAlertDays: 5 },
    },
  };

  // Build equivalent sparse 2D grid rows (Confirmed!A1:CR6)
  const makeRow = () => new Array(96).fill("");
  const hdr = makeRow();
  hdr[0] = "Client";
  const rProj = makeRow();
  rProj[0] = "Alpha Ltd"; rProj[1] = "Website Build"; rProj[2] = "WEB-1";
  rProj[32] = 5000; rProj[33] = 1000; rProj[35] = "Project"; rProj[37] = "2026-10-01"; rProj[38] = "2026-11-15";
  rProj[41] = 4000; rProj[42] = "INV-1"; rProj[43] = "2026-10-15"; rProj[45] = "Paid";
  rProj[75] = "Design"; rProj[76] = 600; rProj[77] = "2026-10-20"; rProj[79] = "Paid"; rProj[81] = "EXP-1";

  const rRetParent = makeRow();
  rRetParent[0] = "Kormotech LLC"; rRetParent[1] = "Optimeal Retainer"; rRetParent[2] = "869EAJC4U";
  rRetParent[32] = 1250; rRetParent[33] = 300; rRetParent[35] = "Retainer"; rRetParent[37] = "2026-11-01"; rRetParent[38] = "2026-12-31";

  const rRetChild = makeRow();
  rRetChild[0] = "Kormotech LLC"; rRetChild[1] = "Optimeal Retainer"; rRetChild[2] = "869EAJC4U";
  rRetChild[41] = 1125; rRetChild[42] = "INV-2"; rRetChild[43] = "2026-11-28"; rRetChild[45] = "Paid";
  rRetChild[48] = 125; rRetChild[49] = "PLACE-INV-1"; rRetChild[50] = "2026-12-05"; rRetChild[52] = "";
  rRetChild[75] = "Hosting"; rRetChild[76] = 150; rRetChild[77] = "2026-11-10"; rRetChild[79] = "Paid"; rRetChild[81] = "EXP-2";

  const rRetChild2 = makeRow();
  rRetChild2[0] = "Kormotech LLC"; rRetChild2[1] = "Optimeal Retainer"; rRetChild2[2] = "869EAJC4U";
  rRetChild2[41] = 1250; rRetChild2[42] = "PLACE-INV-2"; rRetChild2[43] = "2026-12-28"; rRetChild2[45] = "";

  const gridData = {
    now,
    postMonthEndAlertDays: 5,
    confirmedData: [hdr, rProj, makeRow(), rRetParent, rRetChild, rRetChild2],
    confirmedDataWide: [hdr, rProj, makeRow(), rRetParent, rRetChild, rRetChild2],
  };

  const entUninv = checkUninvoicedRevenueFromEntities_(CLIENT_NAME, entityData);
  const gridUninv = await checkUninvoicedRevenue_(CLIENT_NAME, "s1", gridData);
  assert.equal(entUninv.length, 2);
  assert.equal(gridUninv.length, 2);
  for (let i = 0; i < 2; i++) {
    assert.equal(entUninv[i].alertKey, gridUninv[i].alertKey);
    assert.equal(entUninv[i].jobType, gridUninv[i].jobType);
    assert.equal(entUninv[i].recognitionSource, gridUninv[i].recognitionSource);
    assert.equal(entUninv[i].recognisedRevenue, gridUninv[i].recognisedRevenue);
    assert.equal(entUninv[i].metadata.jobType, gridUninv[i].metadata.jobType);
  }
  assert.equal(entUninv[0].jobType, "Project");
  assert.equal(entUninv[1].jobType, "Retainer");
  assert.equal(entUninv[1].recognitionSource, "period_invoices");
  assert.equal(entUninv[1].recognisedRevenue, "1250.00");

  const entRev = checkRevenueMismatchFromEntities_(CLIENT_NAME, entityData);
  const gridRev = await checkRevenueMismatch_(CLIENT_NAME, "s1", gridData);
  assert.equal(entRev.length, 1);
  assert.equal(gridRev.length, 1);
  assert.equal(entRev[0].jobType, "Project");
  assert.equal(gridRev[0].jobType, "Project");
  assert.equal(entRev[0].recognitionSource, "job_budget");
  assert.equal(gridRev[0].recognitionSource, "job_budget");

  const entDc = checkDirectCostsMismatchFromEntities_(CLIENT_NAME, entityData);
  const gridDc = await checkDirectCostsMismatch_(CLIENT_NAME, "s1", gridData);
  assert.equal(entDc.length, 2);
  assert.equal(gridDc.length, 2);
  assert.equal(entDc[0].jobType, "Project");
  assert.equal(entDc[1].jobType, "Retainer");
  assert.equal(entDc[1].recognitionSource, "period_invoices");
  assert.equal(gridDc[1].recognitionSource, "period_invoices");

  const entUnrec = checkUnreceivedExpensesFromEntities_(CLIENT_NAME, entityData);
  const gridUnrec = await checkUnreceivedExpenses_(CLIENT_NAME, "s1", gridData);
  assert.equal(entUnrec.length, 2);
  assert.equal(gridUnrec.length, 2);
  assert.equal(entUnrec[0].jobType, "Project");
  assert.equal(entUnrec[1].jobType, "Retainer");
  assert.equal(entUnrec[1].recognitionSource, "period_invoices");
  assert.equal(gridUnrec[1].recognitionSource, "period_invoices");
});

test("Cat188.5: hydrateRevenueMismatchPlaceholderInfo_ hydrates legacy cached uninvoiced_revenue & revenue_mismatch without mutating inputs", async () => {
  const retJobId = "00000000-0000-4000-8000-000000001888";
  const projJobId = "00000000-0000-4000-8000-000000001889";
  const mockSb = makeMockSupabase({
    clients: [{ id: CLIENT_ID, client_name: CLIENT_NAME }],
    pulse_jobs: [
      { id: retJobId, client_id: CLIENT_ID, tab_type: "confirmed", sheet_row_num: 10, customer_name: "Kormotech LLC", job_name: "Optimeal", project_code: "869EAJC4U", job_type: "Retainer", uneven_split: "", revenue: 1250, direct_costs: 0 },
      { id: projJobId, client_id: CLIENT_ID, tab_type: "confirmed", sheet_row_num: 20, customer_name: "Beta Ltd", job_name: "Audit", project_code: "AUD-1", job_type: "Project", uneven_split: "", revenue: 2000, direct_costs: 500 },
    ],
    pulse_job_invoices: [
      { id: "i1", client_id: CLIENT_ID, job_id: retJobId, retainer_period_id: "p1", row_offset: 1, slot_index: 0, invoice_ref: "INV-10", status: "Paid", amount: 1125, of_which_recharged: 0 },
      { id: "i2", client_id: CLIENT_ID, job_id: retJobId, retainer_period_id: "p1", row_offset: 1, slot_index: 1, invoice_ref: "PLACE-INV-1", status: "", amount: 125, of_which_recharged: 0 },
      { id: "i3", client_id: CLIENT_ID, job_id: projJobId, retainer_period_id: null, row_offset: 0, slot_index: 0, invoice_ref: "INV-20", status: "Sent", amount: 2500, of_which_recharged: 0 },
    ],
    pulse_job_expenses: [],
  });

  const legacyAlerts = [
    {
      alertType: "uninvoiced_revenue",
      clientName: CLIENT_NAME,
      endClientName: "Kormotech LLC",
      jobName: "Optimeal",
      projectCode: "869EAJC4U",
      confirmedRow: 11,
      metadata: { endClientName: "Kormotech LLC", jobName: "Optimeal", confirmedRow: 11, periodLabel: "Nov 2026" },
    },
    {
      alertType: "revenue_mismatch",
      clientName: CLIENT_NAME,
      endClientName: "Beta Ltd",
      jobName: "Audit",
      projectCode: "AUD-1",
      confirmedRow: 20,
      revenue: "2000.00",
      totalInvoiced: "2500.00",
      metadata: { endClientName: "Beta Ltd", jobName: "Audit", confirmedRow: 20 },
    },
  ];
  const origSnapshot = JSON.stringify(legacyAlerts);

  const hydrated = await hydrateRevenueMismatchPlaceholderInfo_(legacyAlerts, { supabase: mockSb });
  assert.equal(JSON.stringify(legacyAlerts), origSnapshot, "Input alert objects must never be mutated");
  assert.equal(hydrated[0].jobType, "Retainer");
  assert.equal(hydrated[0].isFixedRetainerPeriod, true);
  assert.equal(hydrated[0].recognitionSource, "period_invoices");
  assert.equal(hydrated[0].recognisedRevenue, "1250.00");
  assert.equal(hydrated[0].metadata.extraPlaceholderInvoiceFee, "125.00");
  assert.equal(hydrated[1].jobType, "Project");
  assert.equal(hydrated[1].recognitionSource, "job_budget");
  assert.equal(hydrated[1].recognisedRevenue, "2000.00");
  assert.equal(hydrated[1].actualTotalInvoiced, "2500.00");
});

test("Cat188.6: Static wiring checks for UI views, helper purity, and SYSTEM_VERSION", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.044, `Expected SYSTEM_VERSION >= 3.044, got ${SYSTEM_VERSION}`);

  const helperSrc = fs.readFileSync(path.join(process.cwd(), "utils/proactiveFinancialImpact.js"), "utf8");
  assert.doesNotMatch(helperSrc, /from\s+["'][^"']*services\//, "Browser-safe helper must never import from services/");

  const noteCompSrc = fs.readFileSync(path.join(process.cwd(), "components/alerts/ProactiveFinancialImpactNote.jsx"), "utf8");
  assert.doesNotMatch(noteCompSrc, EMOJI_RE, "ProactiveFinancialImpactNote must contain no emojis");

  const retainerCardSrc = fs.readFileSync(path.join(process.cwd(), "components/alerts/RetainerInvoiceAlertCard.jsx"), "utf8");
  const retainerCardImpactCount = (retainerCardSrc.match(/<ProactiveFinancialImpactNote alert=\{alert\} \/>/g) || []).length;
  assert.equal(retainerCardImpactCount, 1, `RetainerInvoiceAlertCard.jsx: expected 1 ProactiveFinancialImpactNote render, got ${retainerCardImpactCount}`);

  for (const viewPath of ["components/AlertSelectionView.jsx", "components/NonAdminAlertListView.jsx"]) {
    const src = readModuleFamilySource(process.cwd(), viewPath);
    const jobTypeCount = (src.match(/resolveProactiveJobTypeLabel\(alert\)/g) || []).length;
    assert.ok(jobTypeCount >= 5, `${viewPath}: expected >=5 resolveProactiveJobTypeLabel renders, got ${jobTypeCount}`);
    assert.ok(src.includes("<RetainerInvoiceAlertCard"), `${viewPath}: expected <RetainerInvoiceAlertCard render`);
    const impactNoteCount = (src.match(/<ProactiveFinancialImpactNote alert=\{alert\} \/>/g) || []).length + retainerCardImpactCount;
    assert.equal(impactNoteCount, 12, `${viewPath}: expected 12 ProactiveFinancialImpactNote renders (inline + RetainerInvoiceAlertCard), got ${impactNoteCount}`);
  }
});
