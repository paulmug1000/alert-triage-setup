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
const { memoryCache } = await import("../../services/cacheService.js");
const {
  savePortalJobDirect,
  confirmPortalJobDirect,
  unconfirmPortalJobDirect,
} = await import("../../services/relationalPortalJobsService.js");
const { saveTableDataDirect } = await import("../../services/relationalWorkspaceService.js");

function makeStrictHarness(fixture, extraOpts = {}) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();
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

function makeJobCostingHeaders(isPipe = false) {
  const h = Array.from({ length: isPipe ? 108 : 107 }, (_, i) => `Col_${i + 1}`);
  h[0] = "Client";
  h[1] = "Job name";
  h[2] = "Project code";
  h[3] = "Date confirmed";
  h[4] = "Lead source";
  h[5] = "Date job will start";
  h[6] = "Date job will end";
  h[7] = "Fixed / variable";
  h[8] = "Job revenue";
  h[9] = "Likelihood input";
  h[10] = "Contractor costs";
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
  if (isPipe) {
    h[39] = "% likel.";
    h[107] = "Copied to confirmed tab?";
  }
  return h;
}

test("Cat10.1 (C1, C2, H5, M1, M3): savePortalJobDirect in-place edit preserves _externalLinks, notes, and slot UUIDs, strips leading ', links FKs, and parses formatted numbers", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const origInvId = f.tables.pulse_job_invoices[0].id;
  const origExpId = makeSyntheticUuid(10101);
  const accInvId = makeSyntheticUuid(10102);

  f.tables.accounting_invoices = [
    {
      id: accInvId,
      client_id: f.clientId,
      client_name: f.clientName,
      invoice_number: "-INV-10",
      record_kind: "invoice",
      sheet_row_num: 2,
      sub_total: 1000,
      tax_total: 200,
    },
  ];
  f.tables.pulse_job_expenses = [
    {
      id: origExpId,
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: f.jobConfId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      description: "Initial Cost",
      amount: 250,
      vat_applicable: "Yes",
      received_date: "20-Nov-26",
      days_to_pay: 30,
      status: "Received",
      external_app_id: "EXP-1",
      is_placeholder: false,
      raw_cells: ["Initial Cost", 250, "Yes", "20-Nov-26", 30, "Received", "EXP-1"],
      custom_formulas: {},
      cell_notes: { "1": "Preserved exp note" },
      field_formulas: {},
      field_notes: { amount: "Preserved exp note" },
    },
  ];

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat10.1") });

  const saveRes = await savePortalJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    job: {
      id: "confirmed-3",
      jobUuid: f.jobConfId,
      rowNumber: 3,
      type: "Confirmed",
      client: "=Alpha & Co",
      jobName: "Phase 9 Core Build",
      projectCode: "P9-001",
      revenue: 1000,
      directCosts: 250,
      vat: "Yes",
      projectRetainer: "Project",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      invoices: [
        { amount: "1,000", ref: "-INV-10", sendDate: "2026-11-15", days: "£45", status: "Sent" },
      ],
      directExpenses: [
        { desc: "+Design", amount: 250, vat: "Yes", recDate: "2026-11-20", days: "30", status: "Received", appId: "EXP-1" },
      ],
    },
    isAdmin: true,
    canEnterFormulas: false,
  });

  assert.equal(saveRes.handled, true);
  assert.equal(saveRes.success, true);

  const savedJob = supabase.__getRows("pulse_jobs").find((j) => j.id === f.jobConfId);
  assert.equal(savedJob.extra_fields?._externalLinks?.sheetUrl, "https://docs.google.com/spreadsheets/d/ext1", "C1: _externalLinks preserved on save");
  assert.equal(savedJob.cell_notes?.["0:32"], "Preserved job note", "C2: job cell_notes preserved");
  assert.equal(savedJob.field_notes?.revenue, "Preserved job note", "C2: job field_notes preserved");
  assert.equal(savedJob.customer_name, "=Alpha & Co", "M1: '= escaped text saved cleanly without literal apostrophe");

  const savedInvs = supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === f.jobConfId);
  const inv1 = savedInvs.find((i) => i.invoice_ref === "-INV-10");
  assert.ok(inv1, "M1: '-INV-10' invoice stored without leading apostrophe");
  assert.equal(inv1.id, origInvId, "H5: existing invoice UUID preserved in place");
  assert.equal(inv1.accounting_invoice_id, accInvId, "M1+M2: accounting FK linked for '-INV-10'");
  assert.equal(inv1.amount, 1000, "M3: comma-formatted amount parsed");
  assert.equal(inv1.days_to_pay, 45, "M3: currency-prefixed days parsed without falling back");
  assert.equal(inv1.cell_notes?.["0"], "Preserved inv note", "C2: invoice slot note preserved");

  const savedExps = supabase.__getRows("pulse_job_expenses").filter((e) => e.job_id === f.jobConfId);
  const exp1 = savedExps.find((e) => e.external_app_id === "EXP-1");
  assert.ok(exp1);
  assert.equal(exp1.id, origExpId, "H5: existing expense UUID preserved in place");
  assert.equal(exp1.description, "+Design", "M1: leading apostrophe stripped from '+Design'");
  assert.equal(exp1.cell_notes?.["1"], "Preserved exp note", "C2: expense slot note preserved");
});

test("Cat10.2 (C3, C4, C5, H3, H4): savePortalJobDirect CRM guard, cross-tab strip, JC external links, Pipeline Retainer tolerances, and bridge_off repack", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  f.tables.clients[0].metadata.sheet_bridge_mode = "off";
  f.tables.clients[0].metadata.relational_jobs_state.tabHeaders.Confirmed = makeJobCostingHeaders(false);
  f.tables.clients[0].metadata.relational_jobs_state.tabHeaders.Pipeline = makeJobCostingHeaders(true);
  f.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  f.tables.tenant_key_info[0].crm_tool = "HubSpot";
  f.tables.tenant_key_info[0].crm_drives = "Pipeline";
  f.tables.tenant_key_info[0].automation_config = {
    ...(f.tables.tenant_key_info[0].automation_config || {}),
    invoices: { ...(f.tables.tenant_key_info[0].automation_config?.invoices || {}), defaultDaysToPay: "45" },
  };
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
    },
  ];

  const siblingJobId = makeSyntheticUuid(10201);
  const linkedJcJobId = f.jobConfId;
  f.tables.pulse_jobs = [
    {
      ...f.tables.pulse_jobs[0],
      id: linkedJcJobId,
      sheet_row_num: 3,
      is_job_costing: true,
      jc_job_revenue: 2000,
      revenue: 2000,
      direct_costs: 0,
      recharged_expenses: 300,
      raw_scalars: { "0": "Alpha Ltd", "1": "JC Linked", "2": "P9-001", "8": 2000, "17": 300, "34": "Yes", "35": "Project", "37": "1-Nov-26", "38": "30-Nov-26" },
      custom_formulas: { "0:32": '=if(I3=0,"",I3)', "0:33": '=if(K3+Q3+U3=0,"",K3+Q3+U3)' },
      extra_fields: { _externalLinks: { revenue: { sheetUrl: "https://docs.google.com/spreadsheets/d/ext1", tab: "Sheet1", cell: "B2" } } },
    },
    {
      id: siblingJobId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      sort_order: 400,
      sheet_row_num: 4,
      sheet_child_row_count: 0,
      customer_name: "Neighbor Co",
      job_name: "Row 4 Neighbor",
      revenue: 1000,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: "Yes",
      job_type: "Project",
      start_date: "1-Nov-26",
      end_date: "30-Nov-26",
      raw_scalars: { "0": "Neighbor Co", "1": "Row 4 Neighbor", "32": 1000, "34": "Yes", "35": "Project", "37": "1-Nov-26", "38": "30-Nov-26" },
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      ...f.tables.pulse_jobs[1],
      id: f.jobPipeId,
      sheet_row_num: 3,
      project_code: "HS-99",
    },
  ];
  f.tables.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(10202),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: linkedJcJobId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 2000,
      of_which_recharged: 300,
      cost_month: "Nov 26",
      invoice_ref: "INV-JC-1",
      send_date: "15-Nov-26",
      days_to_pay: 30,
      status: "Sent",
      is_placeholder: false,
      raw_cells: [2000, "INV-JC-1", "15-Nov-26", 30, "Sent", 300, "Nov 26"],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat10.2") });

  // 1. C3: New Confirmed job with projectCode MUST succeed even when CRM drives Pipeline
  const newConfRes = await savePortalJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    job: {
      id: "new",
      type: "Confirmed",
      client: "New Conf Ltd",
      jobName: "Allowed Conf",
      projectCode: "NEW-CONF-1",
      jobRevenue: 1200,
      vat: "Yes",
      projectRetainer: "Project",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
    },
    isAdmin: true,
    canEnterFormulas: true,
  });
  assert.equal(newConfRes.success, true, "C3: brand-new Confirmed job with projectCode is allowed");

  // 2. C3: Manual Pipeline -> Confirmed with projectCode MUST be blocked (400)
  const blockedPromo = await savePortalJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    job: {
      id: "pipeline-3",
      jobUuid: f.jobPipeId,
      rowNumber: 3,
      type: "Confirmed",
      likelihood: "100%",
      client: "Beta Co",
      jobName: "Pipeline Opportunity",
      projectCode: "HS-99",
      revenue: 3000,
      startDate: "2026-12-01",
      endDate: "2026-12-31",
    },
    isAdmin: true,
    canEnterFormulas: true,
  });
  assert.equal(blockedPromo.statusCode, 400, "C3: manual Pipeline -> Confirmed CRM deal remains blocked");

  // 3. H4: New Pipeline Retainer respects DataChgAlert!B52 = 45 days
  const pipeRetRes = await savePortalJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    job: {
      id: "new",
      type: "Pipeline",
      likelihood: "50%",
      client: "Tol Pipe Client",
      jobName: "Pipe Retainer B52",
      jobRevenue: 800,
      vat: "Yes",
      projectRetainer: "Retainer",
      startDate: "2026-11-01",
      endDate: "2026-12-31",
    },
    isAdmin: true,
    canEnterFormulas: true,
  });
  assert.equal(pipeRetRes.success, true);
  const pipeRetInvs = supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === pipeRetRes.jobUuid);
  assert.equal(pipeRetInvs[0]?.days_to_pay, 45, "H4: Pipeline Retainer auto-placeholder uses DataChgAlert!B52 = 45");

  // 4. H3 + C4: Save externally linked JC job while adding 4th invoice -> Col I stays numeric & Row 4 neighbor is repacked (no overlap!)
  const jcEditRes = await savePortalJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    job: {
      id: "confirmed-3",
      jobUuid: linkedJcJobId,
      rowNumber: 3,
      type: "Confirmed",
      client: "Alpha Ltd",
      jobName: "JC Linked",
      projectCode: "P9-001",
      jobRevenue: 9999,
      vat: "Yes",
      projectRetainer: "Project",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      invoices: [
        { amount: 500, ref: "INV-1", sendDate: "2026-11-05", days: 30, status: "Sent" },
        { amount: 500, ref: "INV-2", sendDate: "2026-11-10", days: 30, status: "Sent" },
        { amount: 500, ref: "INV-3", sendDate: "2026-11-15", days: 30, status: "Sent" },
        { amount: 500, ref: "INV-4", sendDate: "2026-11-20", days: 30, status: "Sent" },
      ],
    },
    isAdmin: true,
    canEnterFormulas: true,
  });
  assert.equal(jcEditRes.success, true);

  const jcAfter = supabase.__getRows("pulse_jobs").find((j) => j.id === linkedJcJobId);
  assert.equal(jcAfter.custom_formulas?.["0:32"], '=if(I3=0,"",I3)', "H3: external JC Col AG formula preserved");
  assert.equal(Number.isFinite(Number(jcAfter.jc_job_revenue)), true, "H3: Col I jc_job_revenue not corrupted with literal '=if(...)' formula");

  const neighborAfter = supabase.__getRows("pulse_jobs").find((j) => j.id === siblingJobId);
  assert.ok(
    Number(neighborAfter.sheet_row_num) > Number(jcAfter.sheet_row_num) + Number(jcAfter.sheet_child_row_count),
    `C4: off-bridge repack prevents row overlap (jc ${jcAfter.sheet_row_num}+${jcAfter.sheet_child_row_count} vs neighbor ${neighborAfter.sheet_row_num})`
  );

  // 5. C3 + C5: Demote Confirmed job with actual invoices is blocked (400); once actuals are removed, Confirmed -> Pipeline with projectCode is allowed & Confirmed-only recharged fields stripped!
  const blockedDemoteWithActuals = await savePortalJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    job: {
      id: `confirmed-${jcAfter.sheet_row_num}`,
      jobUuid: linkedJcJobId,
      rowNumber: jcAfter.sheet_row_num,
      type: "Pipeline",
      likelihood: "60%",
      client: "Alpha Ltd",
      jobName: "JC Linked",
      projectCode: "P9-001",
      jobRevenue: 2000,
      rechargedExpenses: 300,
      vat: "Yes",
      projectRetainer: "Project",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      invoices: [
        { amount: 2000, ref: "INV-JC-1", sendDate: "2026-11-15", days: 30, status: "Sent", ofWhichRechgd: 300, costMonth: "Nov 26" },
      ],
    },
    isAdmin: true,
    canEnterFormulas: true,
  });
  assert.equal(blockedDemoteWithActuals.statusCode, 400, "Confirmed -> Pipeline with actual invoices assigned must be blocked");

  const clearActualsRes = await savePortalJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    job: {
      id: `confirmed-${jcAfter.sheet_row_num}`,
      jobUuid: linkedJcJobId,
      rowNumber: jcAfter.sheet_row_num,
      type: "Confirmed",
      client: "Alpha Ltd",
      jobName: "JC Linked",
      projectCode: "P9-001",
      jobRevenue: 2000,
      rechargedExpenses: 300,
      vat: "Yes",
      projectRetainer: "Project",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      invoices: [],
    },
    isAdmin: true,
    canEnterFormulas: true,
  });
  assert.equal(clearActualsRes.success, true);

  const demoteRes = await savePortalJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    job: {
      id: `confirmed-${jcAfter.sheet_row_num}`,
      jobUuid: linkedJcJobId,
      rowNumber: jcAfter.sheet_row_num,
      type: "Pipeline",
      likelihood: "60%",
      client: "Alpha Ltd",
      jobName: "JC Linked",
      projectCode: "P9-001",
      jobRevenue: 2000,
      rechargedExpenses: 300,
      vat: "Yes",
      projectRetainer: "Project",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      invoices: [
        { amount: 2000, ref: "", sendDate: "2026-11-15", days: 30, status: "Placeholder", ofWhichRechgd: 300, costMonth: "Nov 26" },
      ],
    },
    isAdmin: true,
    canEnterFormulas: true,
  });
  assert.equal(demoteRes.success, true, "C3: Confirmed -> Pipeline with projectCode is allowed");
  const demotedPipeJob = supabase.__getRows("pulse_jobs").find((j) => j.id === demoteRes.jobUuid);
  assert.equal(demotedPipeJob.tab_type, "pipeline");
  assert.equal(Number(demotedPipeJob.recharged_expenses || 0), 0, "C5: Pipeline job strips Confirmed-only recharged_expenses");
  const demotedInv = supabase.__getRows("pulse_job_invoices").find((i) => i.job_id === demotedPipeJob.id);
  assert.equal(Number(demotedInv?.of_which_recharged || 0), 0, "C5: Pipeline invoice strips of_which_recharged");
  assert.equal(demotedInv?.cost_month || "", "", "C5: Pipeline invoice strips cost_month");
});

test("Cat10.3 (H1, H2, H7): Fixed Retainer end-date growth & provisioning on JobCosting preserve finite end date, format expense dates/amounts/days, dedup expenses, and commit source Pipeline tab", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  f.tables.clients[0].metadata.relational_jobs_state.tabHeaders.Confirmed = makeJobCostingHeaders(false);
  f.tables.clients[0].metadata.relational_jobs_state.tabHeaders.Pipeline = makeJobCostingHeaders(true);
  f.tables.tenant_key_info[0].job_costing_style = "JobCosting";

  const confRetId = makeSyntheticUuid(10301);
  const serId = makeSyntheticUuid(10302);
  const p0Id = makeSyntheticUuid(10303);
  const p1Id = makeSyntheticUuid(10306);
  f.tables.pulse_retainer_series = [
    {
      id: serId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      series_type: "fixed",
      series_key: "jc_ret_grow",
      customer_name: "Alpha Ltd",
      series_name: "JC Extend Retainer",
      base_revenue: 1000,
      start_date: "1-Nov-26",
      end_date: "31-Dec-26",
      no_end_date: false,
    },
  ];
  f.tables.pulse_retainer_periods = [
    {
      id: p0Id,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: serId,
      job_id: confRetId,
      period_index: 0,
      period_ym: "2026-11",
      customer_name: "Alpha Ltd",
      job_name: "JC Extend Retainer",
      start_date: "1-Nov-26",
      end_date: "30-Nov-26",
      revenue: 1000,
      vat_applicable: "Yes",
      job_type: "Retainer",
    },
    {
      id: p1Id,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: serId,
      job_id: confRetId,
      period_index: 1,
      period_ym: "2026-12",
      customer_name: "Alpha Ltd",
      job_name: "JC Extend Retainer",
      start_date: "1-Dec-26",
      end_date: "31-Dec-26",
      revenue: 1000,
      vat_applicable: "Yes",
      job_type: "Retainer",
    },
  ];
  f.tables.pulse_jobs = [
    {
      id: confRetId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "confirmed",
      retainer_series_id: serId,
      sort_order: 3,
      sheet_row_num: 3,
      sheet_child_row_count: 2,
      customer_name: "Alpha Ltd",
      job_name: "JC Extend Retainer",
      revenue: 1000,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "1-Nov-26",
      end_date: "31-Dec-26",
      no_end_date: false,
      is_job_costing: true,
      jc_start_date: "1-Nov-26",
      jc_end_date: "31-Dec-26",
      jc_job_revenue: 1000,
      raw_scalars: { "0": "Alpha Ltd", "1": "JC Extend Retainer", "5": "1-Nov-26", "6": "31-Dec-26", "8": 1000, "34": "Yes", "35": "Retainer" },
      custom_formulas: { "0:32": '=if(I3=0,"",I3)', "0:37": "=F3", "0:38": "=G3" },
      extra_fields: { "1:0": "Alpha Ltd", "1:1": "JC Extend Retainer", "1:34": "Yes", "2:0": "Alpha Ltd", "2:1": "JC Extend Retainer", "2:34": "Yes" },
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: f.jobPipeId,
      client_id: f.clientId,
      client_name: f.clientName,
      tab_type: "pipeline",
      sort_order: 3,
      sheet_row_num: 3,
      sheet_child_row_count: 1,
      customer_name: "Pipe To Conf Ret",
      job_name: "New JC Retainer",
      revenue: 900,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: "Yes",
      job_type: "Retainer",
      start_date: "1-Nov-26",
      end_date: "31-Jan-27",
      no_end_date: false,
      likelihood_pct: 0.75,
      is_job_costing: true,
      jc_start_date: "1-Nov-26",
      jc_end_date: "31-Jan-27",
      jc_job_revenue: 900,
      raw_scalars: { "0": "Pipe To Conf Ret", "1": "New JC Retainer", "5": "1-Nov-26", "6": "31-Jan-27", "8": 900, "34": "Yes", "35": "Retainer", "39": 0.75 },
      custom_formulas: { "0:32": '=if(I3=0,"",I3)', "0:37": "=F3", "0:38": "=G3" },
      extra_fields: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(10304),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: confRetId,
      retainer_period_id: p0Id,
      row_offset: 1,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      invoice_ref: "INV-NOV",
      send_date: "28-Nov-26",
      days_to_pay: 30,
      status: "Sent",
      is_placeholder: false,
      raw_cells: [1000, "INV-NOV", "28-Nov-26", 30, "Sent", "", ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(10307),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: confRetId,
      retainer_period_id: p1Id,
      row_offset: 2,
      slot_index: 0,
      slot_order: 0,
      amount: 1000,
      invoice_ref: "INV-DEC",
      send_date: "28-Dec-26",
      days_to_pay: 30,
      status: "Sent",
      is_placeholder: false,
      raw_cells: [1000, "INV-DEC", "28-Dec-26", 30, "Sent", "", ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_job_expenses = [
    {
      id: makeSyntheticUuid(10305),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: f.jobPipeId,
      row_offset: 1,
      slot_index: 0,
      slot_order: 0,
      description: "Contractor Fee",
      amount: 250.5,
      vat_applicable: "Yes",
      received_date: "15-Nov-26",
      days_to_pay: 45,
      status: "Planned",
      external_app_id: "PLACEHOLDER_EXP_1",
      is_placeholder: true,
      raw_cells: ["Contractor Fee", 250.5, "Yes", "15-Nov-26", 45, "Planned", "PLACEHOLDER_EXP_1"],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat10.3") });

  // 1. H7: Extend JobCosting Fixed Retainer end date 31-Dec-26 -> 28-Feb-27 must grow child rows from 2 to 4 without overwriting INV-DEC
  const extendRes = await savePortalJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    job: {
      id: "confirmed-3",
      jobUuid: confRetId,
      rowNumber: 3,
      type: "Confirmed",
      client: "Alpha Ltd",
      jobName: "JC Extend Retainer",
      jobRevenue: 1000,
      vat: "Yes",
      projectRetainer: "Retainer",
      startDate: "2026-11-01",
      endDate: "2027-02-28",
      invoices: [
        { amount: 1000, ref: "INV-NOV", sendDate: "2026-11-28", days: 30, status: "Sent" },
        { amount: 1000, ref: "INV-DEC", sendDate: "2026-12-28", days: 30, status: "Sent" },
      ],
    },
    isAdmin: true,
    canEnterFormulas: true,
  });
  assert.equal(extendRes.success, true);
  assert.equal(extendRes.childRowNumbers.length, 4, "H7: Extending JobCosting Fixed Retainer grows 2 -> 4 child rows");
  const extendedInvs = supabase
    .__getRows("pulse_job_invoices")
    .filter((i) => i.job_id === confRetId)
    .sort((a, b) => Number(a.row_offset) - Number(b.row_offset));
  assert.equal(extendedInvs.length, 4, "H7: 4 child invoices present after Fixed Retainer extension");
  assert.equal(extendedInvs[0].row_offset, 1);
  assert.equal(extendedInvs[0].invoice_ref, "INV-NOV");
  assert.equal(extendedInvs[0].send_date, "28-Nov-26");
  assert.equal(extendedInvs[1].row_offset, 2);
  assert.equal(extendedInvs[1].invoice_ref, "INV-DEC", "H7 + baseNewVRow=3: Existing last child row INV-DEC not overwritten");
  assert.equal(extendedInvs[1].send_date, "28-Dec-26");
  assert.equal(extendedInvs[2].row_offset, 3);
  assert.equal(extendedInvs[2].send_date, "28-Jan-27");
  assert.equal(extendedInvs[3].row_offset, 4);
  assert.equal(extendedInvs[3].send_date, "28-Feb-27");

  // 2. H1 + H2: Promote Pipeline job into new JobCosting Confirmed Retainer with finite endDate 31-Jan-27 + formatted expense + dedup
  const promoRetRes = await savePortalJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName: f.clientName,
    job: {
      id: "pipeline-3",
      jobUuid: f.jobPipeId,
      rowNumber: 3,
      type: "Confirmed",
      likelihood: "100%",
      client: "Pipe To Conf Ret",
      jobName: "New JC Retainer",
      jobRevenue: 900,
      vat: "Yes",
      projectRetainer: "Retainer",
      startDate: "2026-11-01",
      endDate: "2027-01-31",
      directExpenses: [
        { desc: "Contractor Fee", amount: "£250.50", vat: "Yes", recDate: "2026-11-15", days: "45", status: "Planned", appId: "PLACEHOLDER_EXP_1" },
      ],
    },
    isAdmin: true,
    canEnterFormulas: true,
  });
  assert.equal(promoRetRes.success, true);

  const createdRet = supabase.__getRows("pulse_jobs").find((j) => j.id === promoRetRes.jobUuid);
  assert.equal(createdRet.no_end_date, false, "H2: JobCosting finite endDate must not be overwritten with 31-Dec-2050");
  assert.notEqual(createdRet.jc_end_date, "31-Dec-2050");

  const expsAfter = supabase.__getRows("pulse_job_expenses").filter((e) => e.job_id === createdRet.id);
  assert.equal(expsAfter.length, 1, "H2: Expense deduplicated across initialExpenses & existingChildRows");
  assert.equal(expsAfter[0].amount, 250.5, "H2: Currency symbol stripped on exp.amount");
  assert.equal(expsAfter[0].days_to_pay, 45, "H2: exp.days (45) preserved instead of reset to 30");
  assert.match(String(expsAfter[0].received_date || ""), /^15-Nov-26$/i, "H2: recDate formatted as d-MMM-yy");
});

test("Cat10.4 (C1, H6, M4, M5, M6, C4): confirmPortalJobDirect & unconfirmPortalJobDirect preserve _externalLinks, placeholders, JC revenue/likelihood, deterministic row match, date format, and Pipe retainer sync", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  f.tables.clients[0].metadata.sheet_bridge_mode = "off";
  f.tables.clients[0].metadata.relational_jobs_state.tabHeaders.Confirmed = makeJobCostingHeaders(false);
  f.tables.clients[0].metadata.relational_jobs_state.tabHeaders.Pipeline = makeJobCostingHeaders(true);
  f.tables.tenant_key_info[0].job_costing_style = "JobCosting";
  f.tables.tenant_key_info[0].crm_tool = "None";

  const pipeRetId = f.jobPipeId;
  const dupPipeRow9Id = makeSyntheticUuid(10401);
  const dupPipeRow5Id = makeSyntheticUuid(10402);

  f.tables.pulse_jobs = [
    {
      ...f.tables.pulse_jobs[1],
      id: pipeRetId,
      sheet_row_num: 3,
      sheet_child_row_count: 0,
      customer_name: "Omega Ltd",
      job_name: "Omega Retainer",
      project_code: "OMG-1",
      revenue: 1500,
      job_type: "Retainer",
      start_date: "1-Nov-26",
      end_date: "31-Dec-26",
      likelihood_pct: 0.75,
      is_job_costing: true,
      raw_scalars: { "0": "Omega Ltd", "1": "Omega Retainer", "2": "OMG-1", "32": 1500, "34": "Yes", "35": "Retainer", "37": "1-Nov-26", "38": "31-Dec-26", "39": 0.75 },
      custom_formulas: {},
      extra_fields: { _externalLinks: { sheetUrl: "https://docs.google.com/spreadsheets/d/omega" } },
    },
    {
      ...f.tables.pulse_jobs[1],
      id: dupPipeRow9Id, // lower UUID sort might differ; row 9 should lose to row 5!
      sort_order: 9,
      sheet_row_num: 9,
      customer_name: "Dup Client",
      job_name: "Dup Job",
      project_code: "",
      likelihood_pct: 1,
      raw_scalars: { "0": "Dup Client", "1": "Dup Job", "39": "1.0" },
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
    },
    {
      ...f.tables.pulse_jobs[1],
      id: dupPipeRow5Id,
      sort_order: 5,
      sheet_row_num: 5,
      customer_name: "Dup Client",
      job_name: "Dup Job",
      project_code: "",
      likelihood_pct: 0.1,
      raw_scalars: { "0": "Dup Client", "1": "Dup Job", "39": 0.1 },
      custom_formulas: {},
      extra_fields: {},
      cell_notes: { "0:32": "Existing row 5 Pipe note" },
      field_notes: { revenue: "Existing row 5 Pipe note" },
    },
  ];
  f.tables.pulse_job_expenses = [
    {
      id: makeSyntheticUuid(10403),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: pipeRetId,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      description: "Placeholder Outsourced",
      amount: 400,
      vat_applicable: "Yes",
      received_date: "15-Nov-26",
      days_to_pay: 30,
      status: "Planned",
      external_app_id: "PLACE-EXT-1",
      is_placeholder: true,
      raw_cells: ["Placeholder Outsourced", 400, "Yes", "15-Nov-26", 30, "Planned", "PLACE-EXT-1"],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  f.tables.pulse_job_invoices = [];

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat10.4") });

  // 1. Confirm JC Fixed Retainer with unevaluated Pipeline revenue formula & placeholder expense
  const confRes = await confirmPortalJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    pipelineRow: 3,
    jobUuid: pipeRetId,
    isAdmin: true,
  });
  assert.equal(confRes.handled, true);
  assert.equal(confRes.success, true);
  assert.equal(confRes.childRows.length, 2, "H6: JC Fixed Retainer reads unified revenue (1500) to provision 2 child rows");

  const confJob = supabase.__getRows("pulse_jobs").find((j) => j.id === confRes.confirmedJobUuid);
  assert.equal(confJob.extra_fields?._externalLinks?.sheetUrl, "https://docs.google.com/spreadsheets/d/omega", "C1: confirmPortalJobDirect forwards _externalLinks");
  const confExps = supabase.__getRows("pulse_job_expenses").filter((e) => e.job_id === confJob.id);
  assert.equal(confExps.length, 1, "H6: Placeholder direct expense preserved on Fixed Retainer confirm");

  const pipeMarked = supabase.__getRows("pulse_jobs").find((j) => j.id === pipeRetId);
  assert.equal(pipeMarked.copied_to_confirmed, "Yes");
  assert.equal(pipeMarked.likelihood_pct, 1, "M4: JobCosting =J3 Pipeline row also updates likelihood_pct = 1");

  // 2. Unconfirm Confirmed Retainer back onto brand-new Pipeline row (check d-MMM-yy date & Pipe fixed retainer sync)
  const unconfNewRes = await unconfirmPortalJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    confirmedRow: confJob.sheet_row_num,
    jobUuid: confJob.id,
  });
  assert.equal(unconfNewRes.success, true);
  const newPipeRet = supabase.__getRows("pulse_jobs").find((j) => j.id === unconfNewRes.pipelineJobUuid);
  assert.equal(newPipeRet.extra_fields?._externalLinks?.sheetUrl, "https://docs.google.com/spreadsheets/d/omega", "C1: unconfirm forwards _externalLinks");
  assert.match(String(newPipeRet.date_confirmed || ""), /^\d{1,2}-[A-Z][a-z]{2}-\d{2}$/, "M5: unconfirm formats date_confirmed as d-MMM-yy");
  assert.ok(newPipeRet.retainer_series_id, "M6: demoted Pipeline Fixed Retainer syncs retainer_series_id");

  // 3. Unconfirm Confirmed job matching duplicate Pipeline rows -> picks row 5 (ascending sheet_row_num), keeps 0.100 (10%) likelihood & row 5 notes!
  const dupConfId = makeSyntheticUuid(10404);
  const currentRows = supabase.__getRows("pulse_jobs");
  currentRows.push({
    ...f.tables.pulse_jobs[0],
    id: dupConfId,
    tab_type: "confirmed",
    sheet_row_num: 12,
    sheet_child_row_count: 0,
    customer_name: "Dup Client",
    job_name: "Dup Job",
    project_code: "",
    job_type: "Project",
    revenue: 1000,
    raw_scalars: { "0": "Dup Client", "1": "Dup Job", "32": 1000, "34": "Yes", "35": "Project", "37": "1-Nov-26", "38": "30-Nov-26" },
    custom_formulas: {},
    extra_fields: {},
    cell_notes: {},
  });
  // Update tables via re-seed not needed since getSupabaseAdmin reads in-memory map — insert via supabase!
  const dupConfClean = currentRows.pop();
  await supabase.from("pulse_jobs").insert(dupConfClean);

  const dupUnconf = await unconfirmPortalJobDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    confirmedRow: 12,
    jobUuid: dupConfId,
  });
  assert.equal(dupUnconf.success, true);
  assert.equal(dupUnconf.pipelineJobUuid, dupPipeRow5Id, "M5: Unconfirm matches ascending sheet_row_num (row 5 before row 9)");
  const pipe5After = supabase.__getRows("pulse_jobs").find((j) => j.id === dupPipeRow5Id);
  assert.equal(pipe5After.likelihood_pct, 0.1, "M5: 0.100 does not falsely match '100'");
  assert.equal(pipe5After.cell_notes?.["0:32"], "Existing row 5 Pipe note", "C2: Overwriting existing Pipeline row preserves existing Pipeline cell notes");
});

test("Cat10.5 (C6, H9, H10, M7): saveTableDataDirect rejects 115-117/120-123 dividends, formats Salaries dates/%/defaults, preserves Outgoings Col E, deletes empty rows, normalizes NBtoFind!A12, and keeps out-of-window YYYY-MM keys", async () => {
  const f = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  f.tables.pulse_employees = [
    {
      ...f.tables.pulse_employees[0],
      sheet_row_num: 4,
      employee_name: "Cleared Staff",
      role_title: "Dev",
      fte_salary: 40000,
      fte: 1,
      raw_scalars: { "0": "Cleared Staff", "1": "Dev", "2": 40000, "3": 1, "6": 1 },
      monthly_overrides: {},
      monthly_ym_overrides: {},
      monthly_forecasts: {},
      monthly_ym_forecasts: {},
      monthly_effective: {},
      monthly_ym_effective: {},
      custom_formulas: {},
      cell_notes: {},
    },
  ];
  f.tables.pulse_outgoing_items = [
    {
      ...f.tables.pulse_outgoing_items[0],
      id: makeSyntheticUuid(10501),
      section: "contractor",
      sheet_row_num: 13,
      name: "To Be Cleared",
      raw_scalars: { "0": "To Be Cleared", "4": 1 },
      monthly_amounts: {},
      monthly_ym_amounts: {},
      custom_formulas: {},
      cell_notes: {},
    },
    {
      id: makeSyntheticUuid(10502),
      client_id: f.clientId,
      client_name: f.clientName,
      section: "contractor",
      sort_order: 14,
      sheet_row_num: 14,
      name: "Historical Keeper",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      raw_scalars: { "0": "Historical Keeper", "4": 1 },
      monthly_amounts: { "7": 500 },
      monthly_ym_amounts: { "2023-01": 999, "2025-04": 500 },
      fy_totals: {},
      custom_formulas: {},
      cell_notes: {},
    },
  ];
  f.tables.pulse_nb_to_find[0].ym_manual_revenue_targets = { "2022-06": 1234 };

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat10.5") });

  // 1. C6: Row 115 or 120 must reject with 403 instead of saving invisible orphan rows
  await assert.rejects(
    () =>
      saveTableDataDirect({
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        cellWrites: [{ tabName: "Outgoings", minRow: 115, maxRow: 115, minColIdx: 0, maxColIdx: 0, values: [["Orphan"]] }],
      }),
    (err) => err?.statusCode === 403
  );
  await assert.rejects(
    () =>
      saveTableDataDirect({
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        cellWrites: [{ tabName: "Outgoings", minRow: 120, maxRow: 120, minColIdx: 6, maxColIdx: 6, values: [[100]] }],
      }),
    (err) => err?.statusCode === 403
  );

  // 2. C6 + H9 + H10 + M7 combined save
  const res = await saveTableDataDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    cellWrites: [
      // H9: Brand-new Salary row 5 with serial start date & percentage pension (and omitted fte/delivery -> defaults 1 / 0)
      { tabName: "Salaries", minRow: 5, maxRow: 5, minColIdx: 0, maxColIdx: 8, values: [["Alex New", "", "", "", "01/01/2026", "", "", "", "3%"]] },
      // H10: Completely clear existing Salary row 4
      { tabName: "Salaries", minRow: 4, maxRow: 4, minColIdx: 0, maxColIdx: 8, values: [["", "", "", "", "", "", "", "", ""]] },
      // H10: Monthly-only new Contractor row 15 (must keep Col E = 1)
      { tabName: "Outgoings", minRow: 15, maxRow: 15, minColIdx: 7, maxColIdx: 7, values: [[450]] },
      // H10: Monthly-only new Expense row 126 (must keep Col E = 0)
      { tabName: "Outgoings", minRow: 126, maxRow: 126, minColIdx: 7, maxColIdx: 7, values: [[200]] },
      // C6: Valid Dividend row 119
      { tabName: "Outgoings", minRow: 119, maxRow: 119, minColIdx: 7, maxColIdx: 7, values: [[1500]] },
      // M7: Update in-window month on row 14 (must preserve out-of-window "2023-01": 999)
      { tabName: "Outgoings", minRow: 14, maxRow: 14, minColIdx: 7, maxColIdx: 7, values: [[750]] },
      // H10: Completely clear existing Outgoings row 13
      { tabName: "Outgoings", minRow: 13, maxRow: 13, minColIdx: 0, maxColIdx: 5, values: [["", "", "", "", "", ""]] },
      // M7 + H9: NBtoFind!A12 "yes" -> "Yes", A21 "20%" -> "20%", preserve "2022-06": 1234
      { tabName: "NBtoFind", minRow: 12, maxRow: 12, minColIdx: 0, maxColIdx: 0, values: [["yes"]] },
      { tabName: "NBtoFind", minRow: 21, maxRow: 21, minColIdx: 0, maxColIdx: 0, values: [["20%"]] },
      { tabName: "NBtoFind", minRow: 3, maxRow: 3, minColIdx: 6, maxColIdx: 6, values: [[5000]] },
    ],
  });
  assert.equal(res.handled, true);
  assert.equal(res.success, true);

  const emps = supabase.__getRows("pulse_employees");
  assert.equal(emps.some((e) => e.sheet_row_num === 4), false, "H10: Cleared Salary row 4 deleted instead of phantom-resurrecting defaults");
  const newEmp = emps.find((e) => e.sheet_row_num === 5);
  assert.ok(newEmp);
  assert.equal(newEmp.sort_order, 1, "Salaries row 5 sort_order === rowNum - 4");
  assert.equal(newEmp.fte_salary, 0, "H9: fte_salary defaults to 0");
  assert.equal(newEmp.fte, 1, "H9: fte defaults to 1");
  assert.equal(newEmp.delivery_pct, 0, "H9: delivery_pct defaults to 0");
  assert.equal(newEmp.start_date, "1-Jan-26", "H9: serial date formatted as d-MMM-yy (never '46023')");
  assert.equal(newEmp.pension_pct, "3%", "H9: pension percentage preserves '%' instead of '0.03'");

  const outItems = supabase.__getRows("pulse_outgoing_items");
  assert.equal(outItems.some((o) => o.sheet_row_num === 13), false, "H10: Cleared Outgoings row 13 deleted instead of phantom-resurrecting defaults");
  const contr15 = outItems.find((o) => o.sheet_row_num === 15);
  assert.equal(contr15?.raw_scalars?.["4"], 1, "H10: Monthly-only new Contractor row preserves Col E = 1");
  const exp126 = outItems.find((o) => o.sheet_row_num === 126);
  assert.equal(exp126?.raw_scalars?.["4"], 0, "H10: Monthly-only new Expense row preserves Col E = 0");
  const div119 = outItems.find((o) => o.sheet_row_num === 119);
  assert.equal(div119?.section, "dividend", "C6: Row 119 saved under section 'dividend'");
  const hist14 = outItems.find((o) => o.sheet_row_num === 14);
  assert.equal(hist14?.monthly_ym_amounts?.["2023-01"], 999, "M7: Out-of-window historical Outgoings YYYY-MM key preserved");

  const nbAfter = supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbAfter.use_budget_for_targets, "Yes", "M7: NBtoFind!A12 normalized to 'Yes'");
  assert.equal(nbAfter.direct_costs_pct, "20%", "H9: NBtoFind!A21 preserves '%' formatting");
  assert.equal(nbAfter.ym_manual_revenue_targets?.["2022-06"], 1234, "M7: Out-of-window historical NBtoFind YYYY-MM key preserved");
});
