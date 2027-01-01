/**
 * ============================================================================
 * CAT271: 24-48H CODE REVIEW REMEDIATION REGRESSION SUITE (`v3.237`)
 * ============================================================================
 * Covers all critical & high fixes from the `8f550a97..f5b23eb2` review:
 *   1. Cross-tenant JSON array type confusion in `resolveSupabaseSheetContext`
 *      + fail-closed `buildScopedPrecomputedAlertsPayload` + non-admin sanitization
 *   2. Wave 10 supplier bill multi-leg dual-bucket budget allocation & cross-bucket
 *      replacement subtraction
 *   3. Wave 10 `applyWave10PortalParentRowValues_` retires `Col M` day-rate formulas
 *      and `relationalPortalJobsService` preserves dual cost buckets + opt-out
 *   4. Wave 10 unified retainer child vector dual direct costs (unbilled forecast,
 *      multi-month billing-group spread, paused, closed_pin)
 *   5. Expense automator `resolveExpenseAutoCostCategoryForRepo` classifies
 *      pass-through bills from CoA even on placeholders with DB default 'contractor'
 *   6. `retainerSplitDirectCostsHelper` parses comma-formatted currency and routes
 *      dual/pass-through direct costs accurately
 *   7. `resolveNbDualDirectCostsPctUpdate` preserves sibling percentage on partial
 *      updates + `computeWave10LockedContractorFromExpenses` preserves credit notes
 *   8. `deferredCommitAndRecalcCoordinator` runs `postFlushCallbacks` on
 *      direct-recalc-only frames & `ssrSession` `parseCookies` guards prototypes
 * ============================================================================
 */

import test from "node:test";
import assert from "node:assert/strict";
import { resolveSupabaseSheetContext, invalidateSheetContextCache } from "../../services/masterEngineCore.js";
import { buildScopedPrecomputedAlertsPayload } from "../../services/precomputedAlertsBootstrapService.js";
import {
  resolveExpenseAutoCostCategoryForRepo,
  computeWave10LockedContractorFromExpenses,
  applyWave10PortalParentRowValues_,
  stepWave10BillJobBudgetPatch_,
  resolveNbDualDirectCostsPctUpdate,
} from "../../services/directCostsV2JobReadWriteHelpers.js";
import { computeJobVectors } from "../../services/calcEngine/jobVectors.js";
import {
  parseOptionalSplitDirectCosts,
  buildChildDirectCostColumnsFromSplit,
} from "../../services/retainerSplitDirectCostsHelper.js";
import { buildWave10JobRowFormulas } from "../../services/sheetBridge/wave10SheetFormulas.js";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";
import { parseCookies } from "../../services/ssrSession.js";
import {
  withDeferredClientCommit,
  registerDeferredPostFlushCallback,
  tryCaptureDeferredPureRecalc_,
} from "../../services/deferredCommitAndRecalcCoordinator.js";
import {
  computeDualBucketExpenseSummary,
} from "../../utils/directCostCategoryHelper.js";
import {
  buildQuickPlaceInvoicePayload,
} from "../../utils/rechargedMatchHelpers.js";
import { computeRetainerMoveInvoicePreviewDirect } from "../../services/retainerMoveInvoiceService.js";
import { consolidateLegacyVariableRetainerInPlaceImpl } from "../../services/unifiedRetainerConsolidationHelper.js";

test("Cat271.1 — resolveSupabaseSheetContext rejects non-string arrays and mismatched tenant bindings", async (t) => {
  const clientAId = makeSyntheticUuid(27101);
  const clientBId = makeSyntheticUuid(27102);
  const fA = buildPureRelationalPhase9TenantFixture({
    clientId: clientAId,
    clientName: "Alpha Co",
    clientSheetId: "sb-client-alpha_co",
    masterSheetId: "sb-master-alpha_co",
    reconSheetId: "sb-recon-alpha_co",
  });
  const fB = buildPureRelationalPhase9TenantFixture({
    clientId: clientBId,
    clientName: "Beta Co",
    clientSheetId: "sb-client-beta_co",
    masterSheetId: "sb-master-beta_co",
    reconSheetId: "sb-recon-beta_co",
  });
  const seed = {
    ...fA.tables,
    clients: [...fA.tables.clients, ...fB.tables.clients],
    tenant_key_info: [...fA.tables.tenant_key_info, ...fB.tables.tenant_key_info],
  };
  resetOfflineHarness({ supabaseSeed: seed, supabaseOptions: { strictSchema: true } });
  invalidateSheetContextCache();
  t.after(() => invalidateSheetContextCache());

  // Non-string array clientId must NEVER coerce to victim UUID via String(["<uuid>"])
  const arrBypass = await resolveSupabaseSheetContext({
    clientId: /** @type {any} */ ([clientBId]),
    clientName: "Alpha Co",
  });
  assert.equal(arrBypass?.clientId ?? null, clientAId, "Array clientId must not resolve to victim tenant");

  // Explicit mismatch between string clientId and string clientName must return null
  const mismatch = await resolveSupabaseSheetContext({
    clientId: clientBId,
    clientName: "Alpha Co",
  });
  assert.equal(mismatch, null, "Mismatched clientId and clientName must fail closed");
});

test("Cat271.2 — buildScopedPrecomputedAlertsPayload fails closed when sessionUser is null", async () => {
  const res = await buildScopedPrecomputedAlertsPayload({
    sessionUser: null,
    allowSupabaseFallbacks: false,
  });
  assert.equal(res.available, false);
  assert.deepEqual(res.alerts, []);
  assert.deepEqual(res.proactiveAlerts, []);
  assert.deepEqual(res.noActionAlerts, []);
  assert.equal(res.totalAlerts, 0);
  assert.equal(res.noActionCount, 0);
  assert.equal(res.isStale, false);
  assert.equal(typeof res._timing?.totalMs, "number");
});

test("Cat271.3 — Wave 10 multi-leg bill allocation accumulates dual budgets and handles cross-bucket replacements", () => {
  const job = {
    id: "j-alloc-1",
    direct_costs: 6500,
    jc_contractor_costs: 5000,
    jc_external_costs: 1500,
  };

  // Leg 1: replace prior £300 passthrough placeholder with £200 contractor bill
  const priorBucket = { total: 300, contractor: 0, passthrough: 300 };
  const leg1 = stepWave10BillJobBudgetPatch_({
    job,
    costCat: "contractor",
    netAmount: 200,
    priorBucket,
    subtractPrior: true,
    workingDc: 6500,
    workingContr: 5000,
    workingPt: 1500,
    isWave10: true,
  });
  assert.equal(leg1.patch.jc_contractor_costs, 5200);
  assert.equal(leg1.patch.jc_external_costs, 1200);
  assert.equal(leg1.patch.direct_costs, 6400);

  // Leg 2 on SAME job: add £400 passthrough bill — must preserve Leg 1 contractor bump!
  const leg2 = stepWave10BillJobBudgetPatch_({
    job,
    costCat: "passthrough",
    netAmount: 400,
    priorBucket,
    subtractPrior: false,
    workingDc: leg1.nextDc,
    workingContr: leg1.nextContr,
    workingPt: leg1.nextPt,
    isWave10: true,
  });
  assert.equal(leg2.patch.jc_contractor_costs, 5200);
  assert.equal(leg2.patch.jc_external_costs, 1600);
  assert.equal(leg2.patch.direct_costs, 6800);
});

test("Cat271.4 — applyWave10PortalParentRowValues_ retires Col M day-rate formulas and writes Wave 10 formulas", () => {
  const row = new Array(40).fill("");
  const cols = { revenue: 32, startDate: 37, endDate: 38, contractorCosts: 10, externalCosts: 16 };
  applyWave10PortalParentRowValues_(
    row,
    { revenue: 2750, startDate: "2026-01-01", endDate: "2026-01-31", contractorCosts: "", externalCosts: 500, jobCostingOptOut: false },
    cols,
    5,
    {
      dcCfg: { useDirectContractorCosts: true, useDirectPassthroughCosts: true, jobCostingPct: 0.72727273 },
      canEnterFormulas: false,
      parseMoneyOrBlankFn: (v) => (v === "" ? "" : Number(v)),
      sanitizeFormulaFn: (s) => s,
      toSheetDateFn: (d) => d,
      resolvedEndDate: "2026-01-31",
    }
  );
  const f5 = buildWave10JobRowFormulas(5);
  assert.equal(row[10], f5.autoContractorFormula, "Blank Col K with active pct and no opt-out gets auto formula");
  assert.equal(row[12], "", "Retired Col M must stay blank");
  assert.equal(row[13], f5.equivContractorFormula);
  assert.equal(row[14], f5.contractorCheckFormula);
  assert.equal(row[16], 500);
  assert.equal(row[33], f5.totalDirectCostsFormula);

  // With jobCostingOptOut = true, blank Col K must NOT stamp auto formula
  const rowOptOut = new Array(40).fill("");
  applyWave10PortalParentRowValues_(
    rowOptOut,
    { revenue: 2750, contractorCosts: "", externalCosts: 0, jobCostingOptOut: true },
    cols,
    6,
    {
      dcCfg: { useDirectContractorCosts: true, useDirectPassthroughCosts: true, jobCostingPct: 0.72727273 },
      canEnterFormulas: false,
      parseMoneyOrBlankFn: (v) => (v === "" ? "" : Number(v)),
      sanitizeFormulaFn: (s) => s,
      toSheetDateFn: (d) => d,
      resolvedEndDate: "2026-01-31",
    }
  );
  assert.equal(rowOptOut[10], "");
  assert.equal(rowOptOut[12], "");
});

test("Cat271.5 — Wave 10 unified retainer child vectors preserve unbilled forecast DC and zero paused months", () => {
  const tki = {
    revenue_or_income_mode: "Revenue",
    use_direct_contractor_costs: "Yes",
    use_direct_passthrough_costs: "Yes",
    job_costing_pct: 0,
    key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "v10.0" },
  };
  const job = {
    id: "j-uni-dc",
    tab_type: "confirmed",
    customer_name: "Acme",
    job_name: "Unified Retainer",
    job_type: "Retainer",
    retainer_series_id: "ser-1",
    start_date: "2026-01-01",
    end_date: "2026-03-31",
    revenue: 10000,
    direct_costs: 4000,
    jc_contractor_costs: 3000,
    jc_external_costs: 1000,
    vat_applicable: "Yes",
    product_line: "PL1",
  };
  const periods = [
    { id: "p-1", job_id: job.id, retainer_series_id: "ser-1", period_index: 0, period_ym: "2026-01", revenue: 10000, direct_costs: 4000, period_status: "active", metadata: { unifiedPeriodAnchor: true } },
    { id: "p-2", job_id: job.id, retainer_series_id: "ser-1", period_index: 1, period_ym: "2026-02", revenue: 0, direct_costs: 0, period_status: "paused", metadata: { unifiedPeriodAnchor: true } },
    { id: "p-3", job_id: job.id, retainer_series_id: "ser-1", period_index: 2, period_ym: "2026-03", revenue: 10000, direct_costs: 4000, period_status: "active", metadata: { unifiedPeriodAnchor: true } },
  ];
  const vecs = computeJobVectors({
    jobs: [job],
    invoices: [],
    expenses: [],
    retainerPeriods: periods,
    tenantKeyInfo: tki,
    tabType: "confirmed",
  });
  const childRows = vecs.filter((v) => v.isChildRow);
  assert.equal(childRows.length, 3);
  // Unbilled forecast period Jan MUST preserve pro-rata dual DC (3000 contractor / 1000 passthrough), NOT 0!
  assert.equal(childRows[0].ewContractorPm, 3000);
  assert.equal(childRows[0].ewPassthroughPm, 1000);
  assert.equal(childRows[0].euIncPm, 9000);
  // Paused period Feb MUST be zero
  assert.equal(childRows[1].ewContractorPm, 0);
  assert.equal(childRows[1].ewPassthroughPm, 0);
  assert.equal(childRows[1].euIncPm, 0);
  // Unbilled forecast period Mar MUST preserve pro-rata dual DC
  assert.equal(childRows[2].ewContractorPm, 3000);
  assert.equal(childRows[2].ewPassthroughPm, 1000);
});

test("Cat271.6 — Placeholder DB default 'contractor' does not block CoA pass-through classification", () => {
  const repo = {
    tenantKeyInfo: {
      use_direct_contractor_costs: "Yes",
      use_direct_passthrough_costs: "Yes",
      contractor_categories: ["320 - Freelancers"],
      passthrough_categories: ["327 - Media Spend"],
      key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "v10.0" },
    },
  };
  const placeholderExp = {
    is_placeholder: true,
    external_app_id: "PLACE-EXP-2026-01",
    description: "Placeholder - auto",
    cost_category: "contractor", // DB default from Migration 0096
  };
  const cat = resolveExpenseAutoCostCategoryForRepo(
    repo,
    { accountName: "327 - Media Spend" },
    placeholderExp,
    { jobExpensesReady: true }
  );
  assert.equal(cat, "passthrough");
  assert.equal(placeholderExp.cost_category, "passthrough");

  // Explicitly locked user category on placeholder MUST be preserved
  const lockedPh = {
    is_placeholder: true,
    cost_category: "contractor",
    field_notes: { _costCategoryExplicit: true },
  };
  assert.equal(
    resolveExpenseAutoCostCategoryForRepo(repo, { accountName: "327 - Media Spend" }, lockedPh, { jobExpensesReady: true }),
    "contractor"
  );
});

test("Cat271.7 — Retainer split parser, dual cost routing, credit-note sign preservation & sibling % preservation", () => {
  assert.deepEqual(parseOptionalSplitDirectCosts("£1,250.50"), { hasValue: true, value: 1250.5, error: null });
  assert.deepEqual(parseOptionalSplitDirectCosts("1,250.00"), { hasValue: true, value: 1250, error: null });

  const ptCols = buildChildDirectCostColumnsFromSplit({
    tenantKeyInfo: {
      use_direct_contractor_costs: "No",
      use_direct_passthrough_costs: "Yes",
      key_info_extra: { wave10DirectCostsMigrated: true, templateVersion: "v10.0" },
    },
    dirCostVal: 750,
    isJobCosting: true,
  });
  assert.deepEqual(ptCols, { jc_contractor_costs: null, jc_external_costs: 750 });

  const locked = computeWave10LockedContractorFromExpenses(
    [
      { amount: 1000, cost_category: "contractor", status: "Paid", external_app_id: "BILL-1", description: "Dev bill" },
      { amount: -250, cost_category: "contractor", status: "Paid", external_app_id: "CN-1", description: "Dev credit" },
      { amount: 500, cost_category: "passthrough", status: "Paid", external_app_id: "BILL-2", description: "Media bill" },
    ],
    { jc_external_costs: 500 },
    { use_direct_contractor_costs: "Yes", use_direct_passthrough_costs: "Yes", key_info_extra: { wave10DirectCostsMigrated: true } }
  );
  assert.equal(locked.nextContractor, 750);
  assert.equal(locked.nextDirectCosts, 1250);

  const dualSum = computeDualBucketExpenseSummary({
    expenses: [
      { amount: 1000, cost_category: "contractor", status: "Paid" },
      { amount: -200, cost_category: "contractor", status: "Paid" },
    ],
    contractorBudget: 1500,
    passthroughBudget: 0,
  });
  assert.equal(dualSum.billedContractor, 800);
  assert.equal(dualSum.leftToReceiveContractor, 700);

  const nbPartial = resolveNbDualDirectCostsPctUpdate({
    existingContractorPct: "15%",
    existingPassthroughPct: "5%",
    directContractorCostsPct: "20%",
  });
  assert.equal(nbPartial.nextDcPct, "25%");
  assert.equal(nbPartial.contrRatio, 0.2);
  assert.equal(nbPartial.ptRatio, 0.05);

  // Zero-day payment terms preserved in buildQuickPlaceInvoicePayload
  const qPayload = buildQuickPlaceInvoicePayload({
    alert: { summary: { invoiceNo: "INV-01", amount: 500, sentDate: "01/01/2026", status: "Sent" } },
    jobRow: { client: "Acme" },
    slotNum: 1,
    slot: {},
    rowNum: 2,
    option: { rechargedMatchDetails: { daysToPay: 0 } },
    targetClientId: "cid-1",
    tenantClientName: "Acme Co",
  });
  assert.equal(qPayload.body.invoice.daysToPay, 0, "0-day payment terms must NOT be clobbered to 30");
});

test("Cat271.8 — parseCookies guards prototype keys & deferred coordinator runs postFlushCallbacks on recalc-only frame", async () => {
  const cookies = parseCookies("a=1; __proto__=evil; constructor=bad; b=2");
  assert.equal(Object.getPrototypeOf(cookies), null);
  assert.equal(cookies.a, "1");
  assert.equal(cookies.b, "2");
  assert.equal("constructor" in cookies, false);

  const cid = makeSyntheticUuid(27199);
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: cid,
    clientName: "Flush Test",
    clientSheetId: "sb-client-flush_test",
    masterSheetId: "sb-master-flush_test",
    reconSheetId: "sb-recon-flush_test",
  });
  resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });
  invalidateSheetContextCache();

  let flushed = false;
  await withDeferredClientCommit({ clientId: cid, clientName: "Flush Test" }, async () => {
    tryCaptureDeferredPureRecalc_({ clientId: cid, clientName: "Flush Test", persist: true });
    registerDeferredPostFlushCallback({ clientId: cid, clientName: "Flush Test" }, async () => {
      flushed = true;
    });
  });
  assert.equal(flushed, true, "postFlushCallbacks must run even on direct-recalc-only frames");
});

test("Cat271.9 — computeRetainerMoveInvoicePreviewDirect converts foreign-currency accounting invoice to home currency", async () => {
  const clientId = makeSyntheticUuid(27120);
  const jobId = makeSyntheticUuid(27121);
  const seriesId = makeSyntheticUuid(27122);
  const f = buildPureRelationalPhase9TenantFixture({
    clientId,
    clientName: "FX Retainer Co",
    clientSheetId: "sb-client-fx_retainer_co",
    masterSheetId: "sb-master-fx_retainer_co",
    reconSheetId: "sb-recon-fx_retainer_co",
  });
  f.tables.tenant_key_info[0].accounting_tool = "Xero";
  f.tables.tenant_key_info[0].currency_symbol = "£";
  f.tables.pulse_retainer_series = [
    {
      id: seriesId,
      client_id: clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_key: "acme::ret",
      customer_name: "Acme",
      job_name: "Retainer",
      base_revenue: 800,
      base_direct_costs: 0,
      start_date: "2026-01-01",
      end_date: "2026-03-31",
      billing_interval_months: 1,
    },
  ];
  f.tables.pulse_jobs = [
    {
      id: jobId,
      client_id: clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: seriesId,
      sheet_row_num: 2,
      sheet_child_row_count: 1,
      customer_name: "Acme",
      job_name: "Retainer",
      revenue: 800,
      direct_costs: 0,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "2026-01-01",
      end_date: "2026-03-31",
      extra_fields: {},
      custom_formulas: {},
      cell_notes: {},
    },
  ];
  f.tables.pulse_retainer_periods = [
    {
      id: makeSyntheticUuid(27123),
      client_id: clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: seriesId,
      job_id: jobId,
      period_index: 0,
      period_ym: "2026-01",
      start_date: "2026-01-01",
      end_date: "2026-01-31",
      revenue: 800,
      direct_costs: 0,
      metadata: { sourceRowOffset: 1 },
    },
  ];
  f.tables.accounting_invoices = [
    {
      id: makeSyntheticUuid(27124),
      client_id: clientId,
      client_name: f.clientName,
      record_kind: "invoice",
      external_id: "xero-usd-1",
      invoice_number: "INV-USD-1",
      invoice_type: "ACCREC",
      status: "AUTHORISED",
      contact_name: "Acme",
      issue_date: "2026-01-15",
      due_date: "2026-02-14",
      currency_code: "USD",
      currency_rate: 1.25, // Xero: 1 GBP = 1.25 USD -> 1000 USD = 800 GBP
      sub_total: 1000,
      tax_total: 0,
      total: 1000,
      recharged_amount: 0,
      line_items: [{ lineId: "l1", description: "Monthly retainer", amount: 1000, isRecharged: false }],
    },
  ];
  resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });
  invalidateSheetContextCache();

  const preview = await computeRetainerMoveInvoicePreviewDirect({
    clientId,
    clientSheetId: "sb-client-fx_retainer_co",
    clientName: f.clientName,
    jobUuid: jobId,
    client: "Acme",
    jobName: "Retainer",
    possibleMatchInvoiceNo: "INV-USD-1",
    possibleMatchAmount: 1000,
    possibleMatchSentDate: "15/01/2026",
  });
  assert.equal(preview.success, true);
  assert.equal(preview.invoiceAmount, 800, "USD 1000 @ Xero rate 1.25 must convert to GBP 800");
  assert.equal(preview.invoiceNetFee, 800);
});

test("Cat271.10 — consolidateLegacyVariableRetainerInPlaceImpl repoints commissions/recognition schedules and preserves manual placeholders", async () => {
  const clientId = makeSyntheticUuid(27130);
  const seriesId = makeSyntheticUuid(27131);
  const anchorJobId = makeSyntheticUuid(27132);
  const sibJobId = makeSyntheticUuid(27133);
  const manualInvId = makeSyntheticUuid(27134);
  const autoInvId = makeSyntheticUuid(27135);
  const commInstId = makeSyntheticUuid(27136);
  const recSchedKeepId = makeSyntheticUuid(27137);
  const recSchedConflictId = makeSyntheticUuid(27138);
  const f = buildPureRelationalPhase9TenantFixture({
    clientId,
    clientName: "Consolidate Co",
    clientSheetId: "sb-client-consolidate_co",
    masterSheetId: "sb-master-consolidate_co",
    reconSheetId: "sb-recon-consolidate_co",
  });
  const anchorJob = {
    id: anchorJobId,
    client_id: clientId,
    client_name: f.clientName,
    tab_type: "confirmed",
    retainer_series_id: seriesId,
    sheet_row_num: 2,
    customer_name: "Acme",
    job_name: "Var Ret",
    job_type: "Retainer",
    start_date: "2026-01-01",
    end_date: "2026-01-31",
    revenue: 1000,
    direct_costs: 0,
    uneven_split: "[VarRetainer]",
  };
  const sibJob = {
    ...anchorJob,
    id: sibJobId,
    sheet_row_num: 3,
    start_date: "2026-02-01",
    end_date: "2026-02-28",
    revenue: 1200,
  };
  f.tables.pulse_retainer_series = [
    {
      id: seriesId,
      client_id: clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_key: "acme::var",
      series_type: "variable",
      customer_name: "Acme",
      job_name: "Var Ret",
      base_revenue: 1000,
      base_direct_costs: 0,
      start_date: "2026-01-01",
      end_date: "2026-02-28",
    },
  ];
  f.tables.pulse_jobs = [anchorJob, sibJob];
  f.tables.pulse_job_invoices = [
    {
      id: autoInvId,
      client_id: clientId,
      client_name: f.clientName,
      job_id: sibJobId,
      row_offset: 0,
      slot_index: 0,
      invoice_ref: "PLACE-INV-2026-02",
      amount: 1200,
      send_date: "2026-02-28",
      is_placeholder: true,
    },
    {
      id: manualInvId,
      client_id: clientId,
      client_name: f.clientName,
      job_id: sibJobId,
      row_offset: 0,
      slot_index: 1,
      invoice_ref: "Forecast fee TBC",
      amount: 500,
      send_date: "2026-02-15",
      is_placeholder: true,
    },
  ];
  f.tables.pulse_job_commission_instalments = [
    {
      id: commInstId,
      client_id: clientId,
      job_id: sibJobId,
      commission_id: makeSyntheticUuid(27139),
      scheduled_ym: "2026-02",
      unweighted_amount: 120,
      status: "scheduled",
    },
  ];
  f.tables.pulse_job_recognition_schedules = [
    { id: makeSyntheticUuid(27140), client_id: clientId, job_id: anchorJobId, period_ym: "2026-01", revenue_amount: 1000 },
    { id: recSchedKeepId, client_id: clientId, job_id: sibJobId, period_ym: "2026-02", revenue_amount: 1200 },
    { id: recSchedConflictId, client_id: clientId, job_id: sibJobId, period_ym: "2026-01", revenue_amount: 100 },
  ];
  const h = resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });

  await consolidateLegacyVariableRetainerInPlaceImpl({
    sessionUser: { email: "admin@test.local", role: "Admin", isAdmin: true },
    clientId,
    clientSheetId: "sb-client-consolidate_co",
    clientName: f.clientName,
    jobId: anchorJobId,
    retainerSeriesId: seriesId,
    resolveContext_: async () => ({
      supabase: h.supabase,
      sbCtx: { clientId, clientName: f.clientName, clientSheetId: "sb-client-consolidate_co", masterSheetId: "sb-master-consolidate_co" },
    }),
    loadRetainerState_: async () => ({
      jobRow: anchorJob,
      seriesRow: f.tables.pulse_retainer_series[0],
      siblingVarJobs: [anchorJob, sibJob],
      rawTiers: [],
      status: { schemaReady: true },
      tki: f.tables.tenant_key_info[0],
    }),
    materializeCompiledSchedule_: async () => ({ compiledPeriods: [], totalChildRowCount: 0 }),
  });

  const invsAfter = h.supabase.__getRows("pulse_job_invoices");
  assert.equal(invsAfter.some((r) => r.id === autoInvId), false, "Auto placeholder PLACE-INV-* must be removed");
  const manualAfter = invsAfter.find((r) => r.id === manualInvId);
  assert.ok(manualAfter, "Manual placeholder must be preserved");
  assert.equal(manualAfter.job_id, anchorJobId, "Manual placeholder must be migrated to anchorJob");

  const commAfter = h.supabase.__getRows("pulse_job_commission_instalments").find((r) => r.id === commInstId);
  assert.ok(commAfter, "Commission instalment must survive consolidation");
  assert.equal(commAfter.job_id, anchorJobId);

  const recAfter = h.supabase.__getRows("pulse_job_recognition_schedules");
  const recKeep = recAfter.find((r) => r.id === recSchedKeepId);
  assert.ok(recKeep && recKeep.job_id === anchorJobId, "Non-conflicting recognition schedule must move to anchorJob");
  assert.equal(recAfter.some((r) => r.id === recSchedConflictId), false, "Conflicting period_ym recognition schedule must be deduped cleanly");
});
