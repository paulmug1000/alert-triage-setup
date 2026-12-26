/**
 * Cat215: Unified Retainer Bridge/Automator Protection & Tranche Discrepancy Parity
 *
 * Regression tests for:
 *   - Cat215.1: `relationalComparisonPersistenceService.loadDomainContextData_` loads
 *               `paymentTranches` (`loadClientPaymentTranchesBundle`) and
 *               `directCostOverheadAllocations` into `entityInputs`, matching
 *               `nativeMasterComparisonService` verbatim.
 *   - Cat215.2: `collapseInboundUnifiedRetainersFromSheetBridge` + `extractFixedRetainerPeriodsForJob`
 *               preserves `raw_scalars["30"] === ""`, canonical `series_key` / `_preservedRetainerSeriesId`,
 *               multi-row `rowSpan` periods (e.g. 4+ expenses), service-month `period_ym` / `start_date` / `end_date`,
 *               and avoids false revenue/direct-cost overrides even when past unsent invoices share a rolled-forward send date.
 *   - Cat215.3: `auditRetainerInvoicesOnRepo_`, `detectCollapsedRepoInvoiceInputs_`, and
 *               `auditAllOutgoingsGapsOnRepo` preserve multi-row `unifiedPeriodAnchor` retainers
 *               without shrinking `sheet_child_row_count`, tripping false `=AG` collapse errors,
 *               or injecting phantom overflow placeholders on overridden/zero-DC periods.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { collapseInboundUnifiedRetainersFromSheetBridge } from "../../services/sheetBridge/unifiedRetainerBridgeCodec.js";
import { extractFixedRetainerPeriodsForJob } from "../../services/phase8BridgeLayoutService.js";
import {
  auditRetainerInvoicesOnRepo_,
  detectCollapsedRepoInvoiceInputs_,
} from "../../services/automators/pureInvoiceAutomatorService.js";
import { auditAllOutgoingsGapsOnRepo } from "../../services/automators/pureExpenseAutomatorService.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "../..");

test("Cat215.1 — relationalComparisonPersistenceService loads paymentTranches and directCostOverheadAllocations", () => {
  const src = fs.readFileSync(
    path.join(ROOT, "services/relationalComparisonPersistenceService.js"),
    "utf8"
  );
  assert.match(
    src,
    /import\s*\{\s*loadClientPaymentTranchesBundle\s*\}\s*from\s*"\.\/paymentTranchesSchemaStatus\.js"/,
    "Must import loadClientPaymentTranchesBundle"
  );
  assert.match(
    src,
    /loadClientPaymentTranchesBundle\(\s*supabase\s*,\s*ctx\.clientId\s*,\s*\{\s*tki\s*\}\s*\)/,
    "Must load all 3 tranche domains via loadClientPaymentTranchesBundle"
  );
  assert.match(
    src,
    /paymentTranches:\s*paymentTranchesBundle\?\.tranches\s*\|\|\s*jobsBundle\?\.paymentTranches\s*\|\|\s*\[\]/,
    "Must pass paymentTranches into entityInputs"
  );
  assert.match(
    src,
    /directCostOverheadAllocations:\s*inputsBundle\?\.directCostOverheadAllocations\s*\|\|\s*\[\]/,
    "Must pass directCostOverheadAllocations into entityInputs"
  );
});

test("Cat215.2 — inbound unified retainer collapse + period extraction preserves series, multi-row spans & service months", () => {
  const jobId = "2d24fa06-5c3f-4c84-b726-f451b85e30c0";
  const seriesId = "70d04366-1a6c-45dc-a8a8-fa8e78678c2f";
  const existingSeries = [
    {
      id: seriesId,
      tab_type: "confirmed",
      series_type: "fixed",
      series_key: "vr::yondr | editorial::editorial work",
      customer_name: "Yondr | Editorial",
      series_name: "Editorial work",
      metadata: { source: "phase4_consolidated_variable_retainer" },
    },
  ];
  const existingJob = {
    id: jobId,
    client_id: "c1",
    client_name: "Incredibble",
    tab_type: "confirmed",
    retainer_series_id: seriesId,
    customer_name: "Yondr | Editorial",
    job_name: "Editorial work",
    revenue: 4170,
    direct_costs: 2250,
    vat_applicable: "Yes",
    job_type: "Retainer",
    product_line: "",
    start_date: "1-Feb-26",
    end_date: "31-Dec-2050",
    no_end_date: true,
    sheet_row_num: 40,
    raw_scalars: {
      "0": "Yondr | Editorial",
      "1": "Editorial work",
      "30": "[UnifiedRetainer] stale tag",
      "32": 4170,
      "33": 2250,
    },
  };
  const existingPeriods = [
    {
      id: "p-feb",
      job_id: jobId,
      retainer_series_id: seriesId,
      period_index: 0,
      period_ym: "2026-02",
      start_date: "1-Feb-26",
      end_date: "28-Feb-26",
      revenue: 2963.51,
      direct_costs: 1085,
      vat_applicable: "Yes",
      rate_tier_id: "tier-1",
      period_status: "active",
      is_manual_override: true,
      billing_group_key: "",
      metadata: { sourceRowOffset: 1, unifiedPeriodAnchor: true, revenueOverridden: true, directCostOverridden: true },
    },
    {
      id: "p-mar",
      job_id: jobId,
      retainer_series_id: seriesId,
      period_index: 1,
      period_ym: "2026-03",
      start_date: "1-Mar-26",
      end_date: "31-Mar-26",
      revenue: 4170,
      direct_costs: 0,
      vat_applicable: "Yes",
      rate_tier_id: "tier-1",
      period_status: "active",
      is_manual_override: true,
      billing_group_key: "",
      metadata: { sourceRowOffset: 3, unifiedPeriodAnchor: true, directCostOverridden: true },
    },
    {
      id: "p-apr",
      job_id: jobId,
      retainer_series_id: seriesId,
      period_index: 2,
      period_ym: "2026-04",
      start_date: "1-Apr-26",
      end_date: "30-Apr-26",
      revenue: 4170,
      direct_costs: 2250,
      vat_applicable: "Yes",
      rate_tier_id: "tier-1",
      period_status: "active",
      is_manual_override: false,
      billing_group_key: "",
      metadata: { sourceRowOffset: 4, unifiedPeriodAnchor: true },
    },
  ];

  // Simulate outbound-projected sheet rows where Feb has 4 expenses (overflow row),
  // and BOTH Mar & Apr have rolled-forward unsent invoices dated "5-Jan-27".
  const parsedJobs = [
    {
      sheet_row_num: 40,
      series_key: "fr::r40::yondr | editorial::editorial work",
      customer_name: "Yondr | Editorial",
      job_name: "Editorial work - Feb 2026",
      uneven_split: `[UnifiedRetainer] Editorial work | job:${jobId} | ym:2026-02`,
      revenue: 2963.51,
      direct_costs: 1085,
      vat_applicable: "Yes",
      invoices: [{ amount: 2963.51, send_date: "26-Feb-26", invoice_ref: "T1", status: "Paid" }],
      expenses: [
        { description: "E1", amount: 300, received_date: "26-Feb-26" },
        { description: "E2", amount: 300, received_date: "26-Feb-26" },
        { description: "E3", amount: 300, received_date: "26-Feb-26" },
      ],
    },
    {
      sheet_row_num: 41,
      series_key: "fr::r41::yondr | editorial::editorial work",
      customer_name: "Yondr | Editorial",
      job_name: "Editorial work - Feb 2026 (cont. 2)",
      uneven_split: `[UnifiedRetainer] Editorial work | job:${jobId} | ym:2026-02 | overflow:1`,
      revenue: 0,
      direct_costs: 0,
      vat_applicable: "Yes",
      invoices: [],
      expenses: [{ description: "E4", amount: 185, received_date: "26-Feb-26" }],
    },
    {
      sheet_row_num: 42,
      series_key: "fr::r42::yondr | editorial::editorial work",
      customer_name: "Yondr | Editorial",
      job_name: "Editorial work - Mar 2026",
      uneven_split: `[UnifiedRetainer] Editorial work | job:${jobId} | ym:2026-03`,
      revenue: 4170,
      direct_costs: 0,
      vat_applicable: "Yes",
      invoices: [{ amount: 4170, send_date: "5-Jan-27", invoice_ref: "", status: "" }],
      expenses: [],
    },
    {
      sheet_row_num: 43,
      series_key: "fr::r43::yondr | editorial::editorial work",
      customer_name: "Yondr | Editorial",
      job_name: "Editorial work - Apr 2026",
      uneven_split: `[UnifiedRetainer] Editorial work | job:${jobId} | ym:2026-04`,
      revenue: 4170,
      direct_costs: 2250,
      vat_applicable: "Yes",
      invoices: [{ amount: 4170, send_date: "5-Jan-27", invoice_ref: "", status: "" }],
      expenses: [{ description: "DC", amount: 2250, received_date: "26-Apr-26" }],
    },
  ];

  const collapsed = collapseInboundUnifiedRetainersFromSheetBridge({
    parsedJobs,
    existingJobs: [existingJob],
    existingPeriods,
    existingSeries,
  });
  assert.equal(collapsed.length, 1);
  const cj = collapsed[0];
  assert.equal(cj.id, jobId);
  assert.equal(cj.series_key, "vr::yondr | editorial::editorial work");
  assert.equal(cj._preservedRetainerSeriesId, seriesId);
  assert.equal(cj.raw_scalars["30"], "");
  assert.equal(cj.sheet_child_row_count, 4);
  assert.equal(cj.extra_fields["1:32"], undefined, "Projected invoice sum matching existing period must not emit false override");
  assert.equal(cj.extra_fields["1:33"], undefined, "Projected expense sum matching existing period must not emit false override");
  assert.ok(cj.extra_fields._unifiedPeriodMetaByOffset?.["3"]?.periodYm === "2026-03");
  assert.ok(cj.extra_fields._unifiedPeriodMetaByOffset?.["4"]?.periodYm === "2026-04");

  const extracted = extractFixedRetainerPeriodsForJob({
    job: { ...cj, retainer_series_id: seriesId },
    seriesById: new Map([[seriesId, existingSeries[0]]]),
    invoicesForJob: cj.invoices,
    expensesForJob: cj.expenses,
    existingPeriods,
  });
  assert.equal(extracted.periods.length, 3, "Rolled-forward shared send_date must not merge Mar and Apr periods");
  assert.deepEqual(
    extracted.periods.map((p) => p.period_ym),
    ["2026-02", "2026-03", "2026-04"]
  );
  assert.deepEqual(
    extracted.periods.map((p) => p.metadata.sourceRowOffset),
    [1, 3, 4]
  );
  assert.equal(extracted.periods[0].revenue, 2963.51);
  assert.equal(extracted.periods[0].direct_costs, 1085);
  assert.equal(extracted.periods[1].direct_costs, 0);
  assert.equal(extracted.periods[2].direct_costs, 2250);
  assert.equal(extracted.periods[0].rate_tier_id, "tier-1");
  assert.equal(extracted.periods[1].start_date, "1-Mar-26");
  assert.equal(extracted.periods[2].start_date, "1-Apr-26");

  // Also ensure relationalJobsService collapses BEFORE Step 1 series reconciliation
  const rjsSrc = fs.readFileSync(path.join(ROOT, "services/relationalJobsService.js"), "utf8");
  const idxCollapse = rjsSrc.indexOf("collapseInboundUnifiedRetainersFromSheetBridge({");
  const idxSeriesStep = rjsSrc.indexOf("// 1. Reconcile Retainer Series");
  assert.ok(idxCollapse > 0 && idxSeriesStep > 0 && idxCollapse < idxSeriesStep, "Unified collapse must run before Step 1 series reconciliation");
});

test("Cat215.3 — invoice & expense automators preserve multi-row unifiedPeriodAnchor retainers and allow intentional zero periods", () => {
  const jobId = "j-unified-1";
  const seriesId = "s-unified-1";
  const nowDate = new Date("2026-12-26T12:00:00Z");

  const startYmVal = 2026 * 12 + 1; // 2026-02
  const periods = [];
  const invoices = [];
  const expenses = [];
  let nextOff = 1;
  for (let i = 0; i < 29; i++) {
    const ymVal = startYmVal + i;
    const yr = Math.floor(ymVal / 12);
    const mo = ymVal % 12;
    const ym = `${yr}-${String(mo + 1).padStart(2, "0")}`;
    const pId = `p-${i}`;
    const isFourExpMonth = i === 0;
    const isZeroDcMonth = i === 1;
    const isOverriddenDcMonth = i === 2;
    const dcTarget = isZeroDcMonth ? 0 : isOverriddenDcMonth ? 1085 : 2250;
    const rowSpan = isFourExpMonth ? 2 : 1;

    periods.push({
      id: pId,
      client_id: "c1",
      client_name: "Incredibble",
      job_id: jobId,
      retainer_series_id: seriesId,
      period_index: i,
      period_ym: ym,
      start_date: `1-${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][mo]}-${String(yr).slice(-2)}`,
      end_date: `28-${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][mo]}-${String(yr).slice(-2)}`,
      revenue: isZeroDcMonth ? 0 : 4170,
      direct_costs: dcTarget,
      rate_tier_id: "tier-1",
      period_status: isZeroDcMonth ? "paused" : "active",
      is_manual_override: isZeroDcMonth || isOverriddenDcMonth,
      billing_group_key: "",
      metadata: { sourceRowOffset: nextOff, unifiedPeriodAnchor: true },
    });

    invoices.push({
      id: `inv-${i}`,
      client_id: "c1",
      client_name: "Incredibble",
      job_id: jobId,
      retainer_period_id: pId,
      row_offset: nextOff,
      slot_index: 0,
      slot_order: nextOff * 3,
      amount: isZeroDcMonth ? 0 : 4170,
      invoice_ref: i === 0 ? "T1" : "",
      send_date: i < 10 ? "5-Jan-27" : `26-${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][mo]}-${String(yr).slice(-2)}`,
      days_to_pay: 30,
      status: i === 0 ? "Paid" : "",
      of_which_recharged: 0,
      custom_formulas: isZeroDcMonth ? { "0": "=AG42" } : {},
      field_formulas: {},
    });

    if (isFourExpMonth) {
      for (let eIdx = 0; eIdx < 4; eIdx++) {
        const ro = nextOff + Math.floor(eIdx / 3);
        const si = eIdx % 3;
        expenses.push({
          id: `exp-0-${eIdx}`,
          client_id: "c1",
          job_id: jobId,
          retainer_period_id: pId,
          row_offset: ro,
          slot_index: si,
          slot_order: ro * 3 + si,
          description: `Real ${eIdx}`,
          amount: eIdx === 3 ? 450 : 600,
          vat_applicable: "Yes",
          received_date: "26-Feb-26",
          days_to_pay: 30,
          status: "Paid",
          external_app_id: `BILL-0-${eIdx}`,
        });
      }
    } else if (dcTarget > 0) {
      expenses.push({
        id: `exp-${i}`,
        client_id: "c1",
        job_id: jobId,
        retainer_period_id: pId,
        row_offset: nextOff,
        slot_index: 0,
        slot_order: nextOff * 3,
        description: "Real DC",
        amount: dcTarget,
        vat_applicable: "Yes",
        received_date: `26-${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][mo]}-${String(yr).slice(-2)}`,
        days_to_pay: 30,
        status: "",
        external_app_id: `BILL-${i}`,
      });
    }

    nextOff += rowSpan;
  }

  const totalChildRows = nextOff - 1;
  assert.equal(totalChildRows, 30);

  const job = {
    id: jobId,
    client_id: "c1",
    client_name: "Incredibble",
    tab_type: "confirmed",
    retainer_series_id: seriesId,
    customer_name: "Yondr | Editorial",
    job_name: "Editorial work",
    job_type: "Retainer",
    uneven_split: "",
    revenue: 4170,
    direct_costs: 2250,
    vat_applicable: "Yes",
    start_date: "1-Feb-26",
    end_date: "31-Dec-2050",
    no_end_date: true,
    sheet_row_num: 40,
    sheet_child_row_count: totalChildRows,
    extra_fields: {},
  };

  let seq = 1;
  const repo = {
    clientId: "c1",
    clientName: "Incredibble",
    confirmedJobs: [job],
    pipelineJobs: [],
    seriesById: new Map([[seriesId, { id: seriesId, series_type: "fixed" }]]),
    outgoingItems: [],
    contractorEntries: [],
    newUuid: () => `u-${seq++}`,
    getJobs: (t) => (t === "Pipeline" ? [] : [job]),
    getInvoicesForJob: (id) => (id === jobId ? invoices : []),
    getExpensesForJob: (id) => (id === jobId ? expenses : []),
    getPeriodsForJob: (id) => (id === jobId ? periods : []),
    getA112Value: () => "",
    computeJobCalcMeta: () => new Map([[jobId, {}]]),
    syncInvoiceRawCells: () => {},
    syncExpenseRawCells: () => {},
    upsertInvoice: (inv) => {
      const idx = invoices.findIndex((x) => x.id === inv.id);
      if (idx >= 0) invoices[idx] = inv;
      else invoices.push(inv);
    },
    removeInvoice: (_jId, id) => {
      const idx = invoices.findIndex((x) => x.id === id);
      if (idx >= 0) invoices.splice(idx, 1);
    },
    upsertExpense: (ex) => {
      const idx = expenses.findIndex((x) => x.id === ex.id);
      if (idx >= 0) expenses[idx] = ex;
      else expenses.push(ex);
    },
    removeExpense: (_jId, id) => {
      const idx = expenses.findIndex((x) => x.id === id);
      if (idx >= 0) expenses.splice(idx, 1);
    },
    upsertPeriod: (p) => {
      const idx = periods.findIndex((x) => x.id === p.id);
      if (idx >= 0) periods[idx] = p;
      else periods.push(p);
    },
    upsertJob: () => {},
    markJobTabDirty: () => {},
  };

  // 1. detectCollapsedRepoInvoiceInputs_ must NOT falsely trip on intentional paused/zero unified period
  const colCheck = detectCollapsedRepoInvoiceInputs_(repo, { checkConfirmed: true, checkPipeline: false });
  assert.equal(colCheck.collapsed, false, colCheck.reason);

  // 2. auditRetainerInvoicesOnRepo_ must keep all 29 periods, 29 invoices, and 30 child rows untouched
  const retRes = auditRetainerInvoicesOnRepo_(repo, { nowDate });
  assert.equal(retRes.count, 0, `Expected 0 retainer mutations, got: ${JSON.stringify(retRes.logs)}`);
  assert.equal(periods.length, 29);
  assert.equal(invoices.length, 29);
  assert.equal(job.sheet_child_row_count, 30);

  // 3. auditAllOutgoingsGapsOnRepo must NOT inject placeholders for paused/£0 or £1,085 overridden periods
  const expCountBefore = expenses.length;
  const gapRes = auditAllOutgoingsGapsOnRepo(repo, { nowDate });
  assert.equal(gapRes.count, 0, `Expected 0 expense gap mutations, got: ${JSON.stringify(gapRes.logs)}`);
  assert.equal(expenses.length, expCountBefore);
});
