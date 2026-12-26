import {
  resetOfflineHarness,
  createMockReqRes,
} from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  makeSyntheticUuid,
  makeClientRowRecord,
  makeConfirmedHeaders,
  makePopulatedJobRow,
} from "./fixtures/format-v2-snapshots.mjs";

const {
  evaluateVariableRetainerConversionEligibility,
  parseVariableRetainerTag,
} = await import("../../utils/helpers.js");
const {
  convertJobToVariableRetainerDirect,
} = await import("../../services/relationalRetainersService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");
const { getCanonicalAcSheetId } = await import("../../services/userPermissions.js");
const { wrapSheetId } = await import("../../services/sheetTokenService.js");
const {
  handleConvertJobToVariableRetainer,
} = await import("../../services/retainers.js");
const portalSaveJobHandler = (await import("../../pages/api/portal/save-job.js")).default;

function seedAcBook(clientName, clientSheetId, masterSheetId) {
  globalThis.__pulseOfflineSheets.__setBook(getCanonicalAcSheetId(), {
    tabs: {
      AutoUpdates: {
        values: [
          ["Client", "", "", "", "", "", "", "", "", "Recon", "", "Client", "Master"],
          [clientName, "", "", "", "", "", "", "", "", "", "", clientSheetId, masterSheetId],
        ],
      },
    },
  });
}

function makeMasterBook(clientName) {
  const ki = Array.from({ length: 40 }, () => new Array(30).fill(""));
  ki[27][23] = clientName;
  return {
    tabs: {
      KeyInfo: { sheetId: 2, values: ki, formulas: ki, rowCount: 40, colCount: 30 },
    },
  };
}

test("evaluateVariableRetainerConversionEligibility enforces single-month actuals limit, part-paid grouping, and security/CRM guards", () => {
  // 1. 0 actuals (only placeholders) -> eligible
  const emptyRes = evaluateVariableRetainerConversionEligibility({
    invoices: [{ amount: 1000, ref: "PLACE-INV-1", sendDate: "15-Mar-2026", status: "" }],
    expenses: [{ desc: "Placeholder - Direct cost", amount: 200, recDate: "15-Mar-2026", appId: "PLACE-EXP-1", status: "" }],
  });
  assert.equal(emptyRes.eligible, true);
  assert.equal(emptyRes.realInvoiceCount, 0);
  assert.equal(emptyRes.realExpenseCount, 0);
  assert.equal(emptyRes.actualMonthYm, null);

  // 2. 1 month with multiple invoices + expenses (ignoring future placeholders) -> eligible
  const oneMonthRes = evaluateVariableRetainerConversionEligibility({
    invoices: [
      { amount: 500, ref: "INV-101", sendDate: "05-Mar-2026", status: "Sent" },
      { amount: 750, ref: "INV-102", sendDate: "28-Mar-2026", status: "Paid" },
      { amount: 1250, ref: "PLACE-INV-99", sendDate: "28-Apr-2026", status: "" },
    ],
    expenses: [
      { desc: "Design freelancer", amount: 300, recDate: "12-Mar-2026", appId: "EXP-1", status: "Received" },
      { desc: "Placeholder - Direct cost", amount: 300, recDate: "28-May-2026", appId: "PLACE-EXP-99", status: "" },
    ],
  });
  assert.equal(oneMonthRes.eligible, true);
  assert.equal(oneMonthRes.realInvoiceCount, 2);
  assert.equal(oneMonthRes.realExpenseCount, 1);
  assert.equal(oneMonthRes.actualMonthYm, "2026-03");
  assert.equal(oneMonthRes.actualMonthLabel, "Mar 2026");

  // 3. Part-paid companion tranches sharing ref across two dates count as ONE month
  const partPaidRes = evaluateVariableRetainerConversionEligibility({
    invoices: [
      { amount: 600, ref: "INV-PP-1", sendDate: "10-Mar-2026", status: "Part-paid (received)" },
      { amount: 400, ref: "INV-PP-1", sendDate: "15-Apr-2026", status: "Part-paid (balance)" },
    ],
    expenses: [
      { desc: "Print", amount: 150, recDate: "20-Mar-2026", appId: "EXP-PP-1", status: "Paid" },
    ],
  });
  assert.equal(partPaidRes.eligible, true);
  assert.equal(partPaidRes.realInvoiceCount, 1);
  assert.equal(partPaidRes.actualMonthYm, "2026-03");

  // 4. 2 distinct months across invoices -> rejected
  const twoInvMonths = evaluateVariableRetainerConversionEligibility({
    invoices: [
      { amount: 1000, ref: "INV-201", sendDate: "28-Mar-2026", status: "Sent" },
      { amount: 1000, ref: "INV-202", sendDate: "28-Apr-2026", status: "Sent" },
    ],
  });
  assert.equal(twoInvMonths.eligible, false);
  assert.equal(twoInvMonths.code, "MULTIPLE_MONTHS");

  // 5. 1 invoice month + different expense month -> rejected
  const splitInvExpMonths = evaluateVariableRetainerConversionEligibility({
    invoices: [{ amount: 1000, ref: "INV-301", sendDate: "28-Mar-2026", status: "Sent" }],
    expenses: [{ desc: "Bill", amount: 250, recDate: "05-Apr-2026", appId: "EXP-301", status: "Paid" }],
  });
  assert.equal(splitInvExpMonths.eligible, false);
  assert.equal(splitInvExpMonths.code, "MULTIPLE_MONTHS");

  // 6. Guards: CRM, External sheet links (non-admin sanitized), Pipeline copiedToConf, already variable, read-only
  assert.equal(evaluateVariableRetainerConversionEligibility({ isReadOnly: true }).code, "READ_ONLY");
  assert.equal(evaluateVariableRetainerConversionEligibility({ isVariableRetainer: true }).code, "ALREADY_VARIABLE");
  assert.equal(evaluateVariableRetainerConversionEligibility({ isCrmDeal: true }).code, "CRM_SYNCED");
  assert.equal(evaluateVariableRetainerConversionEligibility({ isPipeline: true, copiedToConf: "Yes" }).code, "ALREADY_CONFIRMED");

  const extNonAdmin = evaluateVariableRetainerConversionEligibility({ hasExternalSheetLinks: true, isAdmin: false });
  assert.equal(extNonAdmin.eligible, false);
  assert.equal(extNonAdmin.code, "EXTERNAL_LINKS");
  assert.ok(!/sheet|google/i.test(extNonAdmin.reason), `Non-admin message must not contain sheet terms: ${extNonAdmin.reason}`);
});

test("convertJobToVariableRetainerDirect: Confirmed Project (0 actuals) & Fixed Retainer (4 invoices + 2 expenses in Mar 2026) & 2-month rejection", async () => {
  const clientName = "Direct Convert Client";
  const clientId = makeSyntheticUuid(9101);
  const clientSheetId = "sheet-direct-conv-client";
  const masterSheetId = "sheet-direct-conv-master";
  const projJobId = makeSyntheticUuid(9201);
  const fixedJobId = makeSyntheticUuid(9202);
  const fixedSeriesId = makeSyntheticUuid(9203);
  const multiMonthJobId = makeSyntheticUuid(9204);
  const projNoteId = makeSyntheticUuid(9205);

  const headers = makeConfirmedHeaders(107);
  const projRow = makePopulatedJobRow(3, { client: "Alpha Ltd", jobName: "Website Retainer", revenue: 3000, colCount: 107 });
  const fixedRow = makePopulatedJobRow(4, { client: "Beta Ltd", jobName: "Design Retainer", revenue: 2000, isRetainer: true, colCount: 107 });
  const multiRow = makePopulatedJobRow(5, { client: "Gamma Ltd", jobName: "Multi Month Retainer", revenue: 1500, isRetainer: true, colCount: 107 });

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { jobs_write_mode: "relational_direct", jobs_mode: "relational", jobs_read_mode: "relational", sheet_bridge_mode: "shadow" },
        }),
      ],
      tenant_key_info: [{ client_id: clientId, client_name: clientName, fy_start_date: "2025-04-01" }],
      pulse_retainer_series: [
        {
          id: fixedSeriesId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          series_type: "fixed",
          series_key: "fr::r4::beta ltd::design retainer",
          customer_name: "Beta Ltd",
          series_name: "Design Retainer",
        },
      ],
      pulse_jobs: [
        {
          id: projJobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 3,
          sheet_child_row_count: 0,
          customer_name: "Alpha Ltd",
          job_name: "Website Retainer",
          project_code: "ALP-01",
          revenue: 3000,
          direct_costs: 400,
          vat_applicable: "Yes",
          job_type: "Project",
          start_date: "1-Mar-2026",
          end_date: "31-May-2026",
          date_confirmed: "15-Feb-2026",
          status: "Confirmed",
          raw_scalars: { "0": "Alpha Ltd", "1": "Website Retainer", "2": "ALP-01", "3": "15-Feb-2026", "32": "3000", "33": "400", "34": "Yes", "35": "Project", "37": "1-Mar-2026", "38": "31-May-2026" },
        },
        {
          id: fixedJobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 4,
          sheet_child_row_count: 2,
          retainer_series_id: fixedSeriesId,
          customer_name: "Beta Ltd",
          job_name: "Design Retainer",
          project_code: "BET-01",
          revenue: 2000,
          direct_costs: 500,
          vat_applicable: "Yes",
          job_type: "Retainer",
          start_date: "1-Feb-2026",
          end_date: "31-Dec-2050",
          no_end_date: true,
          date_confirmed: "20-Jan-2026",
          status: "Confirmed",
          raw_scalars: { "0": "Beta Ltd", "1": "Design Retainer", "2": "BET-01", "3": "20-Jan-2026", "32": "2000", "33": "500", "34": "Yes", "35": "Retainer", "37": "1-Feb-2026", "38": "31-Dec-2050" },
        },
        {
          id: multiMonthJobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 8,
          sheet_child_row_count: 1,
          customer_name: "Gamma Ltd",
          job_name: "Multi Month Retainer",
          revenue: 1500,
          direct_costs: 0,
          vat_applicable: "Yes",
          job_type: "Retainer",
          start_date: "1-Feb-2026",
          end_date: "31-Dec-2050",
          no_end_date: true,
          status: "Confirmed",
          raw_scalars: { "0": "Gamma Ltd", "1": "Multi Month Retainer", "32": "1500", "34": "Yes", "35": "Retainer", "37": "1-Feb-2026", "38": "31-Dec-2050" },
        },
      ],
      pulse_job_invoices: [
        // 4 real invoices in Mar 2026 + 1 future placeholder in Apr 2026 on fixedJobId
        { id: makeSyntheticUuid(9301), client_id: clientId, job_id: fixedJobId, row_offset: 1, slot_index: 0, slot_order: 0, amount: 700, invoice_ref: "INV-B1", send_date: "05-Mar-2026", days_to_pay: 30, status: "Sent", is_placeholder: false },
        { id: makeSyntheticUuid(9302), client_id: clientId, job_id: fixedJobId, row_offset: 1, slot_index: 1, slot_order: 1, amount: 600, invoice_ref: "INV-B2", send_date: "12-Mar-2026", days_to_pay: 30, status: "Paid", is_placeholder: false },
        { id: makeSyntheticUuid(9303), client_id: clientId, job_id: fixedJobId, row_offset: 1, slot_index: 2, slot_order: 2, amount: 500, invoice_ref: "INV-B3", send_date: "20-Mar-2026", days_to_pay: 30, status: "Sent", is_placeholder: false },
        { id: makeSyntheticUuid(9304), client_id: clientId, job_id: fixedJobId, row_offset: 1, slot_index: 3, slot_order: 3, amount: 400, invoice_ref: "INV-B4", send_date: "28-Mar-2026", days_to_pay: 30, status: "Sent", is_placeholder: false },
        { id: makeSyntheticUuid(9305), client_id: clientId, job_id: fixedJobId, row_offset: 2, slot_index: 0, slot_order: 4, amount: 2000, invoice_ref: "PLACE-INV-APR", send_date: "28-Apr-2026", days_to_pay: 30, status: "", is_placeholder: true },
        // Multi-month real invoices on multiMonthJobId
        { id: makeSyntheticUuid(9311), client_id: clientId, job_id: multiMonthJobId, row_offset: 1, slot_index: 0, slot_order: 0, amount: 1500, invoice_ref: "INV-G1", send_date: "28-Feb-2026", days_to_pay: 30, status: "Paid", is_placeholder: false },
        { id: makeSyntheticUuid(9312), client_id: clientId, job_id: multiMonthJobId, row_offset: 2, slot_index: 0, slot_order: 1, amount: 1500, invoice_ref: "INV-G2", send_date: "28-Mar-2026", days_to_pay: 30, status: "Sent", is_placeholder: false },
      ],
      pulse_job_expenses: [
        { id: makeSyntheticUuid(9401), client_id: clientId, job_id: fixedJobId, row_offset: 1, slot_index: 0, slot_order: 0, description: "Stock photos", amount: 120, vat_applicable: "Yes", received_date: "10-Mar-2026", days_to_pay: 30, status: "Paid", external_app_id: "EXP-B1", is_placeholder: false },
        { id: makeSyntheticUuid(9402), client_id: clientId, job_id: fixedJobId, row_offset: 1, slot_index: 1, slot_order: 1, description: "Fonts", amount: 80, vat_applicable: "Yes", received_date: "18-Mar-2026", days_to_pay: 30, status: "Received", external_app_id: "EXP-B2", is_placeholder: false },
      ],
      pulse_notes: [
        {
          id: projNoteId,
          client_id: clientId,
          client_name: clientName,
          job_id: projJobId,
          entity_type: "job",
          entity_key: "confirmed|alpha ltd|website retainer|alp-01",
          entity_label: "Alpha Ltd — Website Retainer",
          note_text: "Keep this note",
          deleted_at: null,
        },
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          row_count: 15,
          col_count: 107,
          base_values_grid: [headers, new Array(107).fill(""), projRow.vals, fixedRow.vals, multiRow.vals],
          formulas_blueprint: [],
          notes_meta: {},
          blueprint_format_version: 2,
          updated_at: "2026-02-01T00:00:00.000Z",
        },
      ],
    },
    sheetsBooks: {
      [clientSheetId]: { tabs: { Confirmed: { sheetId: 1, values: [headers], formulas: [headers], rowCount: 30, colCount: 107 } } },
      [masterSheetId]: makeMasterBook(clientName),
    },
  });
  seedAcBook(clientName, clientSheetId, masterSheetId);
  invalidateMasterEngineCache();

  // A. Convert Confirmed Project (0 actuals) -> 3 months (Mar..May 2026)
  const projConv = await convertJobToVariableRetainerDirect({
    clientSheetId,
    masterSheetId,
    clientName,
    tabName: "Confirmed",
    jobUuid: projJobId,
    baseRevenue: 1000,
    baseDirectCosts: 150,
    startDate: "1-Mar-2026",
    endDate: "31-May-2026",
    invoiceSendDay: 25,
  });
  assert.equal(projConv.handled, true);
  assert.equal(projConv.success, true);
  assert.equal(projConv.monthCount, 3);
  const allJobsAfterProj = supabase.__getRows("pulse_jobs");
  assert.equal(allJobsAfterProj.some((j) => j.id === projJobId), false, "Old Confirmed Project job removed");
  const newAlphaJobs = allJobsAfterProj.filter((j) => j.customer_name === "Alpha Ltd");
  assert.equal(newAlphaJobs.length, 3);
  assert.ok(parseVariableRetainerTag(newAlphaJobs[0].uneven_split)?.sendDay === 25);
  const migratedNote = supabase.__getRows("pulse_notes").find((n) => n.id === projNoteId);
  assert.ok(migratedNote && migratedNote.job_id !== projJobId, "Job note migrated to new series job_id");

  // B. Convert Confirmed Fixed Retainer with 4 real invoices + 2 real expenses in Mar 2026
  const fixedConv = await convertJobToVariableRetainerDirect({
    clientSheetId,
    masterSheetId,
    clientName,
    tabName: "Confirmed",
    jobUuid: fixedJobId,
    baseRevenue: 2000,
    baseDirectCosts: 500,
    startDate: "1-Feb-2026",
    noEndDate: true,
    invoiceSendDay: 28,
  });
  assert.equal(fixedConv.handled, true);
  assert.equal(fixedConv.success, true);
  assert.equal(fixedConv.preservedInvoiceCount, 4);
  assert.equal(fixedConv.preservedExpenseCount, 2);
  assert.equal(fixedConv.preservedMonthLabel, "Mar 2026");

  const jobsAfterFixed = supabase.__getRows("pulse_jobs");
  assert.equal(jobsAfterFixed.some((j) => j.id === fixedJobId), false, "Old fixed retainer deleted");
  assert.equal(
    supabase.__getRows("pulse_retainer_series").some((s) => s.id === fixedSeriesId),
    false,
    "Orphan fixed retainer series cleaned up"
  );

  const betaJobs = jobsAfterFixed.filter((j) => j.customer_name === "Beta Ltd");
  const febBeta = betaJobs.find((j) => j.retainer_period_ym === "2026-02");
  const marBeta = betaJobs.find((j) => j.retainer_period_ym === "2026-03");
  assert.ok(febBeta && marBeta, "Both Feb and Mar variable retainer rows exist");
  assert.equal(febBeta.revenue, 2000, "Feb 2026 keeps base revenue");
  assert.equal(marBeta.revenue, 2200, "Mar 2026 revenue updated to sum of 4 real invoices (700+600+500+400=2200)");
  assert.equal(marBeta.sheet_child_row_count, 1, "Mar 2026 allocates 1 overflow row for 4th invoice");
  const marTag = parseVariableRetainerTag(marBeta.uneven_split);
  assert.equal(marTag?.overrideRev, true, "Mar 2026 tag marks overrideRev=true");
  assert.equal(marTag?.overrideDc, false, "Mar 2026 directCosts matches base 500 so overrideDc=false");

  const marInvs = supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === marBeta.id);
  assert.equal(marInvs.length, 4);
  assert.equal(marInvs.some((i) => i.row_offset === 1 && i.slot_index === 0 && i.invoice_ref === "INV-B4"), true, "4th invoice written to row_offset 1 slot 0");

  const marExps = supabase.__getRows("pulse_job_expenses").filter((e) => e.job_id === marBeta.id);
  assert.equal(marExps.length, 3, "2 real expenses + 1 balancing direct cost placeholder");
  const balPlaceholder = marExps.find((e) => e.is_placeholder);
  assert.equal(balPlaceholder?.amount, 300, "Balancing direct-cost placeholder covers 500 - (120 + 80) = 300");

  // C. Reject Confirmed job with 2 months of real invoices
  const multiConv = await convertJobToVariableRetainerDirect({
    clientSheetId,
    masterSheetId,
    clientName,
    tabName: "Confirmed",
    jobUuid: multiMonthJobId,
    baseRevenue: 1500,
    baseDirectCosts: 0,
    startDate: "1-Feb-2026",
    noEndDate: true,
  });
  assert.equal(multiConv.handled, true);
  assert.equal(multiConv.success, false);
  assert.equal(multiConv.statusCode, 400);
  assert.equal(multiConv.code, "MULTIPLE_MONTHS");
  assert.ok(supabase.__getRows("pulse_jobs").some((j) => j.id === multiMonthJobId), "Rejected job remains untouched");
});

test("convertJobToVariableRetainerDirect: Pipeline Project converts in-place & duplicate Confirmed series name rejected", async () => {
  const clientName = "Pipeline Direct Client";
  const clientId = makeSyntheticUuid(9501);
  const clientSheetId = "sheet-pipe-direct-client";
  const masterSheetId = "sheet-pipe-direct-master";
  const pipeJobId = makeSyntheticUuid(9601);
  const existingVarJobId = makeSyntheticUuid(9602);
  const dupCandidateId = makeSyntheticUuid(9603);

  const headers = makeConfirmedHeaders(108);
  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
          modes: { jobs_write_mode: "relational_direct", jobs_mode: "relational", jobs_read_mode: "relational", sheet_bridge_mode: "shadow" },
        }),
      ],
      tenant_key_info: [{ client_id: clientId, client_name: clientName, fy_start_date: "2025-04-01" }],
      pulse_jobs: [
        {
          id: pipeJobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "pipeline",
          sheet_row_num: 3,
          sheet_child_row_count: 0,
          customer_name: "Delta Co",
          job_name: "SEO Ongoing",
          revenue: 4500,
          direct_costs: 300,
          vat_applicable: "Yes",
          job_type: "Project",
          start_date: "1-May-2026",
          end_date: "31-Jul-2026",
          likelihood_pct: 0.75,
          uneven_split: "[Split] May-26:1500 | Jun-26:1500 | Jul-26:1500",
          status: "Pipeline",
          raw_scalars: { "0": "Delta Co", "1": "SEO Ongoing", "30": "[Split] ...", "32": "4500", "33": "300", "34": "Yes", "35": "Project", "37": "1-May-2026", "38": "31-Jul-2026", "39": 0.75 },
        },
        {
          id: existingVarJobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 3,
          customer_name: "Echo Co",
          job_name: "Existing Series - Mar 2026",
          job_type: "Retainer",
          uneven_split: "[VarRetainer] Existing Series | baseRev:1200 | baseDC:0 | end:31-Dec-2050 | day:28",
          start_date: "1-Mar-2026",
          end_date: "31-Mar-2026",
          status: "Confirmed",
          raw_scalars: { "0": "Echo Co", "1": "Existing Series - Mar 2026", "30": "[VarRetainer] Existing Series | baseRev:1200 | baseDC:0 | end:31-Dec-2050 | day:28", "32": "1200", "34": "Yes", "35": "Retainer", "37": "1-Mar-2026", "38": "31-Mar-2026" },
        },
        {
          id: dupCandidateId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 4,
          customer_name: "Echo Co",
          job_name: "Existing Series",
          job_type: "Project",
          revenue: 1200,
          start_date: "1-Apr-2026",
          end_date: "30-Apr-2026",
          status: "Confirmed",
          raw_scalars: { "0": "Echo Co", "1": "Existing Series", "32": "1200", "34": "Yes", "35": "Project", "37": "1-Apr-2026", "38": "30-Apr-2026" },
        },
      ],
      pulse_job_invoices: [
        { id: makeSyntheticUuid(9611), client_id: clientId, job_id: pipeJobId, row_offset: 0, slot_index: 0, slot_order: 0, amount: 4500, invoice_ref: "PLACE-INV-OLD", send_date: "28-May-2026", days_to_pay: 30, status: "", is_placeholder: true },
      ],
      pulse_client_tab_blueprints: [
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Pipeline",
          row_count: 10,
          col_count: 108,
          base_values_grid: [headers, new Array(108).fill("")],
          formulas_blueprint: [],
          notes_meta: {},
          blueprint_format_version: 2,
          updated_at: "2026-02-01T00:00:00.000Z",
        },
        {
          client_id: clientId,
          client_name: clientName,
          tab_name: "Confirmed",
          row_count: 10,
          col_count: 107,
          base_values_grid: [headers, new Array(107).fill("")],
          formulas_blueprint: [],
          notes_meta: {},
          blueprint_format_version: 2,
          updated_at: "2026-02-01T00:00:00.000Z",
        },
      ],
    },
    sheetsBooks: {
      [clientSheetId]: {
        tabs: {
          Pipeline: { sheetId: 1, values: [headers], formulas: [headers], rowCount: 30, colCount: 108 },
          Confirmed: { sheetId: 2, values: [headers], formulas: [headers], rowCount: 30, colCount: 107 },
        },
      },
      [masterSheetId]: makeMasterBook(clientName),
    },
  });
  seedAcBook(clientName, clientSheetId, masterSheetId);
  invalidateMasterEngineCache();

  // Pipeline in-place conversion
  const pipeRes = await convertJobToVariableRetainerDirect({
    clientSheetId,
    masterSheetId,
    clientName,
    tabName: "Pipeline",
    jobUuid: pipeJobId,
    baseRevenue: 1500,
    baseDirectCosts: 300,
    startDate: "1-May-2026",
    noEndDate: true,
    invoiceSendDay: 20,
  });
  assert.equal(pipeRes.handled, true);
  assert.equal(pipeRes.success, true);
  assert.equal(pipeRes.tabName, "Pipeline");
  const updatedPipe = supabase.__getRows("pulse_jobs").find((j) => j.id === pipeJobId);
  assert.equal(updatedPipe?.job_type, "Retainer");
  const pipeTag = parseVariableRetainerTag(updatedPipe?.uneven_split);
  assert.ok(pipeTag, "Pipeline job carries [VarRetainer] tag");
  assert.equal(pipeTag.baseRev, 1500);
  assert.equal(pipeTag.sendDay, 20);
  assert.equal(pipeTag.noEndDate, true);

  // Duplicate Confirmed series name collision rejected
  const dupRes = await convertJobToVariableRetainerDirect({
    clientSheetId,
    masterSheetId,
    clientName,
    tabName: "Confirmed",
    jobUuid: dupCandidateId,
    baseRevenue: 1200,
    baseDirectCosts: 0,
    startDate: "1-Apr-2026",
    endDate: "30-Apr-2026",
  });
  assert.equal(dupRes.handled, true);
  assert.equal(dupRes.success, false);
  assert.equal(dupRes.statusCode, 400);
  assert.ok(/already exists/i.test(dupRes.error));
});

test("Pure-relational conversion API routes (/api/triage & /api/portal/save-job): Confirmed overflow, 2-month rejection, Pipeline conversion, and security checks", async () => {
  const clientName = "Relational Convert Client";
  const clientId = makeSyntheticUuid(9701);
  const clientSheetId = "sheet-rel-conv-client";
  const masterSheetId = "sheet-rel-conv-master";
  const confOverflowJobId = makeSyntheticUuid(9711);
  const twoMonthJobId = makeSyntheticUuid(9712);
  const pipeJobId = makeSyntheticUuid(9713);

  const adminUser = {
    email: "admin@example.test",
    name: "Admin Test",
    role: "Admin",
    isAdmin: true,
    isReadOnly: false,
    assignedClients: "*",
    _liveVerifiedAt: Date.now(),
  };
  const portalUser = {
    email: "client@example.test",
    name: "Client User",
    role: "ClientUser",
    isAdmin: false,
    isReadOnly: false,
    assignedClients: [clientName],
    _liveVerifiedAt: Date.now(),
  };
  const readOnlyUser = {
    email: "readonly@example.test",
    name: "Read Only",
    role: "ClientUser",
    isAdmin: false,
    isReadOnly: true,
    assignedClients: [clientName],
    _liveVerifiedAt: Date.now(),
  };

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId,
          masterSheetId,
        }),
      ],
      tenant_key_info: [{ client_id: clientId, client_name: clientName, fy_start_date: "2025-04-01" }],
      users: [
        { email: "admin@example.test", full_name: "Admin Test", role: "Admin", status: "Active", assigned_clients: ["*"] },
        { email: "client@example.test", full_name: "Client User", role: "ClientUser", status: "Active", assigned_clients: [clientName] },
        { email: "readonly@example.test", full_name: "Read Only", role: "ClientUser", status: "Active", assigned_clients: [clientName] },
      ],
      pulse_jobs: [
        {
          id: confOverflowJobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 3,
          sheet_child_row_count: 1,
          customer_name: "Legacy Co",
          job_name: "Flex Work",
          revenue: 1600,
          direct_costs: 0,
          vat_applicable: "Yes",
          job_type: "Project",
          start_date: "1-Mar-2026",
          end_date: "30-Apr-2026",
          status: "Confirmed",
        },
        {
          id: twoMonthJobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "confirmed",
          sheet_row_num: 6,
          sheet_child_row_count: 0,
          customer_name: "Two Month Co",
          job_name: "Blocked Job",
          revenue: 1000,
          direct_costs: 0,
          vat_applicable: "Yes",
          job_type: "Project",
          start_date: "1-Mar-2026",
          end_date: "30-Apr-2026",
          status: "Confirmed",
        },
        {
          id: pipeJobId,
          client_id: clientId,
          client_name: clientName,
          tab_type: "pipeline",
          sheet_row_num: 3,
          sheet_child_row_count: 0,
          customer_name: "Pipe Legacy Co",
          job_name: "Pipeline Ret",
          revenue: 1200,
          direct_costs: 0,
          vat_applicable: "Yes",
          job_type: "Project",
          start_date: "1-Jun-2026",
          end_date: "31-Aug-2026",
          likelihood_pct: 0.5,
          status: "Pipeline",
        },
      ],
      pulse_job_invoices: [
        { id: makeSyntheticUuid(9721), client_id: clientId, job_id: confOverflowJobId, row_offset: 0, slot_index: 0, slot_order: 0, amount: 400, invoice_ref: "INV-L1", send_date: "05-Mar-2026", days_to_pay: 30, status: "Sent", is_placeholder: false },
        { id: makeSyntheticUuid(9722), client_id: clientId, job_id: confOverflowJobId, row_offset: 0, slot_index: 1, slot_order: 1, amount: 400, invoice_ref: "INV-L2", send_date: "10-Mar-2026", days_to_pay: 30, status: "Sent", is_placeholder: false },
        { id: makeSyntheticUuid(9723), client_id: clientId, job_id: confOverflowJobId, row_offset: 0, slot_index: 2, slot_order: 2, amount: 400, invoice_ref: "INV-L3", send_date: "15-Mar-2026", days_to_pay: 30, status: "Paid", is_placeholder: false },
        { id: makeSyntheticUuid(9724), client_id: clientId, job_id: confOverflowJobId, row_offset: 1, slot_index: 0, slot_order: 3, amount: 400, invoice_ref: "INV-L4", send_date: "20-Mar-2026", days_to_pay: 30, status: "Sent", is_placeholder: false },
        { id: makeSyntheticUuid(9725), client_id: clientId, job_id: twoMonthJobId, row_offset: 0, slot_index: 0, slot_order: 0, amount: 500, invoice_ref: "INV-M1", send_date: "15-Mar-2026", days_to_pay: 30, status: "Paid", is_placeholder: false },
        { id: makeSyntheticUuid(9726), client_id: clientId, job_id: twoMonthJobId, row_offset: 0, slot_index: 1, slot_order: 1, amount: 500, invoice_ref: "INV-M2", send_date: "15-Apr-2026", days_to_pay: 30, status: "Sent", is_placeholder: false },
      ],
    },
    sheetsBooks: {},
  });
  invalidateMasterEngineCache();

  // 1. Read-only user blocked with 403
  const { req: roReq, res: roRes } = createMockReqRes({
    method: "POST",
    sessionUser: readOnlyUser,
    body: {
      action: "convert_job_to_variable_retainer",
      clientSheetId: wrapSheetId(clientSheetId),
      clientName,
      tabName: "Confirmed",
      rowNumber: 3,
      jobUuid: confOverflowJobId,
    },
  });
  await portalSaveJobHandler(roReq, roRes);
  assert.equal(roRes.statusCode, 403);

  // 2. Non-admin Portal call for 2-month job returns 400 with zero spreadsheet terms
  const { req: multiReq, res: multiRes } = createMockReqRes({
    method: "POST",
    sessionUser: portalUser,
    body: {
      action: "convert_job_to_variable_retainer",
      clientSheetId: wrapSheetId(clientSheetId),
      clientName,
      tabName: "Confirmed",
      rowNumber: 6,
      jobUuid: twoMonthJobId,
      baseRevenue: 1000,
      baseDirectCosts: 0,
      startDate: "1-Mar-2026",
      endDate: "30-Apr-2026",
    },
  });
  await portalSaveJobHandler(multiReq, multiRes);
  assert.equal(multiRes.statusCode, 400);
  assert.equal(multiRes.body.code, "MULTIPLE_MONTHS");
  assert.ok(!/\b(sheet|spreadsheet|tab|row|col\s+ae)\b/i.test(multiRes.body.error || ""), `Portal error must not expose sheet terms: ${multiRes.body.error}`);

  // 3. PMA handleConvertJobToVariableRetainer converts Confirmed row 3 (4 real invoices) -> creates SQL series rows + overflow invoice
  const { req: confReq, res: confRes } = createMockReqRes({
    method: "POST",
    sessionUser: adminUser,
    body: {
      action: "convert_job_to_variable_retainer",
      clientSheetId,
      masterSheetId,
      clientName,
      tabName: "Confirmed",
      rowNum: 3,
      jobUuid: confOverflowJobId,
      baseRevenue: 1000,
      baseDirectCosts: 0,
      startDate: "1-Mar-2026",
      endDate: "30-Apr-2026",
      invoiceSendDay: 28,
    },
  });
  confReq.sessionUser = adminUser;
  await handleConvertJobToVariableRetainer(confReq, confRes, globalThis.__pulseOfflineSheets);
  assert.equal(confRes.statusCode, 200, `Unexpected error: ${JSON.stringify(confRes.body)}`);
  assert.equal(confRes.body.success, true);
  assert.equal(confRes.body.preservedInvoiceCount, 4);
  assert.equal(confRes.body.preservedMonthLabel, "Mar 2026");

  const confJobsAfter = supabase.__getRows("pulse_jobs").filter((j) => j.tab_type === "confirmed");
  assert.equal(confJobsAfter.some((j) => j.id === confOverflowJobId), false, "Old project job replaced by series month jobs");
  const marSeriesJob = confJobsAfter.find((j) => j.customer_name === "Legacy Co" && String(j.job_name || "").includes("Mar 2026"));
  assert.ok(marSeriesJob, "Mar 2026 variable retainer row created");
  assert.ok(parseVariableRetainerTag(marSeriesJob.uneven_split)?.overrideRev === true);
  const marInvs = supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === marSeriesJob.id);
  assert.ok(marInvs.some((i) => i.invoice_ref === "INV-L1"));
  assert.ok(marInvs.some((i) => i.invoice_ref === "INV-L4" && Number(i.row_offset) === 1), "4th invoice placed in overflow row_offset=1");

  // 4. PMA handleConvertJobToVariableRetainer converts Pipeline row 3 in-place
  const { req: pipeReq, res: pipeRes } = createMockReqRes({
    method: "POST",
    sessionUser: adminUser,
    body: {
      action: "convert_job_to_variable_retainer",
      clientSheetId,
      masterSheetId,
      clientName,
      tabName: "Pipeline",
      rowNum: 3,
      jobUuid: pipeJobId,
      baseRevenue: 1200,
      baseDirectCosts: 100,
      startDate: "1-Jun-2026",
      endDate: "31-Aug-2026",
      invoiceSendDay: 15,
    },
  });
  pipeReq.sessionUser = adminUser;
  await handleConvertJobToVariableRetainer(pipeReq, pipeRes, globalThis.__pulseOfflineSheets);
  assert.equal(pipeRes.statusCode, 200, `Unexpected pipeline error: ${JSON.stringify(pipeRes.body)}`);
  const updatedPipeRow = supabase.__getRows("pulse_jobs").find((j) => j.id === pipeJobId);
  assert.equal(updatedPipeRow?.job_type, "Retainer");
  const pipeTagAfter = parseVariableRetainerTag(updatedPipeRow?.uneven_split);
  assert.ok(pipeTagAfter, "Pipeline row carries [VarRetainer] tag");
  assert.equal(pipeTagAfter.sendDay, 15);
});
