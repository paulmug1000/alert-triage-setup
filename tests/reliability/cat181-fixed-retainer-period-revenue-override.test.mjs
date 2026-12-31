import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

await import("./helpers/offline-harness.mjs");

const {
  normalizePeriodRevenueOverridesMap,
  resolveFixedRetainerPeriodRevenueOverride,
  resolveFixedRetainerPeriodTargetRevenue,
  checkFixedRetainerInPlaceRevenueAlignment,
} = await import("../../utils/helpers.js");

const { rebalanceJobInvoicePlaceholders } = await import(
  "../../services/domain/jobItemsDomainService.js"
);

const { computeJobVectors } = await import("../../services/calcEngine/jobVectors.js");

const { synthesizeJobCalcsGrid } = await import(
  "../../services/sheetBridge/sheetBridgeCalcsSynthesizer.js"
);

const { checkRetainerInvoicesFromEntities_ } = await import(
  "../../services/proactiveEntityChecks.js"
);

const { mergePreservedGridExtraFields } = await import(
  "../../services/relationalJobsService.js"
);

const { extractFixedRetainerPeriodsForJob } = await import(
  "../../services/phase8BridgeLayoutService.js"
);

const CLIENT_ID = "6c84e141-f0f0-46fa-8d52-2213a4f6ce3c";
const JOB_ID = "23cb2119-820f-493c-9cc5-11d1b58c75d2";
const SERIES_ID = "780ab033-1d7f-4415-b2a2-0d978c61f1ec";
const P0_ID = "d1110e98-5609-4b21-8fdb-340c92fdcfdd";
const P1_ID = "b46d05fb-da66-4042-9747-38203b71e1b1";

test("Cat181.1: period revenue override helpers enforce prototype safety and ConfCalcs half-away-from-zero alignment", () => {
  const polluted = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"amount":999},"prototype":{"amount":888},"1":{"amount":9500,"ym":"2026-12","rowOffset":2},"0":{"amount":0,"ym":"2026-11","rowOffset":1},"bad":{"amount":-10}}'
  );
  const cleaned = normalizePeriodRevenueOverridesMap(polluted);
  assert.equal(({}).polluted, undefined);
  assert.deepEqual(Object.keys(cleaned).sort(), ["0", "1"]);
  assert.equal(cleaned["0"].amount, 0);
  assert.equal(cleaned["1"].amount, 9500);

  const ovFromMeta = resolveFixedRetainerPeriodRevenueOverride({
    period: { period_index: 1, period_ym: "2026-12", revenue: 9500, metadata: { revenueOverridden: true } },
    jobExtraFields: null,
    periodIndex: 1,
    rowOffset: 2,
    periodYm: "2026-12",
  });
  assert.deepEqual(ovFromMeta, { overridden: true, amount: 9500 });

  const target = resolveFixedRetainerPeriodTargetRevenue({
    baseMonthlyRevenue: 12316.25,
    rowInterval: 1,
    period: { period_index: 1, period_ym: "2026-12", revenue: 9500, metadata: { revenueOverridden: true } },
    periodIndex: 1,
    rowOffset: 2,
    periodYm: "2026-12",
  });
  assert.equal(target.targetRevenue, 9500);
  assert.equal(target.baseTargetRevenue, 12316.25);
  assert.equal(target.isOverridden, true);

  // £9,500 on £12,316.25/mo stays within [0.5x, 1.5x) and cumulative ratio rounds cleanly -> aligned
  assert.equal(
    checkFixedRetainerInPlaceRevenueAlignment({
      baseMonthlyRevenue: 12316.25,
      periodEntries: [
        { netFee: 12316.25, rowInterval: 1 },
        { netFee: 9500, rowInterval: 1 },
      ],
    }).aligned,
    true
  );

  // £0 pause -> NOT aligned (requires single-month carve-out)
  assert.equal(
    checkFixedRetainerInPlaceRevenueAlignment({
      baseMonthlyRevenue: 12316.25,
      periodEntries: [
        { netFee: 12316.25, rowInterval: 1 },
        { netFee: 0, rowInterval: 1 },
      ],
    }).aligned,
    false
  );

  // £4,000 (<50%) as FINAL period stays aligned (es=Math.max(1,0)=1); followed by another period causes cumulative shift
  assert.equal(
    checkFixedRetainerInPlaceRevenueAlignment({
      baseMonthlyRevenue: 12316.25,
      periodEntries: [
        { netFee: 12316.25, rowInterval: 1 },
        { netFee: 4000, rowInterval: 1 },
      ],
    }).aligned,
    true
  );
  assert.equal(
    checkFixedRetainerInPlaceRevenueAlignment({
      baseMonthlyRevenue: 12316.25,
      periodEntries: [
        { netFee: 12316.25, rowInterval: 1 },
        { netFee: 4000, rowInterval: 1 },
        { netFee: 12316.25, rowInterval: 1 },
      ],
    }).aligned,
    false
  );

  // £20,000 (>=150%) -> NOT aligned (esRounds to 2 months)
  assert.equal(
    checkFixedRetainerInPlaceRevenueAlignment({
      baseMonthlyRevenue: 12316.25,
      periodEntries: [
        { netFee: 12316.25, rowInterval: 1 },
        { netFee: 20000, rowInterval: 1 },
      ],
    }).aligned,
    false
  );

  // Cumulative drift: two consecutive 0.7x months (0.7 + 0.7 = 1.4 rounds to 1 instead of 2) -> NOT aligned
  assert.equal(
    checkFixedRetainerInPlaceRevenueAlignment({
      baseMonthlyRevenue: 10000,
      periodEntries: [
        { netFee: 7000, rowInterval: 1 },
        { netFee: 7000, rowInterval: 1 },
        { netFee: 10000, rowInterval: 1 },
      ],
    }).aligned,
    false
  );
});

test("Cat181.2: rebalanceJobInvoicePlaceholders preserves overridden unbilled period fee when base revenue changes", () => {
  const job = {
    id: JOB_ID,
    client_id: CLIENT_ID,
    job_type: "Retainer",
    revenue: 12316.25,
    extra_fields: {
      _periodRevenueOverrides: {
        "1": { amount: 9500, ym: "2026-12", rowOffset: 2 },
      },
    },
  };
  const series = { id: SERIES_ID, series_type: "fixed" };
  const periods = [
    { id: P0_ID, period_index: 0, period_ym: "2026-11", revenue: 0, metadata: { sourceRowOffset: 1 } },
    { id: P1_ID, period_index: 1, period_ym: "2026-12", revenue: 9500, metadata: { sourceRowOffset: 2, revenueOverridden: true } },
  ];
  const invoices = [
    { id: "inv-0", job_id: JOB_ID, retainer_period_id: P0_ID, row_offset: 1, slot_index: 0, amount: 12316.25, invoice_ref: "PLACE-INV-Nov-26-1001", send_date: "2026-11-28", status: "", of_which_recharged: 0 },
    { id: "inv-1", job_id: JOB_ID, retainer_period_id: P1_ID, row_offset: 2, slot_index: 0, amount: 9500, invoice_ref: "PLACE-INV-Dec-26-1002", send_date: "2026-12-28", status: "", of_which_recharged: 0 },
  ];

  const reb = rebalanceJobInvoicePlaceholders({
    clientId: CLIENT_ID,
    clientName: "Incredibble",
    tabName: "Confirmed",
    job,
    retainerPeriods: periods,
    seriesRecord: series,
    invoices,
    explicitJobRevenue: 13000,
  });
  assert.equal(reb.changed, true);
  assert.equal(reb.invoices.find((i) => i.id === "inv-0").amount, 13000);
  assert.equal(reb.invoices.find((i) => i.id === "inv-1").amount, 9500, "Overridden period must keep £9,500");
});

test("Cat181.3: relational jobVectors and ConfCalcs synthesizer match £9,500 override and carved-out segments with zero drift", () => {
  const job = {
    id: JOB_ID,
    client_id: CLIENT_ID,
    tab_type: "confirmed",
    retainer_series_id: SERIES_ID,
    sheet_row_num: 2,
    sheet_child_row_count: 2,
    customer_name: "Judilica UK LTD",
    job_name: "Megan McDonough",
    job_type: "Retainer",
    start_date: "2026-11-01",
    end_date: "2026-12-31",
    revenue: 12316.25,
    direct_costs: 7375,
    vat_applicable: "Yes",
    likelihood_pct: 100,
  };
  const series = { id: SERIES_ID, series_type: "fixed" };
  const periods = [
    { id: P0_ID, job_id: JOB_ID, period_index: 0, period_ym: "2026-11", revenue: 0, vat_applicable: "Yes", metadata: { sourceRowOffset: 1 } },
    { id: P1_ID, job_id: JOB_ID, period_index: 1, period_ym: "2026-12", revenue: 9500, vat_applicable: "Yes", metadata: { sourceRowOffset: 2, revenueOverridden: true } },
  ];
  const invoices = [
    { id: "i0", job_id: JOB_ID, retainer_period_id: P0_ID, row_offset: 1, slot_index: 0, amount: 12316.25, invoice_ref: "9584", send_date: "2026-11-10", days_to_pay: 30, status: "Paid", of_which_recharged: 0 },
    { id: "i1", job_id: JOB_ID, retainer_period_id: P1_ID, row_offset: 2, slot_index: 0, amount: 9500, invoice_ref: "", send_date: "2026-12-16", days_to_pay: 30, status: "", of_which_recharged: 0 },
  ];

  const vecs = computeJobVectors({
    jobs: [job],
    invoices,
    expenses: [],
    retainerPeriods: periods,
    retainerSeries: [series],
    tenantKeyInfo: { vat_rate: 0.2 },
    tabType: "confirmed",
    asOfDate: "2026-12-21",
  });
  const decVec = vecs.find((v) => v.isChildRow && v.rowOffset === 2);
  assert.equal(decVec.etRevPm, 9500);
  assert.equal(decVec.esMonths, 1);

  const srcGrid = [
    Array(108).fill(""),
    (() => {
      const r = Array(108).fill("");
      r[0] = "Judilica UK LTD"; r[1] = "Megan McDonough"; r[32] = 12316.25; r[33] = 7375; r[34] = "Yes"; r[35] = "Retainer"; r[37] = "2026-11-01"; r[38] = "2026-12-31";
      return r;
    })(),
    (() => {
      const r = Array(108).fill("");
      r[0] = "Judilica UK LTD"; r[1] = "Megan McDonough"; r[34] = "Yes"; r[41] = 12316.25; r[42] = "9584"; r[43] = "2026-11-10";
      return r;
    })(),
    (() => {
      const r = Array(108).fill("");
      r[0] = "Judilica UK LTD"; r[1] = "Megan McDonough"; r[34] = "Yes"; r[41] = 9500; r[43] = "2026-12-16";
      return r;
    })(),
  ];
  const calcsGrid = synthesizeJobCalcsGrid({
    tabName: "ConfCalcs",
    sourceValuesGrid: srcGrid,
    tenantKeyInfo: { vat_rate: 0.2 },
    asOfDate: "2026-12-21",
  });
  // Row 3 (Dec 2026 child row) col ET (149) must equal 9500, ES (148) must equal 1
  assert.equal(calcsGrid[3][148], 1);
  assert.equal(calcsGrid[3][149], 9500);

  // Carved-out 3-segment single-month override (Nov £10,000, Dec £4,000, Jan £10,000) -> exact 0-drift accrual
  const segJobs = [
    { id: "j-nov", client_id: CLIENT_ID, tab_type: "confirmed", sheet_row_num: 2, customer_name: "Acme", job_name: "Ret", job_type: "Retainer", start_date: "2026-11-01", end_date: "2026-11-30", revenue: 10000, direct_costs: 0, vat_applicable: "Yes", likelihood_pct: 100 },
    { id: "j-dec", client_id: CLIENT_ID, tab_type: "confirmed", sheet_row_num: 4, customer_name: "Acme", job_name: "Ret (Dec 2026)", job_type: "Retainer", start_date: "2026-12-01", end_date: "2026-12-31", revenue: 4000, direct_costs: 0, vat_applicable: "Yes", likelihood_pct: 100 },
    { id: "j-jan", client_id: CLIENT_ID, tab_type: "confirmed", sheet_row_num: 6, customer_name: "Acme", job_name: "Ret (Jan 2027-)", job_type: "Retainer", start_date: "2027-01-01", end_date: "2027-01-31", revenue: 10000, direct_costs: 0, vat_applicable: "Yes", likelihood_pct: 100 },
  ];
  const segInvs = [
    { id: "si-1", job_id: "j-nov", row_offset: 1, slot_index: 0, amount: 10000, invoice_ref: "1", send_date: "2026-11-10", status: "Paid", of_which_recharged: 0 },
    { id: "si-2", job_id: "j-dec", row_offset: 1, slot_index: 0, amount: 4000, invoice_ref: "", send_date: "2026-12-10", status: "", of_which_recharged: 0 },
    { id: "si-3", job_id: "j-jan", row_offset: 1, slot_index: 0, amount: 10000, invoice_ref: "", send_date: "2027-01-10", status: "", of_which_recharged: 0 },
  ];
  const segVecs = computeJobVectors({
    jobs: segJobs,
    invoices: segInvs,
    expenses: [],
    retainerPeriods: [],
    retainerSeries: [],
    tenantKeyInfo: { vat_rate: 0.2 },
    tabType: "confirmed",
    asOfDate: "2026-12-21",
  });
  const childRevs = segVecs.filter((v) => v.isChildRow).map((v) => v.etRevPm);
  assert.deepEqual(childRevs, [10000, 4000, 10000]);
});

test("Cat181.4: checkRetainerInvoicesFromEntities_ respects overridden fee and skips paused £0 period; Sheet Bridge preserves revenue overrides", async () => {
  const job = {
    id: JOB_ID,
    client_id: CLIENT_ID,
    tab_name: "Confirmed",
    retainer_series_id: SERIES_ID,
    sheet_row_num: 94,
    sheet_child_row_count: 2,
    sort_order: 94,
    customer_name: "Judilica UK LTD",
    job_name: "Megan McDonough (Nov-Dec 26)",
    job_type: "Retainer",
    start_date: "2026-11-01",
    end_date: "2026-12-31",
    revenue: 12316.25,
    direct_costs: 7375,
    vat_applicable: "Yes",
    likelihood_pct: 100,
    raw_scalars: { 1: "Judilica UK LTD", 2: "Megan McDonough (Nov-Dec 26)", 18: "Retainer", 28: "01-Nov-26", 29: "31-Dec-26", 32: 12316.25, 33: 7375, 34: "Yes" },
    extra_fields: {
      _periodRevenueOverrides: {
        "1": { amount: 9500, ym: "2026-12", rowOffset: 2 },
      },
    },
  };
  const series = { id: SERIES_ID, client_id: CLIENT_ID, series_type: "fixed" };
  const periods = [
    { id: P0_ID, client_id: CLIENT_ID, job_id: JOB_ID, period_index: 0, period_ym: "2026-11", revenue: 0, metadata: { sourceRowOffset: 1 } },
    { id: P1_ID, client_id: CLIENT_ID, job_id: JOB_ID, period_index: 1, period_ym: "2026-12", revenue: 9500, metadata: { sourceRowOffset: 2, revenueOverridden: true } },
  ];
  const invoices = [
    { id: "i0", job_id: JOB_ID, retainer_period_id: P0_ID, row_offset: 1, slot_index: 0, amount: 12316.25, invoice_ref: "9584", send_date: "2026-11-10", days_to_pay: 30, status: "Paid", is_placeholder: false },
    { id: "i1", job_id: JOB_ID, retainer_period_id: P1_ID, row_offset: 2, slot_index: 0, amount: 9500, invoice_ref: "", send_date: "2026-12-10", days_to_pay: 30, status: "", is_placeholder: true },
  ];
  const bundle = {
    confirmedJobs: [job],
    pipelineJobs: [],
    outgoingItems: [],
    invoicesByJobId: new Map([[JOB_ID, invoices]]),
    expensesByJobId: new Map([[JOB_ID, []]]),
    retainerPeriodsByJobId: new Map([[JOB_ID, periods]]),
    seriesById: new Map([[SERIES_ID, series]]),
    invCompCandidateRows: [
      ["Judilica UK LTD", "", 11400, 9500, 1900, "9901", "2026-12-10", "", "", "Sent"],
    ],
    bridgeByTab: { Confirmed: new Map([[JOB_ID, 94]]), Pipeline: new Map() },
  };

  const alerts = await checkRetainerInvoicesFromEntities_("Incredibble", {
    relationalBundle: bundle,
    now: new Date("2026-12-21T12:00:00Z"),
  });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].possibleMatchCase, "matches", "Candidate £9,500 invoice should match the overridden £9,500 period fee");

  // Paused £0 period skips unsent alert
  const pausedBundle = {
    ...bundle,
    confirmedJobs: [{ ...job, extra_fields: { _periodRevenueOverrides: { "1": { amount: 0, ym: "2026-12", rowOffset: 2 } } } }],
    retainerPeriodsByJobId: new Map([[JOB_ID, [periods[0], { ...periods[1], revenue: 0 }]]]),
    invoicesByJobId: new Map([[JOB_ID, [invoices[0], { ...invoices[1], amount: 0 }]]]),
  };
  const pausedAlerts = await checkRetainerInvoicesFromEntities_("Incredibble", {
    relationalBundle: pausedBundle,
    now: new Date("2026-12-21T12:00:00Z"),
  });
  assert.equal(pausedAlerts.length, 0, "Paused £0 period must not raise unsent retainer invoice alert");

  // Sheet Bridge preservation
  const merged = mergePreservedGridExtraFields(
    { _periodRevenueOverrides: job.extra_fields._periodRevenueOverrides },
    { other: 1 }
  );
  assert.deepEqual(merged._periodRevenueOverrides, job.extra_fields._periodRevenueOverrides);

  const extracted = extractFixedRetainerPeriodsForJob({
    job: { ...job, extra_fields: { ...job.extra_fields, "1:32": "", "2:32": "" } },
    seriesById: new Map([[SERIES_ID, series]]),
    invoicesForJob: invoices,
    expensesForJob: [],
    existingPeriods: periods,
  });
  const extP1 = extracted.periods.find((p) => Number(p.period_index) === 1);
  assert.equal(Number(extP1.revenue), 9500);
  assert.equal(extP1.metadata?.revenueOverridden, true);
});
