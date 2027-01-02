/**
 * ============================================================================
 * CAT280: RETAINER PERIOD OVERRIDE FORMULA CLEARING & BRIDGE OFFSET (`v3.274`)
 * ============================================================================
 * Regression coverage for:
 *   1. `computeRetainerPeriodBridgeRowOffset`:
 *      - `[UnifiedRetainer]` expanded retainer with multi-chunk earlier months
 *        (reproducing Incredibble's layout: `baseRow=40`, Mar/Apr/Aug 2-chunk
 *        periods, Oct-26 `sourceRowOffset=12`) returns `bridgeRowOffset = 11`
 *        (Sheet row 51, `r0 = 50`).
 *      - Standard non-expanded fixed retainer returns `fallbackRowOffset`.
 *   2. `hasClearableRetainerPeriodFormula` &
 *      `stripRetainerPeriodFieldFormulasAndBuildOverrides`:
 *      - Clears `sheetCellFormulas["10"]` and `job.custom_formulas["12:10"]`,
 *        preserves column `"13"`, writes `_formulaOverrides["11:10"]`.
 *      - Preserves JobCosting `AH = K + Q` summary formula in `"33"` while
 *        clearing custom/non-summary formulas on `"33"`.
 *   3. End-to-end `updateFixedRetainerPeriodDirectCostDirect` +
 *      `loadFormulaOverridesByTab_` + `computeThreeWayTabMerge`:
 *      - Overrides `=Yondr!I202` on `Confirmed!K51` (`1085` -> `935`),
 *        clears Supabase formula stores + layout map, deletes £150 placeholder,
 *        authorizes outbound static write on `K51`, prevents inbound pull-back,
 *        and consumes `_formulaOverrides["11:10"]`.
 *   4. End-to-end `updateFixedRetainerPeriodRevenueDirect` (clears `"32"`) and
 *      `setRetainerPeriodOverride` (clears `"10"` and preserves `_formulaOverrides`
 *      after legacy override cleanup).
 * ============================================================================
 */

import test from "node:test";
import assert from "node:assert/strict";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";

const makeSyntheticUuid = (n) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const { computeRetainerPeriodBridgeRowOffset } = await import(
  "../../services/sheetBridge/unifiedRetainerBridgeCodec.js"
);
const {
  hasClearableRetainerPeriodFormula,
  stripRetainerPeriodFieldFormulasAndBuildOverrides,
} = await import("../../services/formulaOverrideHelper.js");
const {
  computeThreeWayTabMerge,
  loadFormulaOverridesByTab_,
} = await import("../../services/clientSheetBridgeService.js");
const {
  updateFixedRetainerPeriodDirectCostDirect,
  updateFixedRetainerPeriodRevenueDirect,
} = await import("../../services/relationalRetainersService.js");
const { setRetainerPeriodOverride } = await import(
  "../../services/unifiedRetainerService.js"
);

const CLIENT_ID = makeSyntheticUuid(28000);
const CLIENT_NAME = "FormulaOverrideCo";
const SHEET_ID = "sb-client-280";
const MASTER_ID = "sb-master-280";

function makeBaseSeed(extraTables = {}) {
  return {
    clients: [
      {
        id: CLIENT_ID,
        client_name: CLIENT_NAME,
        client_sheet_id: SHEET_ID,
        master_sheet_id: MASTER_ID,
        status: "live",
        client_mode: "supabase",
        master_mode: "supabase",
        jobs_mode: "relational",
        phase8_mode: "pure_relational",
        phase9_calc_mode: "pure_relational",
        comparison_exec_mode: "relational",
        proactive_exec_mode: "relational",
        sheet_bridge_mode: "off",
      },
    ],
    tenant_key_info: [
      {
        client_id: CLIENT_ID,
        client_name: CLIENT_NAME,
        normalized_key: CLIENT_NAME.toLowerCase(),
        fy_start_date: "2025-07-01",
        primary_currency: "GBP",
        automation_config: {
          invoices: { defaultDaysToPay: "30", defaultRetainerInvoiceDate: "26" },
          expenses: { defaultRetainerExpenseDate: "28" },
        },
        portal_feature_flags: {},
      },
    ],
    pulse_jobs: [],
    pulse_job_invoices: [],
    pulse_job_expenses: [],
    pulse_retainer_series: [],
    pulse_retainer_rate_tiers: [],
    pulse_retainer_periods: [],
    pulse_sheet_bridge_layout_map: [],
    ...extraTables,
  };
}

function buildIncredibbleLikeRetainerFixture() {
  const jobId = makeSyntheticUuid(28001);
  const seriesId = makeSyntheticUuid(28002);
  const monthSpecs = [
    { idx: 0, ym: "2026-02", off: 1, expCnt: 1 },
    { idx: 1, ym: "2026-03", off: 2, expCnt: 5 },
    { idx: 2, ym: "2026-04", off: 4, expCnt: 6 },
    { idx: 3, ym: "2026-05", off: 6, expCnt: 3 },
    { idx: 4, ym: "2026-06", off: 7, expCnt: 3 },
    { idx: 5, ym: "2026-07", off: 8, expCnt: 3 },
    { idx: 6, ym: "2026-08", off: 9, expCnt: 5 },
    { idx: 7, ym: "2026-09", off: 11, expCnt: 1 },
    { idx: 8, ym: "2026-10", off: 12, expCnt: 2 },
    { idx: 9, ym: "2026-11", off: 13, expCnt: 2 },
  ];

  const periods = monthSpecs.map((m) => ({
    id: makeSyntheticUuid(28100 + m.idx),
    client_id: CLIENT_ID,
    client_name: CLIENT_NAME,
    tab_type: "confirmed",
    retainer_series_id: seriesId,
    job_id: jobId,
    period_index: m.idx,
    period_ym: m.ym,
    customer_name: "Yondr | Editorial",
    job_name: "Editorial work",
    start_date: `1-${m.ym.slice(5)}-${m.ym.slice(2, 4)}`,
    end_date: `28-${m.ym.slice(5)}-${m.ym.slice(2, 4)}`,
    revenue: m.ym === "2026-10" ? 2539 : 4170,
    direct_costs: m.ym === "2026-10" ? 1085 : 2250,
    vat_applicable: "Yes",
    job_type: "Retainer",
    period_status: "active",
    is_manual_override: m.ym === "2026-10",
    metadata: {
      sourceRowOffset: m.off,
      unifiedPeriodAnchor: true,
      ...(m.ym === "2026-10"
        ? {
            directCostOverridden: true,
            sheetCellFormulas: {
              "10": "=Yondr!I202",
              "13": '=IF(OR(AG51="",KeyInfo!$D$12=0),"",MAX(0,AG51-MAX(0,N(Q51)))*KeyInfo!$D$12)',
            },
          }
        : {}),
    },
  }));

  const invoices = [];
  const expenses = [];
  let invSeq = 1;
  let expSeq = 1;
  for (const m of monthSpecs) {
    const pId = makeSyntheticUuid(28100 + m.idx);
    invoices.push({
      id: makeSyntheticUuid(28200 + invSeq++),
      client_id: CLIENT_ID,
      client_name: CLIENT_NAME,
      job_id: jobId,
      retainer_period_id: pId,
      row_offset: m.off,
      slot_index: 0,
      slot_order: m.idx,
      invoice_ref: `INV-${m.ym}`,
      amount: m.ym === "2026-10" ? 2539 : 4170,
      of_which_recharged: 0,
      send_date: "26-Oct-26",
      days_to_pay: 30,
      status: "Sent",
      is_placeholder: false,
    });
    if (m.ym === "2026-10") {
      expenses.push({
        id: makeSyntheticUuid(28300 + expSeq++),
        client_id: CLIENT_ID,
        client_name: CLIENT_NAME,
        job_id: jobId,
        retainer_period_id: pId,
        row_offset: m.off,
        slot_index: 0,
        slot_order: expSeq,
        description: "Time For Copywriters (Bill)",
        amount: 935,
        vat_applicable: "No",
        received_date: "28-Oct-26",
        days_to_pay: 33,
        status: "Paid",
        external_app_id: "7455",
        original_received_date: "",
        raw_cells: ["Time For Copywriters (Bill)", 935, "No", "28-Oct-26", 33, "Paid", "7455"],
        is_placeholder: false,
      });
      expenses.push({
        id: makeSyntheticUuid(28300 + expSeq++),
        client_id: CLIENT_ID,
        client_name: CLIENT_NAME,
        job_id: jobId,
        retainer_period_id: pId,
        row_offset: m.off,
        slot_index: 1,
        slot_order: expSeq,
        description: "Placeholder - Retainer Direct Cost",
        amount: 150,
        vat_applicable: "No",
        received_date: "12-Jan-27",
        days_to_pay: 30,
        status: "",
        external_app_id: "PLACE-EXP-Jan-27-6466",
        original_received_date: "",
        raw_cells: ["Placeholder - Retainer Direct Cost", 150, "No", "12-Jan-27", 30, "", "PLACE-EXP-Jan-27-6466"],
        is_placeholder: true,
      });
    } else {
      for (let e = 0; e < m.expCnt; e++) {
        expenses.push({
          id: makeSyntheticUuid(28300 + expSeq++),
          client_id: CLIENT_ID,
          client_name: CLIENT_NAME,
          job_id: jobId,
          retainer_period_id: pId,
          row_offset: m.off + Math.floor(e / 3),
          slot_index: e % 3,
          slot_order: expSeq,
          description: `Real Bill ${m.ym} #${e + 1}`,
          amount: 100,
          vat_applicable: "No",
          received_date: "28-Oct-26",
          days_to_pay: 30,
          status: "Paid",
          external_app_id: `BILL-${expSeq}`,
          original_received_date: "",
          raw_cells: [`Real Bill ${m.ym} #${e + 1}`, 100, "No", "28-Oct-26", 30, "Paid", `BILL-${expSeq}`],
          is_placeholder: false,
        });
      }
    }
  }

  const job = {
    id: jobId,
    client_id: CLIENT_ID,
    client_name: CLIENT_NAME,
    tab_type: "confirmed",
    sheet_row_num: 40,
    sheet_child_row_count: 14,
    customer_name: "Yondr | Editorial",
    job_name: "Editorial work",
    revenue: 4170,
    direct_costs: 2250,
    recharged_expenses: 0,
    job_type: "Retainer",
    vat_applicable: "Yes",
    start_date: "1-Feb-26",
    end_date: "31-Dec-2050",
    no_end_date: true,
    retainer_series_id: seriesId,
    uneven_split: "",
    custom_formulas: {
      "12:10": "=Yondr!I202",
      "12:13": '=IF(OR(AG51="",KeyInfo!$D$12=0),"",MAX(0,AG51-MAX(0,N(Q51)))*KeyInfo!$D$12)',
    },
    extra_fields: {},
  };

  const series = {
    id: seriesId,
    client_id: CLIENT_ID,
    client_name: CLIENT_NAME,
    tab_type: "confirmed",
    series_type: "fixed",
    series_name: "Editorial work",
    customer_name: "Yondr | Editorial",
    base_revenue: 4170,
    base_direct_costs: 2250,
    billing_interval_months: 1,
    invoice_send_day: 26,
    start_date: "1-Feb-26",
    end_date: "31-Dec-2050",
    no_end_date: true,
  };

  return { jobId, seriesId, octPeriodId: makeSyntheticUuid(28108), job, series, periods, invoices, expenses };
}

test("Cat280.1 — computeRetainerPeriodBridgeRowOffset handles [UnifiedRetainer] multi-chunk expansion and standard retainers", () => {
  const fx = buildIncredibbleLikeRetainerFixture();
  const unifiedOff = computeRetainerPeriodBridgeRowOffset({
    job: fx.job,
    periods: fx.periods,
    invoices: fx.invoices,
    expenses: fx.expenses,
    seriesRecord: fx.series,
    targetPeriodId: fx.octPeriodId,
    targetPeriodYm: "2026-10",
    fallbackRowOffset: 12,
  });
  assert.equal(unifiedOff, 11, "Oct-26 sits at rowCursor=11 (Sheet row 51, r0=50) after 2-chunk Mar/Apr/Aug");

  const stdJob = { ...fx.job, id: makeSyntheticUuid(28050) };
  const stdPeriods = [
    { id: makeSyntheticUuid(28051), job_id: stdJob.id, period_index: 0, period_ym: "2026-09", revenue: 4170, direct_costs: 2250, metadata: { sourceRowOffset: 1 } },
    { id: makeSyntheticUuid(28052), job_id: stdJob.id, period_index: 1, period_ym: "2026-10", revenue: 4170, direct_costs: 2250, metadata: { sourceRowOffset: 2 } },
  ];
  const stdOff = computeRetainerPeriodBridgeRowOffset({
    job: stdJob,
    periods: stdPeriods,
    invoices: [],
    expenses: [],
    seriesRecord: fx.series,
    targetPeriodId: stdPeriods[1].id,
    targetPeriodYm: "2026-10",
    fallbackRowOffset: 2,
  });
  assert.equal(stdOff, 2, "Non-expanded standard fixed retainer keeps child rowOffset directly");
});

test("Cat280.2 — stripRetainerPeriodFieldFormulasAndBuildOverrides clears custom formulas and protects JobCosting AH summary", () => {
  const periodMeta = {
    sourceRowOffset: 12,
    sheetCellFormulas: {
      "10": "=Yondr!I202",
      "13": '=IF(OR(AG51="",KeyInfo!$D$12=0),"",MAX(0,AG51-MAX(0,N(Q51)))*KeyInfo!$D$12)',
      "33": '=IF(N(K51)+N(Q51)=0,"",N(K51)+N(Q51))',
    },
  };
  const jobCustom = {
    "12:10": "=Yondr!I202",
    "12:13": '=IF(OR(AG51="",KeyInfo!$D$12=0),"",MAX(0,AG51-MAX(0,N(Q51)))*KeyInfo!$D$12)',
    "12:33": '=IF(N(K51)+N(Q51)=0,"",N(K51)+N(Q51))',
  };
  assert.equal(
    hasClearableRetainerPeriodFormula({
      periodMetadata: { sheetCellFormulas: { "33": '=IF(N(K46)+N(Q46)=0,"",N(K46)+N(Q46))' } },
      jobCustomFormulas: {},
      rowOffset: 12,
      cols: ["10", "16", "33"],
    }),
    false,
    "Pure JobCosting AH summary formula must not be flagged as clearable"
  );
  assert.equal(
    hasClearableRetainerPeriodFormula({
      periodMetadata: periodMeta,
      jobCustomFormulas: jobCustom,
      rowOffset: 12,
      cols: ["10", "16", "33"],
    }),
    true
  );

  const res = stripRetainerPeriodFieldFormulasAndBuildOverrides({
    periodMetadata: periodMeta,
    jobCustomFormulas: jobCustom,
    jobExtraFields: { existing: 1 },
    rowOffset: 12,
    bridgeRowOffset: 11,
    cols: ["10", "16", "33"],
    nowIso: "2027-01-02T09:00:00.000Z",
  });
  assert.equal(res.changed, true);
  assert.equal(res.nextPeriodMeta.sheetCellFormulas["10"], undefined);
  assert.equal(res.nextPeriodMeta.sheetCellFormulas["13"], periodMeta.sheetCellFormulas["13"]);
  assert.equal(res.nextPeriodMeta.sheetCellFormulas["33"], periodMeta.sheetCellFormulas["33"]);
  assert.equal(res.nextJobCustomFormulas["12:10"], undefined);
  assert.equal(res.nextJobCustomFormulas["12:13"], jobCustom["12:13"]);
  assert.equal(res.nextJobCustomFormulas["12:33"], jobCustom["12:33"]);
  assert.deepEqual(res.nextJobExtra._formulaOverrides["11:10"], {
    formula: "=Yondr!I202",
    overriddenAt: "2027-01-02T09:00:00.000Z",
  });
  assert.equal(res.nextJobExtra._formulaOverrides["11:33"], undefined);

  const customAhRes = stripRetainerPeriodFieldFormulasAndBuildOverrides({
    periodMetadata: { sheetCellFormulas: { "33": "=Yondr!I202" } },
    jobCustomFormulas: { "12:33": "=500+435" },
    jobExtraFields: {},
    rowOffset: 12,
    bridgeRowOffset: 11,
    cols: ["33"],
  });
  assert.equal(customAhRes.changed, true);
  assert.equal(customAhRes.nextPeriodMeta.sheetCellFormulas, undefined);
  assert.equal(customAhRes.nextJobCustomFormulas["12:33"], undefined);
  assert.equal(customAhRes.nextJobExtra._formulaOverrides["11:33"].formula, "=Yondr!I202");
});

test("Cat280.3 — updateFixedRetainerPeriodDirectCostDirect clears formula stores and authorizes Sheet Bridge overwrite on K51", async () => {
  const fx = buildIncredibbleLikeRetainerFixture();
  const seed = makeBaseSeed({
    pulse_retainer_series: [fx.series],
    pulse_jobs: [fx.job],
    pulse_retainer_periods: fx.periods,
    pulse_job_invoices: fx.invoices,
    pulse_job_expenses: fx.expenses,
    pulse_sheet_bridge_layout_map: [
      {
        id: makeSyntheticUuid(28401),
        client_id: CLIENT_ID,
        client_name: CLIENT_NAME,
        tab_name: "Confirmed",
        entity_type: "job",
        entity_id: fx.jobId,
        sheet_row_num: 40,
        child_row_count: 14,
        row_offset: 0,
        sheet_cell_formulas: { ...fx.job.custom_formulas },
        sheet_cell_notes: {},
      },
      {
        id: makeSyntheticUuid(28402),
        client_id: CLIENT_ID,
        client_name: CLIENT_NAME,
        tab_name: "Confirmed",
        entity_type: "retainer_period",
        entity_id: fx.octPeriodId,
        parent_entity_id: fx.jobId,
        sheet_row_num: 52,
        child_row_count: 0,
        row_offset: 12,
        sheet_cell_formulas: { ...fx.periods[8].metadata.sheetCellFormulas },
        sheet_cell_notes: {},
      },
    ],
  });
  seed.clients[0].metadata = { sheet_bridge_mode: "live" };
  const harness = resetOfflineHarness({
    supabaseSeed: seed,
    strictSchema: true,
  });

  const res = await updateFixedRetainerPeriodDirectCostDirect({
    clientId: CLIENT_ID,
    clientSheetId: SHEET_ID,
    masterSheetId: MASTER_ID,
    clientName: CLIENT_NAME,
    tabName: "Confirmed",
    jobUuid: fx.jobId,
    retainerSeriesId: fx.seriesId,
    retainerPeriodId: fx.octPeriodId,
    periodIndex: 8,
    rowOffset: 12,
    periodYm: "2026-10",
    newPeriodDirectCosts: 935,
    isSysAdmin: true,
    userEmail: "paul@gothrive.uk",
  });
  assert.equal(res.success, true);

  const octPeriod = harness.supabase.__getRows("pulse_retainer_periods").find((p) => p.id === fx.octPeriodId);
  assert.equal(Number(octPeriod.direct_costs), 935);
  assert.equal(octPeriod.metadata.sheetCellFormulas?.["10"], undefined);
  assert.ok(octPeriod.metadata.sheetCellFormulas?.["13"], "Col 13 formula must be preserved");

  const updatedJob = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === fx.jobId);
  assert.equal(updatedJob.custom_formulas?.["12:10"], undefined);
  assert.ok(updatedJob.custom_formulas?.["12:13"], "Job col 13 formula must be preserved");
  assert.equal(updatedJob.extra_fields?._formulaOverrides?.["11:10"]?.formula, "=Yondr!I202");

  const octExps = harness.supabase.__getRows("pulse_job_expenses").filter((e) => e.retainer_period_id === fx.octPeriodId);
  assert.equal(octExps.length, 1, "£150 placeholder must be deleted");
  assert.equal(Number(octExps[0].amount), 935);

  const layoutRows = harness.supabase.__getRows("pulse_sheet_bridge_layout_map");
  const periodLayout = layoutRows.find((r) => r.entity_type === "retainer_period" && r.entity_id === fx.octPeriodId);
  const jobLayout = layoutRows.find((r) => r.entity_type === "job" && r.entity_id === fx.jobId);
  assert.equal(periodLayout?.sheet_cell_formulas?.["10"], undefined);
  assert.equal(jobLayout?.sheet_cell_formulas?.["12:10"], undefined);

  // Feed resulting _formulaOverrides through loadFormulaOverridesByTab_ -> computeThreeWayTabMerge
  const ovByTab = await loadFormulaOverridesByTab_(harness.supabase, CLIENT_ID);
  assert.equal(ovByTab.Confirmed.get("50:10")?.formula, "=Yondr!I202");
  assert.equal(ovByTab.Confirmed.get("50:10")?.key, "11:10");

  const makeGrid = () => Array.from({ length: 55 }, () => Array(40).fill(""));
  const headerRow = Array(40).fill("");
  headerRow[10] = "Direct contractor costs";
  headerRow[16] = "Direct pass-through costs";
  headerRow[33] = "Total direct costs";
  const sheetValues = makeGrid();
  const sheetFormulas = makeGrid();
  const supaValues = makeGrid();
  const supaFormulas = makeGrid();
  sheetValues[0] = [...headerRow];
  supaValues[0] = [...headerRow];
  sheetValues[50][0] = "Yondr | Editorial";
  sheetValues[50][1] = "Editorial work - Oct 26";
  sheetValues[50][10] = 1085;
  sheetFormulas[50][10] = "=Yondr!I202";
  supaValues[50][0] = "Yondr | Editorial";
  supaValues[50][1] = "Editorial work - Oct 26";
  supaValues[50][10] = 935;
  supaFormulas[50][10] = 935;

  const merge = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: sheetValues,
    sheetValues,
    sheetFormulas,
    supaValues,
    supaFormulas,
    formulaOverrideCells: ovByTab.Confirmed,
    directRelationalProjection: true,
    applyOutboundToBaseline: true,
  });

  assert.equal(merge.formulaCellsProtectedCount, 0);
  assert.equal(merge.inboundCellChanges.some((c) => c.cellA1 === "K51"), false);
  const k51Out = merge.outboundCellChanges.find((c) => c.cellA1 === "K51");
  assert.ok(k51Out, "Expected outbound write on Confirmed!K51");
  assert.equal(k51Out.to, 935);
  assert.ok(
    merge.consumedFormulaOverrides.some((o) => o.jobId === fx.jobId && o.key === "11:10" && o.reason === "pushed")
  );
});

test("Cat280.4 — updateFixedRetainerPeriodRevenueDirect and setRetainerPeriodOverride clear formulas and preserve _formulaOverrides", async () => {
  // 4a. updateFixedRetainerPeriodRevenueDirect clears col 32 formula
  const fxRev = buildIncredibbleLikeRetainerFixture();
  fxRev.periods[9].metadata = { sourceRowOffset: 13, unifiedPeriodAnchor: true, sheetCellFormulas: { "32": "=Yondr!H203" } };
  fxRev.job.custom_formulas = { ...fxRev.job.custom_formulas, "13:32": "=Yondr!H203" };
  const novInv = fxRev.invoices.find((i) => i.retainer_period_id === fxRev.periods[9].id);
  novInv.invoice_ref = "PLACE-INV-Nov-26-0001";
  novInv.status = "";
  novInv.is_placeholder = true;
  const harnessRev = resetOfflineHarness({
    supabaseSeed: makeBaseSeed({
      pulse_retainer_series: [fxRev.series],
      pulse_jobs: [fxRev.job],
      pulse_retainer_periods: fxRev.periods,
      pulse_job_invoices: fxRev.invoices,
      pulse_job_expenses: fxRev.expenses,
    }),
    strictSchema: true,
  });
  const revRes = await updateFixedRetainerPeriodRevenueDirect({
    clientId: CLIENT_ID,
    clientSheetId: SHEET_ID,
    masterSheetId: MASTER_ID,
    clientName: CLIENT_NAME,
    tabName: "Confirmed",
    jobUuid: fxRev.jobId,
    retainerSeriesId: fxRev.seriesId,
    retainerPeriodId: fxRev.periods[9].id,
    periodIndex: 9,
    rowOffset: 13,
    periodYm: "2026-11",
    newPeriodRevenue: 3900,
    isSysAdmin: true,
    userEmail: "paul@gothrive.uk",
  });
  assert.equal(revRes.success, true);
  const novPeriod = harnessRev.supabase.__getRows("pulse_retainer_periods").find((p) => p.id === fxRev.periods[9].id);
  assert.equal(novPeriod.metadata?.sheetCellFormulas?.["32"], undefined);
  const revJob = harnessRev.supabase.__getRows("pulse_jobs").find((j) => j.id === fxRev.jobId);
  assert.equal(revJob.custom_formulas?.["13:32"], undefined);
  assert.equal(revJob.extra_fields?._formulaOverrides?.["12:32"]?.formula, "=Yondr!H203");

  // 4b. setRetainerPeriodOverride clears col 10 formula and preserves _formulaOverrides after legacy override cleanup
  const fxUni = buildIncredibbleLikeRetainerFixture();
  fxUni.job.extra_fields = {
    _periodDirectCostOverrides: {
      "8": { amount: 1085, ym: "2026-10", rowOffset: 12 },
    },
  };
  const harnessUni = resetOfflineHarness({
    supabaseSeed: makeBaseSeed({
      pulse_retainer_series: [fxUni.series],
      pulse_jobs: [fxUni.job],
      pulse_retainer_periods: fxUni.periods,
      pulse_job_invoices: fxUni.invoices,
      pulse_job_expenses: fxUni.expenses,
    }),
    strictSchema: true,
  });
  const uniRes = await setRetainerPeriodOverride({
    sessionUser: { email: "paul@gothrive.uk", role: "Admin", isAdmin: true },
    clientId: CLIENT_ID,
    clientSheetId: SHEET_ID,
    clientName: CLIENT_NAME,
    jobId: fxUni.jobId,
    retainerSeriesId: fxUni.seriesId,
    periodYm: "2026-10",
    monthlyDirectCosts: 935,
    unlockClosedMonths: true,
  });
  assert.equal(uniRes.success, true);
  const uniOct = harnessUni.supabase.__getRows("pulse_retainer_periods").find((p) => p.id === fxUni.octPeriodId);
  assert.equal(Number(uniOct.direct_costs), 935);
  assert.equal(uniOct.metadata?.sheetCellFormulas?.["10"], undefined);
  assert.ok(uniOct.metadata?.sheetCellFormulas?.["13"]);
  const uniJob = harnessUni.supabase.__getRows("pulse_jobs").find((j) => j.id === fxUni.jobId);
  assert.equal(uniJob.custom_formulas?.["12:10"], undefined);
  assert.equal(uniJob.extra_fields?._periodDirectCostOverrides, undefined, "Legacy _periodDirectCostOverrides entry cleaned");
  assert.equal(uniJob.extra_fields?._formulaOverrides?.["11:10"]?.formula, "=Yondr!I202", "_formulaOverrides must survive legacy cleanup");
});
