import {
  resetOfflineHarness,
} from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
} = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const {
  applyNormalizedCellWrite_,
  writeVirtualGridCell_,
  parseOutgoingsNotePartsLocal_,
  reconcileAndPersistJobSlotsDirect_,
  addNewJobDirect,
  deleteJobDirect,
  deleteVariableRetainerSeriesDirect,
  batchAssignOrUnassignJobItemsDirect,
  moveAccountingItemToJobDirect,
  getLiveClientTabGrid_,
} = await import("../../services/relationalWorkspaceService.js");
const { parseOutgoingsNoteParts_ } = await import("../../services/workspacesShared.js");
const { isNoEndDateSentinel } = await import("../../utils/helpers.js");

function makeStrictHarness(fixture, extraOpts = {}) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: {
      strictSchema: true,
      rpcHandlers: {
        pulse_allocate_sheet_rows: async ({ p_client_id, p_tab_type, p_count = 1 }, sb) => {
          const { data: rows } = await sb
            .from("pulse_jobs")
            .select("sheet_row_num, sheet_child_row_count")
            .eq("client_id", p_client_id)
            .eq("tab_type", String(p_tab_type || "confirmed").toLowerCase());
          let maxRow = 2;
          for (const r of rows || []) {
            const end = Number(r.sheet_row_num || 2) + Math.max(0, Number(r.sheet_child_row_count) || 0);
            if (end > maxRow) maxRow = end;
          }
          const out = Array.from({ length: Number(p_count) || 1 }, (_, i) => maxRow + 1 + i);
          return { data: out, error: null };
        },
      },
      ...(extraOpts.supabaseOptions || {}),
    },
    sheetsBooks: extraOpts.sheetsBooks || {},
    sheetsOptions: { emulateUserEnteredCoercion: true, ...(extraOpts.sheetsOptions || {}) },
  });
}

function makeJobCostingConfirmedHeaders() {
  const h = Array.from({ length: 108 }, (_, i) => `Col_${i + 1}`);
  h[0] = "Client";
  h[1] = "Job name";
  h[2] = "Project code";
  h[3] = "Date confirmed";
  h[4] = "Lead source";
  h[5] = "Date job will start";
  h[6] = "Date job will end";
  h[8] = "Job revenue";
  h[17] = "Recharged expenses";
  h[30] = "Uneven split";
  h[32] = "Revenue";
  h[33] = "Direct costs";
  h[34] = "VAT applicable";
  h[35] = "Project / retainer";
  h[36] = "Product line";
  h[37] = "Start date";
  h[38] = "End date";
  h[95] = "Dir inv 3 app ID";
  h[106] = "Dir costs o/s";
  return h;
}

test("Cat9.1: applyNormalizedCellWrite_ & writeVirtualGridCell_ preserve safe '=' formulas, neutralize dangerous formulas, and keep escaped '= literals intact", () => {
  const targetObj = {};
  const formulaObj = { "0:1": "=OLD()" };

  const fRes = applyNormalizedCellWrite_(targetObj, formulaObj, "0:32", "Confirmed", 1, 32, "=I2*0.2");
  assert.equal(fRes.formula, "=I2*0.2");
  assert.equal(formulaObj["0:32"], "=I2*0.2", "Safe '=' formula must be stored as active formula");
  assert.equal(targetObj["0:32"], undefined, "Active formula clears static target scalar until recomputed");

  const escRes = applyNormalizedCellWrite_(targetObj, formulaObj, "0:1", "Confirmed", 1, 1, "'=Acme & Co");
  assert.equal(targetObj["0:1"], "=Acme & Co", "Leading apostrophe text '=Acme & Co must be stored literally without wiping to blank");
  assert.equal(formulaObj["0:1"], undefined, "Escaped literal clears prior active formula");
  assert.equal(escRes.value, "=Acme & Co");

  const dangerRes = applyNormalizedCellWrite_(
    targetObj,
    formulaObj,
    "0:32",
    "Confirmed",
    1,
    32,
    '=HYPERLINK("https://evil.example.com","Click")'
  );
  assert.equal(formulaObj["0:32"], undefined, "Dangerous formula function must never remain active in formulaObj");
  assert.equal(
    targetObj["0:32"],
    '=HYPERLINK("https://evil.example.com","Click")',
    "Dangerous formula must be neutralized as literal text rather than wiped"
  );
  assert.equal(dangerRes.formula, "");

  const valuesGrid = [["Client"], ["", ""]];
  const formulasGrid = [["Client"], ["", ""]];
  writeVirtualGridCell_(valuesGrid, formulasGrid, "Confirmed", 1, 32, "=I2*0.2");
  assert.equal(formulasGrid[1][32], "=I2*0.2", "writeVirtualGridCell_ stores safe '=' formula in formulasGrid");

  writeVirtualGridCell_(valuesGrid, formulasGrid, "Confirmed", 1, 0, "'=Literal Client");
  assert.equal(valuesGrid[1][0], "=Literal Client", "writeVirtualGridCell_ preserves '= literal text in valuesGrid");
  assert.equal(formulasGrid[1][0], "'=Literal Client");
});

test("Cat9.2: isNoEndDateSentinel(55153) & reconcileAndPersistJobSlotsDirect_ evaluate Row-5 JC formulas, preserve child Col 34, link retainer_period_id & case-insensitive FKs, and clear blanked slot notes", async () => {
  assert.equal(isNoEndDateSentinel(55153), true);
  assert.equal(isNoEndDateSentinel("55153"), true);
  assert.equal(isNoEndDateSentinel("31-Dec-50"), true);
  assert.equal(isNoEndDateSentinel(55000), false, "31-Jul-50 serial (55000) must not be treated as 31-Dec-50 sentinel");
  assert.equal(isNoEndDateSentinel("31-Jul-50"), false);

  const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const jcHeaders = makeJobCostingConfirmedHeaders();
  f.tables.clients[0].metadata.relational_jobs_state.tabHeaders.Confirmed = jcHeaders;
  f.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  f.tables.pulse_financial_configs[0].client_key_info_grid[10][3] = "JobCosting";

  const retSeriesId = makeSyntheticUuid(9101);
  const period0Id = makeSyntheticUuid(9102);
  const period1Id = makeSyntheticUuid(9103);
  const accDcId = makeSyntheticUuid(9104);
  const staleInvId = makeSyntheticUuid(9105);
  const layoutJobId = makeSyntheticUuid(9106);
  const layoutPeriodId = makeSyntheticUuid(9107);

  f.tables.pulse_retainer_series = [
    {
      id: retSeriesId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_type: "fixed",
      series_key: "alpha_jc_ret",
      customer_name: "Alpha Ltd",
      series_name: "JC Fixed Retainer",
      project_code: "P9-001",
      base_revenue: 500,
      start_date: "1-Nov-2026",
      end_date: "31-Dec-50",
      no_end_date: true,
    },
  ];
  f.tables.pulse_retainer_periods = [
    {
      id: period0Id,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: retSeriesId,
      job_id: f.jobConfId,
      period_index: 0,
      period_ym: "2026-11",
      customer_name: "Alpha Ltd",
      job_name: "JC Fixed Retainer",
      start_date: "1-Nov-2026",
      end_date: "30-Nov-2026",
      revenue: 500,
      vat_applicable: "Yes",
      job_type: "Retainer",
    },
    {
      id: period1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: retSeriesId,
      job_id: f.jobConfId,
      period_index: 1,
      period_ym: "2026-12",
      customer_name: "Alpha Ltd",
      job_name: "JC Fixed Retainer",
      start_date: "1-Dec-2026",
      end_date: "31-Dec-2026",
      revenue: 500,
      vat_applicable: "Yes",
      job_type: "Retainer",
    },
  ];

  f.tables.pulse_jobs = [
    {
      ...f.tables.pulse_jobs[0],
      sheet_row_num: 5,
      sheet_child_row_count: 1,
      retainer_series_id: retSeriesId,
      is_job_costing: true,
      job_type: "Retainer",
      vat_applicable: "Yes",
      revenue: 500,
      end_date: "31-Dec-50",
      no_end_date: true,
      jc_job_revenue: 500,
      raw_scalars: {
        "0": "Alpha Ltd",
        "1": "JC Fixed Retainer",
        "2": "P9-001",
        "5": "1-Nov-2026",
        "6": "31-Dec-50",
        "8": 500,
        "32": 500,
        "34": "Yes",
        "35": "Retainer",
        "37": "1-Nov-2026",
        "38": 55153,
      },
      custom_formulas: {
        "0:32": '=if(I5=0,"",I5)',
      },
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_job_invoices = [
    {
      id: staleInvId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: f.jobConfId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 500,
      invoice_ref: "INV-9001",
      send_date: "15-Nov-2026",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: false,
      raw_cells: { "0": 500, "1": "INV-9001", "2": "15-Nov-2026", "3": 30, "4": "Sent", "6": "INV-9001" },
      custom_formulas: {},
      cell_notes: { "0": "Stale note that must be cleared when slot blanked" },
      field_formulas: {},
      field_notes: { amount: "Stale note that must be cleared when slot blanked" },
    },
    {
      id: makeSyntheticUuid(9108),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: f.jobConfId,
      row_offset: 0,
      slot_index: 1,
      slot_order: 1,
      amount: 100,
      invoice_ref: "INV-9002",
      send_date: "18-Nov-2026",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: false,
      raw_cells: { "0": 100, "1": "INV-9002", "2": "18-Nov-2026", "3": 30, "4": "Sent", "6": "INV-9002" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  f.tables.accounting_direct_costs = [
    {
      id: accDcId,
      client_id: f.clientId,
      client_name: f.clientName,
      external_id: "EXT-99",
      sheet_row_num: 4,
      net_amount: 250,
      vat_amount: 0,
    },
  ];
  f.tables.pulse_sheet_bridge_layout_map = [
    {
      id: layoutJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_name: "Confirmed",
      entity_type: "job",
      entity_id: f.jobConfId,
      parent_entity_id: null,
      sheet_row_num: 5,
      child_row_count: 1,
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: { "0:32": '=if(I5=0,"",I5)' },
      sheet_cell_notes: {},
      layout_metadata: {},
    },
    {
      id: layoutPeriodId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_name: "Confirmed",
      entity_type: "retainer_period",
      entity_id: period1Id,
      parent_entity_id: f.jobConfId,
      sheet_row_num: 6,
      child_row_count: 0,
      row_offset: 1,
      slot_index: null,
      sheet_cell_formulas: {},
      sheet_cell_notes: {},
      layout_metadata: {},
    },
  ];

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in pure_relational Cat9.2") });
  const sbCtx = await resolveSupabaseSheetContext({ clientName: f.clientName });

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    job: f.tables.pulse_jobs[0],
    normalizeKind: "invoice",
    repackSlots: true,
    mutateProjectedGridFn: async ({ writeCell, appendVirtualChildRow }) => {
      // Mutate Job Revenue (Col I = idx 8) on virtual Row 2 -> JC formula =if(I2=0,"",I2) must evaluate to 600
      writeCell(1, 8, 600);
      // Blank invoice slot 1 on virtual Row 2 so stale note-carrying slot becomes empty
      for (let c = 41; c <= 47; c++) writeCell(1, c, "");
      // Write direct cost slot 1 on child Row 3 (r0 = 2, row_offset = 1 -> period0Id) with lowercase "ext-99"
      writeCell(2, 75, "Studio Contractor");
      writeCell(2, 76, 250);
      writeCell(2, 77, "No");
      writeCell(2, 78, "15-Dec-2026");
      writeCell(2, 79, 30);
      writeCell(2, 80, "Received");
      writeCell(2, 81, "ext-99");
      // Make child Row 4 (r0 = 3, row_offset = 2 -> period1Id) active too so appended Row 5 (r0 = 4) is contiguous
      writeCell(3, 75, "Period 1 Cost");
      writeCell(3, 76, 100);
      writeCell(3, 77, "No");
      writeCell(3, 78, "20-Dec-2026");
      writeCell(3, 79, 30);
      writeCell(3, 80, "Planned");
      writeCell(3, 81, "EXT-P1");
      // Append contiguous child Row 5 (r0 = 4, row_offset = 3) with expense so Col 34 ("Yes") from appendVirtualChildRow is preserved
      const extraRowNum = appendVirtualChildRow();
      const extraR0 = extraRowNum - 1;
      writeCell(extraR0, 75, "Appended Child Cost");
      writeCell(extraR0, 76, 50);
      writeCell(extraR0, 77, "No");
      writeCell(extraR0, 78, "22-Dec-2026");
      writeCell(extraR0, 79, 30);
      writeCell(extraR0, 80, "Planned");
      writeCell(extraR0, 81, "EXT-CHILD");
      return { appendedChildOffset: extraRowNum - 2 };
    },
  });

  assert.equal(reconcRes.handled, true);
  assert.equal(reconcRes.job.revenue, 600, "In-memory JC formula =if(I5=0,'',I5) must evaluate I2=600 cleanly");
  assert.equal(reconcRes.job.custom_formulas?.["0:32"], '=if(I5=0,"",I5)', "JC formula shifted symmetrically back to Row 5");
  const appendedOffset = reconcRes.mutRes?.appendedChildOffset;
  assert.equal(reconcRes.job.extra_fields?.[`${appendedOffset}:34`], "Yes", "Appended child row Col 34 (AI VAT) preserved");

  const exps = supabase.__getRows("pulse_job_expenses").filter((e) => e.job_id === f.jobConfId);
  const ext99Exp = exps.find((e) => String(e.external_app_id || "").toLowerCase() === "ext-99");
  assert.ok(ext99Exp, "Child row expense ext-99 persisted");
  assert.equal(ext99Exp.accounting_direct_cost_id, accDcId, "Mixed-case FK ext-99 matched EXT-99 case-insensitively");
  assert.equal(ext99Exp.retainer_period_id, period0Id, "Child row offset 1 expense linked to period0 retainer_period_id");

  const invs = supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === f.jobConfId);
  assert.equal(
    invs.some((i) => Object.values(i.cell_notes || {}).some((n) => String(n).includes("Stale note"))),
    false,
    "Blanked slot note must not remain in pulse_job_invoices"
  );
});

test("Cat9.3: moveAccountingItemToJobDirect preserves source-job fields & restores Slot 1 placeholder, and batchAssignOrUnassignJobItemsDirect restores Slot 1 + updates non-Row-2 JC revenue", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const jcHeaders = makeJobCostingConfirmedHeaders();
  f.tables.clients[0].metadata.relational_jobs_state.tabHeaders.Confirmed = jcHeaders;
  f.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  f.tables.pulse_financial_configs[0].client_key_info_grid[10][3] = "JobCosting";

  const srcJobId = makeSyntheticUuid(9201);
  const tgtJobId = makeSyntheticUuid(9202);
  const jcJobId = makeSyntheticUuid(9203);
  const srcSerId = makeSyntheticUuid(9204);
  const srcP0Id = makeSyntheticUuid(9205);
  const srcP1Id = makeSyntheticUuid(9206);
  const jcSerId = makeSyntheticUuid(9207);
  const jcP0Id = makeSyntheticUuid(9208);
  const jcP1Id = makeSyntheticUuid(9209);
  const accInv1Id = makeSyntheticUuid(9210);
  const accInv2Id = makeSyntheticUuid(9211);

  f.tables.pulse_retainer_series = [
    {
      id: srcSerId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_type: "fixed",
      series_key: "src_ret",
      customer_name: "Source Client Ltd",
      series_name: "Source Retainer",
      project_code: "SRC-1",
      lead_source: "Partner",
      vat_applicable: "Yes",
      base_revenue: 1500,
      start_date: "1-Nov-2026",
      end_date: "31-Dec-2026",
      no_end_date: false,
    },
    {
      id: jcSerId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_type: "fixed",
      series_key: "jc_ret",
      customer_name: "JC Batch Client",
      series_name: "JC Retainer",
      project_code: "JCB-7",
      vat_applicable: "Yes",
      base_revenue: 1800,
      start_date: "1-Nov-2026",
      end_date: "31-Dec-2026",
      no_end_date: false,
    },
  ];
  f.tables.pulse_retainer_periods = [
    {
      id: srcP0Id,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: srcSerId,
      job_id: srcJobId,
      period_index: 0,
      period_ym: "2026-11",
      customer_name: "Source Client Ltd",
      job_name: "Source Retainer",
      start_date: "1-Nov-2026",
      end_date: "30-Nov-2026",
      revenue: 1500,
      vat_applicable: "Yes",
      job_type: "Retainer",
    },
    {
      id: srcP1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: srcSerId,
      job_id: srcJobId,
      period_index: 1,
      period_ym: "2026-12",
      customer_name: "Source Client Ltd",
      job_name: "Source Retainer",
      start_date: "1-Dec-2026",
      end_date: "31-Dec-2026",
      revenue: 1500,
      vat_applicable: "Yes",
      job_type: "Retainer",
    },
    {
      id: jcP0Id,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: jcSerId,
      job_id: jcJobId,
      period_index: 0,
      period_ym: "2026-11",
      customer_name: "JC Batch Client",
      job_name: "JC Retainer",
      start_date: "1-Nov-2026",
      end_date: "30-Nov-2026",
      revenue: 1800,
      vat_applicable: "Yes",
      job_type: "Retainer",
    },
    {
      id: jcP1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: jcSerId,
      job_id: jcJobId,
      period_index: 1,
      period_ym: "2026-12",
      customer_name: "JC Batch Client",
      job_name: "JC Retainer",
      start_date: "1-Dec-2026",
      end_date: "31-Dec-2026",
      revenue: 1800,
      vat_applicable: "Yes",
      job_type: "Retainer",
    },
  ];
  f.tables.pulse_jobs = [
    {
      id: srcJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: srcSerId,
      sort_order: 3,
      sheet_row_num: 3,
      sheet_child_row_count: 2,
      customer_name: "Source Client Ltd",
      job_name: "Source Retainer",
      project_code: "SRC-1",
      date_confirmed: "1-Oct-2026",
      lead_source: "Partner",
      revenue: 3000,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "1-Nov-2026",
      end_date: "31-Dec-2026",
      is_job_costing: true,
      raw_scalars: { "0": "Source Client Ltd", "1": "Source Retainer", "2": "SRC-1", "3": "1-Oct-2026", "4": "Partner", "32": 3000, "34": "Yes", "35": "Retainer", "37": "1-Nov-2026", "38": "31-Dec-2026" },
      custom_formulas: {},
      extra_fields: {
        _customTag: "KEEP_ME",
        _externalLinks: { sheetUrl: "https://docs.google.com/spreadsheets/d/src1" },
        "1:34": "Yes",
        "2:34": "Yes",
        "2:41": 1500,
        "2:43": "31-Dec-2026",
        "2:44": 30,
        "2:45": "Expected",
      },
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: tgtJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      sort_order: 6,
      sheet_row_num: 6,
      sheet_child_row_count: 0,
      customer_name: "Target Co",
      job_name: "Target Project",
      project_code: "TGT-6",
      revenue: 1500,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "1-Nov-2026",
      end_date: "30-Nov-2026",
      is_job_costing: true,
      raw_scalars: { "0": "Target Co", "1": "Target Project", "2": "TGT-6", "8": 1500, "32": 1500, "34": "Yes", "35": "Project", "37": "1-Nov-2026", "38": "30-Nov-2026" },
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: jcJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: jcSerId,
      sort_order: 7,
      sheet_row_num: 7,
      sheet_child_row_count: 2,
      customer_name: "JC Batch Client",
      job_name: "JC Retainer",
      project_code: "JCB-7",
      revenue: 1800,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "1-Nov-2026",
      end_date: "31-Dec-2026",
      is_job_costing: true,
      jc_job_revenue: 1800,
      raw_scalars: { "0": "JC Batch Client", "1": "JC Retainer", "2": "JCB-7", "8": 1800, "32": 1800, "34": "Yes", "35": "Retainer", "37": "1-Nov-2026", "38": "31-Dec-2026" },
      custom_formulas: { "0:32": '=if(I7=0,"",I7)' },
      extra_fields: { "1:34": "Yes", "2:34": "Yes" },
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  f.tables.accounting_invoices = [
    {
      id: accInv1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      invoice_number: "INV-MOVE-1",
      record_kind: "invoice",
      sheet_row_num: 2,
      sub_total: 1500,
      tax_total: 300,
      invoice_date: "2026-11-15",
      status: "Sent",
    },
    {
      id: accInv2Id,
      client_id: f.clientId,
      client_name: f.clientName,
      invoice_number: "INV-UNASSIGN-1",
      record_kind: "invoice",
      sheet_row_num: 3,
      sub_total: 1800,
      tax_total: 360,
      invoice_date: "2026-11-15",
      status: "Sent",
    },
  ];
  f.tables.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(9212),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: srcJobId,
      retainer_period_id: srcP0Id,
      accounting_invoice_id: accInv1Id,
      row_offset: 1,
      slot_index: 0,
      slot_order: 0,
      amount: 1500,
      invoice_ref: "INV-MOVE-1",
      send_date: "15-Nov-2026",
      days_to_pay: 30,
      status: "Sent",
      is_placeholder: false,
      raw_cells: { "0": 1500, "2": "15-Nov-2026", "3": 30, "4": "Sent", "6": "INV-MOVE-1" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(9213),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: jcJobId,
      retainer_period_id: jcP0Id,
      accounting_invoice_id: accInv2Id,
      row_offset: 1,
      slot_index: 0,
      slot_order: 0,
      amount: 1800,
      invoice_ref: "INV-UNASSIGN-1",
      send_date: "15-Nov-2026",
      days_to_pay: 30,
      status: "Sent",
      is_placeholder: false,
      raw_cells: { "0": 1800, "2": "15-Nov-2026", "3": 30, "4": "Sent", "6": "INV-UNASSIGN-1" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in pure_relational Cat9.3") });

  const moveRes = await moveAccountingItemToJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    itemType: "invoice",
    itemKey: "INV-MOVE-1",
    sourceType: "job",
    targetJob: { jobUuid: tgtJobId, customerName: "Target Co", jobName: "Target Project", rowNum: 6 },
  });
  assert.equal(moveRes.handled, true);
  assert.equal(moveRes.success, true);

  const srcJobAfter = supabase.__getRows("pulse_jobs").find((j) => j.id === srcJobId);
  assert.equal(srcJobAfter.customer_name, "Source Client Ltd", "Source job customer_name preserved");
  assert.equal(srcJobAfter.project_code, "SRC-1", "Source job project_code preserved");
  assert.equal(srcJobAfter.lead_source, "Partner", "Source job lead_source preserved");
  assert.equal(srcJobAfter.retainer_series_id, srcSerId, "Source job retainer_series_id preserved");
  assert.equal(srcJobAfter.extra_fields?._customTag, "KEEP_ME", "Source job _customTag extra_fields preserved");
  assert.equal(srcJobAfter.extra_fields?._externalLinks?.sheetUrl, "https://docs.google.com/spreadsheets/d/src1", "Source job _externalLinks preserved");

  const srcInvsAfter = supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === srcJobId);
  assert.equal(
    srcInvsAfter.some((i) => i.row_offset === 1 && i.slot_index === 0 && Number(i.amount) > 0 && i.invoice_ref !== "INV-MOVE-1"),
    true,
    "Fixed retainer Slot 1 placeholder must be restored on source child row after moving item out"
  );

  const tgtInvsAfter = supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === tgtJobId);
  assert.equal(tgtInvsAfter.some((i) => i.invoice_ref === "INV-MOVE-1"), true, "Moved invoice lands on target job");

  const batchRes = await batchAssignOrUnassignJobItemsDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    itemType: "invoice",
    targetJob: { jobUuid: jcJobId, customerName: "JC Batch Client", jobName: "JC Retainer", rowNum: 7 },
    unassignKeys: ["INV-UNASSIGN-1"],
    updateJobRevenue: true,
    newJobRevenue: 2400,
  });
  assert.equal(batchRes.handled, true);
  assert.equal(batchRes.unassignedCount, 1);

  const jcJobAfter = supabase.__getRows("pulse_jobs").find((j) => j.id === jcJobId);
  assert.equal(jcJobAfter.revenue, 2400, "Batch updateJobRevenue on non-Row-2 JC job updates revenue cleanly via standardized I2");
  const jcInvsAfter = supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === jcJobId);
  assert.equal(
    jcInvsAfter.some((i) => i.row_offset === 1 && i.slot_index === 0 && Number(i.amount) > 0 && i.invoice_ref !== "INV-UNASSIGN-1"),
    true,
    "Fixed retainer Slot 1 placeholder must be restored in batchAssignOrUnassignJobItemsDirect before applyA1Batch"
  );
});

test("Cat9.4: deleteJobDirect & deleteVariableRetainerSeriesDirect enforce tab/child-row/fixed-series/client guards", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const fixedSerId = makeSyntheticUuid(9301);
  const varSerId = makeSyntheticUuid(9302);
  const fixedJobId = makeSyntheticUuid(9303);
  const varJob1Id = makeSyntheticUuid(9304);
  const varJob2Id = makeSyntheticUuid(9305);

  f.tables.pulse_retainer_series = [
    {
      id: fixedSerId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_type: "fixed",
      series_key: "fixed_monthly",
      customer_name: "Alpha Ltd",
      series_name: "Fixed Monthly",
      base_revenue: 1000,
    },
    {
      id: varSerId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_type: "variable",
      series_key: "var_growth",
      customer_name: "Beta Digital",
      series_name: "Growth",
      base_revenue: 1200,
    },
  ];
  f.tables.pulse_jobs = [
    {
      ...f.tables.pulse_jobs[0],
      id: fixedJobId,
      tab_type: "confirmed",
      retainer_series_id: fixedSerId,
      sheet_row_num: 3,
      sheet_child_row_count: 2,
      customer_name: "Alpha Ltd",
      job_name: "Fixed Monthly",
      job_type: "Retainer",
    },
    f.tables.pulse_jobs[1], // jobPipeId on pipeline tab
    {
      id: varJob1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: varSerId,
      sort_order: 6,
      sheet_row_num: 6,
      sheet_child_row_count: 0,
      customer_name: "Beta Digital",
      job_name: "Growth [VarRet: Growth | 1/2]",
      uneven_split: "[VarRet: Growth | 1/2]",
      job_type: "Retainer",
      raw_scalars: { "0": "Beta Digital", "1": "Growth [VarRet: Growth | 1/2]", "30": "[VarRet: Growth | 1/2]" },
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: varJob2Id,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: varSerId,
      sort_order: 7,
      sheet_row_num: 7,
      sheet_child_row_count: 0,
      customer_name: "Beta Digital",
      job_name: "Growth [VarRet: Growth | 2/2]",
      uneven_split: "[VarRet: Growth | 2/2]",
      job_type: "Retainer",
      raw_scalars: { "0": "Beta Digital", "1": "Growth [VarRet: Growth | 2/2]", "30": "[VarRet: Growth | 2/2]" },
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in pure_relational Cat9.4") });

  // 1. deleteJobDirect must never delete a Pipeline job when called with targetTab: "Confirmed"
  const crossTabRes = await deleteJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetTab: "Confirmed",
    jobUuid: f.jobPipeId,
  });
  assert.notEqual(crossTabRes.deleted, true, "Cross-tab UUID must not delete job");
  assert.equal(supabase.__getRows("pulse_jobs").some((j) => j.id === f.jobPipeId), true);

  // 2. deleteJobDirect must refuse deleting when rowNum lands inside a parent's child rows (row 4 is child of row 3 w/ child_count 2)
  const childGuardRes = await deleteJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetTab: "Confirmed",
    rowNum: 4,
    expectedEndClientName: "Alpha Ltd",
    expectedJobName: "Fixed Monthly",
  });
  assert.equal(childGuardRes.handled, false, "Child-row guard returns handled: false instead of deleting parent");
  assert.equal(supabase.__getRows("pulse_jobs").some((j) => j.id === fixedJobId), true);

  // 3. deleteVariableRetainerSeriesDirect must refuse when targeted at a "fixed" retainer series
  const fixedGuardRes = await deleteVariableRetainerSeriesDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    retainerSeriesId: fixedSerId,
    jobUuid: fixedJobId,
    rowNum: 3,
    seriesName: "Fixed Monthly",
    endClientName: "Alpha Ltd",
  });
  assert.equal(fixedGuardRes.handled, false, "Fixed retainer series must never be hijacked by deleteVariableRetainerSeriesDirect");
  assert.equal(supabase.__getRows("pulse_jobs").some((j) => j.id === fixedJobId), true);

  // 4. deleteVariableRetainerSeriesDirect without client scoping (empty endClientName & no ID) returns notFound
  const noClientRes = await deleteVariableRetainerSeriesDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    seriesName: "Growth",
    endClientName: "",
  });
  assert.equal(noClientRes.handled, true);
  assert.equal(noClientRes.notFound, true, "seriesName fallback requires matching non-empty customer_name");

  // 5. Valid variable series deletion removes both variable jobs & varSerId, leaving fixedSerId intact
  const varDelRes = await deleteVariableRetainerSeriesDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    retainerSeriesId: varSerId,
    jobUuid: varJob1Id,
  });
  assert.equal(varDelRes.handled, true);
  assert.equal(varDelRes.success, true);
  assert.equal(supabase.__getRows("pulse_jobs").some((j) => j.id === varJob1Id || j.id === varJob2Id), false);
  assert.equal(supabase.__getRows("pulse_retainer_series").some((s) => s.id === varSerId), false);
  assert.equal(supabase.__getRows("pulse_jobs").some((j) => j.id === fixedJobId), true);
  assert.equal(supabase.__getRows("pulse_retainer_series").some((s) => s.id === fixedSerId), true);
});

test("Cat9.5: parseOutgoingsNotePartsLocal_ matches parseOutgoingsNoteParts_ on reordered tags & handles mixed-case headers", () => {
  const standardReorderedNote =
    "Approved by FD\n" +
    "{Description: Cloud hosting}{Rec date: 01-Nov-26}{Amt: £1,250.50}{Status: Received}{Pay date: 15-Nov-26}{App ID: XERO-101}" +
    "{Status: Planned}{App ID: XERO-102}{Amt: 400}{CustomTag: Extra}";
  assert.deepEqual(
    parseOutgoingsNotePartsLocal_(standardReorderedNote),
    parseOutgoingsNoteParts_(standardReorderedNote),
    "parseOutgoingsNotePartsLocal_ matches parseOutgoingsNoteParts_ with arbitrary tag ordering"
  );

  const mixedCaseNote =
    "Top line\n{app id: MIX-1}{amt: £320.00}{description: Freelance design}{status: Paid}";
  const parsedMixed = parseOutgoingsNotePartsLocal_(mixedCaseNote);
  assert.equal(parsedMixed.topNote, "Top line");
  assert.equal(parsedMixed.blocks.length, 1);
  assert.equal(parsedMixed.blocks[0].appId, "MIX-1");
  assert.equal(parsedMixed.blocks[0].amount, 320);
  assert.equal(parsedMixed.blocks[0].status, "Paid");
  assert.equal(parsedMixed.blocks[0].description, "Freelance design");
});

test("Cat9.6: addNewJobDirect persists prefixed '0:...' custom_formulas, sets no_end_date: true for 31-Dec-50, and omits Col C on child rows", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const jcHeaders = makeJobCostingConfirmedHeaders();
  jcHeaders[39] = "% likel.";
  jcHeaders[107] = "Copied to confirmed tab?";
  f.tables.clients[0].metadata.relational_jobs_state.tabHeaders.Pipeline = jcHeaders;
  f.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  f.tables.pulse_financial_configs[0].client_key_info_grid[10][3] = "JobCosting";

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in pure_relational Cat9.6") });

  const addRes = await addNewJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetTab: "Pipeline",
    jobData: {
      client: "Delta Studio",
      jobName: "Ongoing JC Retainer",
      projectCode: "DEL-50",
      revenue: 900,
      directCosts: 0,
      vat: "Yes",
      projectRetainer: "Retainer",
      likelihood: 0.8,
      startDate: "2026-11-01",
      endDate: "31-Dec-50",
      dateConfirmed: "2026-10-15",
      invoices: [
        { amount: 900, sentDate: "2026-11-28", daysToPay: 30, status: "Expected", rowOffset: 0, slotNum: 1 },
        { amount: 900, sentDate: "2026-12-28", daysToPay: 30, status: "Expected", rowOffset: 1, slotNum: 1 },
      ],
    },
  });

  assert.equal(addRes.handled, true);
  assert.equal(addRes.success, true);

  const created = supabase.__getRows("pulse_jobs").find((j) => j.customer_name === "Delta Studio");
  assert.ok(created, "Created Pipeline job must exist in pulse_jobs");
  assert.equal(created.no_end_date, true, "31-Dec-50 must set no_end_date: true");
  assert.ok(created.sheet_child_row_count > 0, "Pipeline retainer allocates child rows");

  const customFormulaKeys = Object.keys(created.custom_formulas || {});
  assert.equal(
    customFormulaKeys.every((k) => k.includes(":")),
    true,
    `All custom_formulas keys must be prefixed ('0:...'), got: ${JSON.stringify(customFormulaKeys)}`
  );
  assert.equal(created.extra_fields?.["1:0"], "Delta Studio", "Child row preserves Col A");
  assert.equal(created.extra_fields?.["1:1"], "Ongoing JC Retainer", "Child row preserves Col B");
  assert.equal(created.extra_fields?.["1:2"], undefined, "Child row must NOT copy parent Col C project code");
  assert.equal(created.extra_fields?.["1:34"], "Yes", "Child row preserves Col AI VAT");

  const sbCtx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const pipeGrid = await getLiveClientTabGrid_(sbCtx, "Pipeline", { valuesOnly: true, strictNoFallback: true });
  const parentIdx = pipeGrid.data.values_grid.findIndex((r) => r?.[0] === "Delta Studio" && r?.[2] === "DEL-50");
  assert.ok(parentIdx >= 1, "Parent row present in projected Pipeline grid");
  assert.equal(pipeGrid.data.values_grid[parentIdx + 1]?.[2] || "", "", "Projected child row has blank Col C");
});
