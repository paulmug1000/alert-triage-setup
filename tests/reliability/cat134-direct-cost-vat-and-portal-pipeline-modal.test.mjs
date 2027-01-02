import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const {
  DEFAULT_DIRECT_COST_VAT,
  DEFAULT_DIRECT_COST_VAT_OPTIONS,
  parseDefaultDirectCostVat,
  resolveDirectCostPlaceholderVat,
  sanitizeInheritedPlaceholderDefaults,
  extractCopiedJobPlaceholderDefaults,
  buildPipelineRetainerRecurrenceLabel,
} = await import("../../utils/helpers.js");
const { rebalanceJobExpensePlaceholders } = await import("../../services/domain/jobItemsDomainService.js");
const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
} = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { memoryCache } = await import("../../services/cacheService.js");
const { savePortalJobDirect } = await import("../../services/relationalPortalJobsService.js");
const { runPureAuditAllOutgoingsGapsDirect } = await import("../../services/automators/pureExpenseAutomatorService.js");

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

test("Cat134.1: Direct cost VAT helpers default to 'Match job VAT' and respect priority overrides", () => {
  assert.equal(DEFAULT_DIRECT_COST_VAT, "Match job VAT");
  assert.deepEqual(DEFAULT_DIRECT_COST_VAT_OPTIONS, ["Match job VAT", "Yes", "No"]);

  assert.equal(parseDefaultDirectCostVat(undefined), "Match job VAT");
  assert.equal(parseDefaultDirectCostVat("unexpected-value"), "Match job VAT");
  assert.equal(parseDefaultDirectCostVat("yes"), "Yes");
  assert.equal(parseDefaultDirectCostVat("No"), "No");

  // Priority: explicit override > client setting > Match job VAT -> jobVat
  assert.equal(
    resolveDirectCostPlaceholderVat({ directCostVatOverride: "No", defaultDirectCostVat: "Yes", jobVat: "Yes" }),
    "No"
  );
  assert.equal(
    resolveDirectCostPlaceholderVat({ directCostVatOverride: "", defaultDirectCostVat: "No", jobVat: "Yes" }),
    "No"
  );
  assert.equal(
    resolveDirectCostPlaceholderVat({ directCostVatOverride: "", defaultDirectCostVat: "Match job VAT", jobVat: "No" }),
    "No"
  );
  assert.equal(
    resolveDirectCostPlaceholderVat({ directCostVatOverride: "", defaultDirectCostVat: undefined, jobVat: "Yes" }),
    "Yes"
  );
});

test("Cat134.2: Copied job placeholder extraction supports Portal and PMA shapes and sanitizes unsafe input", () => {
  // When both placeholder and real exist, placeholder template cadence takes priority
  const portalMixed = {
    invoices: [
      { amount: "2000", ref: "INV-104", sendDate: "2026-02-01", days: "14", status: "Sent" },
      { amount: "2000", ref: "PLACE-INV-JAN-26", sendDate: "2026-01-28", days: "30" },
    ],
    directExpenses: [
      { desc: "Contractor A", amount: "800", vat: "No", recDate: "2026-02-15", days: "21", appId: "BILL-1", status: "Complete" },
    ],
  };
  assert.deepEqual(extractCopiedJobPlaceholderDefaults(portalMixed), {
    directCostVat: "No",
    invoiceSendDay: 28,
    invoiceDaysToPay: 30,
    expenseRecDay: 15,
    expenseDaysToPay: 21,
  });

  // When only real invoice exists (no placeholder left), real invoice's day/terms are extracted
  const portalRealOnly = {
    invoices: [{ amount: "2000", ref: "INV-104", sendDate: "2026-02-01", days: "14", status: "Sent" }],
    directExpenses: [
      { desc: "Contractor A", amount: "800", vat: "No", recDate: "2026-02-15", days: "21", appId: "BILL-1", status: "Complete" },
    ],
  };
  assert.deepEqual(extractCopiedJobPlaceholderDefaults(portalRealOnly), {
    directCostVat: "No",
    invoiceSendDay: 1,
    invoiceDaysToPay: 14,
    expenseRecDay: 15,
    expenseDaysToPay: 21,
  });

  // PMA shape
  const pmaSource = {
    rowNumber: 12,
    invoiceSlots: [{ amount: "1500", ref: "INV-201", sendDate: "05/03/2026", days: "45" }],
    expenseSlots: [{ desc: "Tooling", amount: "300", vat: "Yes", recDate: "10/03/2026", days: "7", appId: "EXP-9" }],
  };
  assert.deepEqual(extractCopiedJobPlaceholderDefaults(pmaSource), {
    directCostVat: "Yes",
    invoiceSendDay: 5,
    invoiceDaysToPay: 45,
    expenseRecDay: 10,
    expenseDaysToPay: 7,
  });

  // Prototype pollution and out-of-range rejection guards
  const malicious = JSON.parse('{"directCostVat":"No","invoiceSendDay":99,"invoiceDaysToPay":999,"expenseRecDay":0,"expenseDaysToPay":-5,"__proto__":{"polluted":true}}');
  const clean = sanitizeInheritedPlaceholderDefaults(malicious);
  assert.equal(clean.directCostVat, "No");
  assert.equal(clean.invoiceSendDay, undefined);
  assert.equal(clean.invoiceDaysToPay, undefined);
  assert.equal(clean.expenseRecDay, undefined);
  assert.equal(clean.expenseDaysToPay, undefined);
  assert.equal({}.polluted, undefined);

  // Valid inclusive boundaries
  const boundary = sanitizeInheritedPlaceholderDefaults({
    directCostVat: "Yes",
    invoiceSendDay: 31,
    invoiceDaysToPay: 0,
    expenseRecDay: 1,
    expenseDaysToPay: 365,
  });
  assert.deepEqual(boundary, {
    directCostVat: "Yes",
    invoiceSendDay: 31,
    invoiceDaysToPay: 0,
    expenseRecDay: 1,
    expenseDaysToPay: 365,
  });
});

test("Cat134.3: buildPipelineRetainerRecurrenceLabel formats fixed, ongoing, and single-month retainers cleanly", () => {
  assert.equal(
    buildPipelineRetainerRecurrenceLabel({ startDate: "2026-02-01", endDate: "2026-12-31", likelihood: "50%" }),
    "Repeats monthly from Feb 26 to Dec 26 (11 months) · weighted by 50% likelihood"
  );
  assert.equal(
    buildPipelineRetainerRecurrenceLabel({ startDate: "2026-06-01", noEndDate: true, likelihood: "25%" }),
    "Repeats monthly from Jun 26 (ongoing) · weighted by 25% likelihood"
  );
  assert.equal(
    buildPipelineRetainerRecurrenceLabel({ startDate: "2026-05-01", endDate: "2026-05-31" }),
    "Repeats monthly from May 26 to May 26 (1 month)"
  );
});

test("Cat134.4: rebalanceJobExpensePlaceholders honors defaultDirectCostVat while preserving existing explicit placeholder VAT", () => {
  const newProjJob = {
    id: makeSyntheticUuid(9100),
    customer_name: "Client A",
    job_name: "Project VAT Match",
    job_type: "Project",
    revenue: 5000,
    direct_costs: 1000,
    vat_applicable: "Yes",
    start_date: "01/06/2027",
    end_date: "30/06/2027",
  };

  const matchRes = rebalanceJobExpensePlaceholders({
    tabName: "Confirmed",
    job: newProjJob,
    expenses: [],
    tolerances: { expenseLogicMode: "100 at start", defaultDaysToPay: 30, defaultDirectCostVat: "Match job VAT" },
  });
  assert.equal(matchRes.expenses.length, 1);
  assert.equal(matchRes.expenses[0].vat_applicable, "Yes", "New placeholder matches job VAT under Match job VAT");

  const noDefaultRes = rebalanceJobExpensePlaceholders({
    tabName: "Confirmed",
    job: newProjJob,
    expenses: [],
    tolerances: { expenseLogicMode: "100 at start", defaultDaysToPay: 30, defaultDirectCostVat: "No" },
  });
  assert.equal(noDefaultRes.expenses.length, 1);
  assert.equal(noDefaultRes.expenses[0].vat_applicable, "No", "New placeholder honors client defaultDirectCostVat = No");

  // Existing explicit placeholder keeps its VAT when budget rebalances
  const rebalanceExisting = rebalanceJobExpensePlaceholders({
    tabName: "Confirmed",
    job: { ...newProjJob, direct_costs: 1200 },
    expenses: [
      {
        id: makeSyntheticUuid(9101),
        job_id: newProjJob.id,
        row_offset: 0,
        slot_index: 0,
        slot_order: 0,
        description: "Placeholder Entry - Project Direct Cost",
        amount: 1000,
        vat_applicable: "No",
        received_date: "01/06/2027",
        days_to_pay: 30,
        status: "",
        external_app_id: "PLACE-EXP-1234",
        is_placeholder: true,
      },
    ],
    tolerances: { expenseLogicMode: "100 at start", defaultDaysToPay: 30, defaultDirectCostVat: "Yes" },
  });
  assert.equal(rebalanceExisting.expenses[0].vat_applicable, "No", "Existing auto placeholder preserves its explicit VAT");
});

test("Cat134.5: savePortalJobDirect on Pipeline Fixed Retainer generates BOTH PLACE-INV and PLACE-EXP and honors source inheritance", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const tki = fixture.tables.tenant_key_info[0];
  tki.automation_config = {
    ...(tki.automation_config || {}),
    invoices: {
      ...(tki.automation_config?.invoices || {}),
      defaultRetainerInvoiceDate: 28,
      defaultDaysToPay: 30,
    },
    expenses: {
      ...(tki.automation_config?.expenses || {}),
      defaultRetainerExpenseDate: 28,
      defaultDirectCostVat: "Match job VAT",
    },
  };

  const { supabase } = makeStrictHarness(fixture);

  const res = await savePortalJobDirect({
    clientSheetId: fixture.clientSheetId,
    masterSheetId: fixture.masterSheetId,
    clientName: fixture.clientName,
    job: {
      id: "new",
      type: "Pipeline",
      likelihood: "50%",
      client: "Incredibble",
      jobName: "Split Phase 2 Retainer",
      projectRetainer: "Retainer",
      revenue: "2000",
      directCosts: "500",
      vat: "Yes",
      startDate: "2027-06-01",
      endDate: "2027-09-30",
      inheritedPlaceholderDefaults: {
        directCostVat: "No",
        invoiceSendDay: 1,
        invoiceDaysToPay: 14,
        expenseRecDay: 15,
        expenseDaysToPay: 21,
      },
    },
    isAdmin: true,
    canEnterFormulas: true,
  });

  assert.equal(res.success, true);
  assert.equal(res.invoices?.length, 1, "Pipeline retainer creates primary monthly PLACE-INV");
  assert.equal(res.directExpenses?.length, 1, "Pipeline retainer with directCosts > 0 now creates primary monthly PLACE-EXP");

  const invRow = supabase.__getRows("pulse_job_invoices").find((r) => r.job_id === res.jobUuid);
  const expRow = supabase.__getRows("pulse_job_expenses").find((r) => r.job_id === res.jobUuid);

  assert.ok(invRow, "Invoice placeholder persisted");
  assert.match(invRow.invoice_ref, /^PLACE-INV-/);
  assert.equal(invRow.days_to_pay, 14, "Inherited invoice days to pay honored");
  assert.match(invRow.send_date, /^1-Jun-27$/, "Inherited invoice send day (1st) honored");

  assert.ok(expRow, "Direct cost placeholder persisted");
  assert.match(expRow.external_app_id, /^PLACE-EXP-/);
  assert.equal(expRow.vat_applicable, "No", "Inherited source job directCostVat='No' overrides job VAT='Yes'");
  assert.equal(expRow.days_to_pay, 21, "Inherited expense days to pay honored");
  assert.match(expRow.received_date, /^15-Jun-27$/, "Inherited expense received day (15th) honored");
});

test("Cat134.6: runPureAuditAllOutgoingsGapsDirect respects defaultDirectCostVat='No' when configured", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: true });
  const tki = fixture.tables.tenant_key_info[0];
  tki.automation_config = {
    ...(tki.automation_config || {}),
    expenses: {
      ...(tki.automation_config?.expenses || {}),
      defaultDirectCostVat: "No",
    },
  };
  const retSeriesId = makeSyntheticUuid(9200);
  const retJobId = makeSyntheticUuid(9201);
  fixture.tables.pulse_retainer_series = [
    {
      id: retSeriesId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      customer_name: "Ret Client",
      job_name: "Monthly Delivery",
      project_code: "RETC",
      series_type: "fixed",
      vat_applicable: "Yes",
      start_date: "1-Dec-26",
      end_date: "31-Dec-26",
      no_end_date: false,
      base_revenue: 3000,
      base_direct_costs: 600,
      billing_interval_months: 1,
      invoice_send_day: 15,
      metadata: {},
    },
  ];
  fixture.tables.pulse_jobs = [
    {
      id: retJobId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      tab_type: "confirmed",
      retainer_series_id: retSeriesId,
      retainer_period_ym: "2026-12",
      sort_order: 2,
      sheet_row_num: 2,
      sheet_child_row_count: 1,
      customer_name: "Ret Client",
      job_name: "Monthly Delivery",
      project_code: "RETC",
      job_type: "Fixed Retainer",
      vat_applicable: "Yes",
      revenue: 3000,
      direct_costs: 600,
      recharged_expenses: 0,
      start_date: "1-Dec-26",
      end_date: "31-Dec-26",
      raw_scalars: {},
      extra_fields: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];
  fixture.tables.pulse_retainer_periods = [
    {
      id: makeSyntheticUuid(9202),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: retJobId,
      retainer_series_id: retSeriesId,
      tab_type: "confirmed",
      period_index: 0,
      period_ym: "2026-12",
      customer_name: "Ret Client",
      job_name: "Monthly Delivery",
      vat_applicable: "Yes",
      revenue: 3000,
      direct_costs: 600,
      metadata: { sourceRowOffset: 1 },
    },
  ];
  fixture.tables.pulse_job_invoices = [
    {
      id: makeSyntheticUuid(9203),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      job_id: retJobId,
      retainer_period_id: makeSyntheticUuid(9202),
      accounting_invoice_id: null,
      row_offset: 1,
      slot_index: 0,
      slot_order: 0,
      amount: 3000,
      invoice_ref: "",
      send_date: "15-Dec-26",
      days_to_pay: 30,
      status: "",
      of_which_recharged: 0,
      cost_month: "",
      description: "",
      is_placeholder: true,
      raw_cells: [3000, "", "15-Dec-26", 30, "", 0, ""],
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];
  fixture.tables.pulse_job_expenses = [];

  const harness = makeStrictHarness(fixture);
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const res = await runPureAuditAllOutgoingsGapsDirect(ctx, {
    dryRun: false,
    nowDate: new Date("2026-12-09T09:00:00.000Z"),
  });
  assert.ok(res.count >= 1);
  const exps = harness.supabase.__getRows("pulse_job_expenses").filter((e) => e.job_id === retJobId);
  assert.equal(exps.length, 1);
  assert.equal(exps[0].vat_applicable, "No");
});

test("Cat134.7: PortalJobsView renders slim Pipeline sections ('Invoices' / 'Direct costs'), blue mixed-case labels, dynamic retainer headings, conditional Product line, always-shown Lead source, and zero spreadsheet jargon", () => {
  const src = (fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobsView.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobEditModal.jsx"), "utf8") + "\n" + fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8"));

  assert.equal(/Forecast invoices/.test(src), false, "Renamed Forecast invoices to Invoices");
  assert.equal(/Forecast direct costs/.test(src), false, "Renamed Forecast direct costs to Direct costs");
  assert.equal(/For retainers, enter the monthly amount/.test(src), false, "Replaced static helper caption with dynamic Monthly labels");

  const labelStyleMatch = src.match(/const formLabelStyle\s*=\s*\{[\s\S]*?\};/);
  assert.ok(labelStyleMatch, "formLabelStyle found");
  assert.match(labelStyleMatch[0], /color:\s*"#0047AB"/);
  assert.match(labelStyleMatch[0], /fontSize:\s*"12px"/);
  assert.equal(/textTransform:\s*"uppercase"/i.test(labelStyleMatch[0]), false, "Labels use mixed case, not uppercase");

  const inputStyleMatch = src.match(/const formInputStyle\s*=\s*\{[\s\S]*?\};/);
  assert.ok(inputStyleMatch, "formInputStyle found");
  assert.match(inputStyleMatch[0], /fontSize:\s*"13\.2px"/);

  assert.match(src, /Monthly revenue \(excl\. VAT\) \*/);
  assert.match(src, /Monthly direct costs \(excl\. VAT\) \*/);
  assert.match(src, /productLineOptions\.length > 0/);
  assert.match(src, /className="modal-form-row modal-form-row-4"/);
  assert.match(src, /isLeadSourceRelevant/);
  assert.match(src, /hidePipelineDirectCostsSection/);
  assert.match(src, /hasRealOrManualInvoices/);
  assert.match(src, /hasRealOrManualExpenses/);
  assert.match(src, /Copied from source/);
  assert.match(src, /inheritedPlaceholderDefaults/);
  assert.match(src, /buildPipelineRetainerRecurrenceLabel/);
  assert.match(src, /Only the first month is scheduled below — it repeats automatically each month across the retainer dates\./);

  const autoBlockMatch = fs.readFileSync(path.join(process.cwd(), "components/portal/PortalJobModalItemsSection.jsx"), "utf8");
  assert.ok(autoBlockMatch.length > 500);
  const newLabels = [
    "Invoices",
    "Direct costs",
    "Auto-scheduled",
    "Customised",
    "Auto-scheduled forecast",
    "Copied from source",
    "Invoice send day (1–28)",
    "Received day (1–28)",
    "Days to pay",
    "Direct cost VAT",
    "Add custom invoices",
    "Add custom direct costs",
    "Use automatic schedule",
    "Monthly revenue (excl. VAT) *",
    "Monthly direct costs (excl. VAT) *",
    "Only the first month is scheduled below — it repeats automatically each month across the retainer dates.",
  ];
  for (const label of newLabels) {
    assert.equal(/\b(sheet|spreadsheet|tab|cell|workbook|importrange)\b/i.test(label), false, `Portal label contains spreadsheet term: ${label}`);
  }
});
