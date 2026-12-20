import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { SYSTEM_VERSION } = await import("../../config/version.js");
const {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} = await import("./fixtures/format-v2-snapshots.mjs");
const {
  getDiscrepancyAlertIdentityKey,
  getProactiveAlertIdentityKey,
  alertsShareIdentity,
  buildAlertRemovalIds,
} = await import("../../utils/alertIdentityKeys.js");
const { applyAlertRemovalToTriageData } = await import("../../services/alertState.js");
const {
  createTriageJobDirect,
  applyTriageCellUpdatesDirect,
  applyTriageSplitInvoiceDirect,
} = await import("../../services/relationalTriageService.js");
const {
  scanLiveConfirmedMatchesForInvoice_,
  buildOutgoingsLookupGridFromBundle_,
  handleAnalyzeAlert,
} = await import("../../services/triageAnalyzerService.js");
const { writeOutgoingsExpenseDirect } = await import("../../services/relationalWorkspaceInputsService.js");
const { handleMapUnmappedCrmValue } = await import("../../services/triageActionsService.js");
const { handleAnalyzeNoActionFlag } = await import("../../services/triageNoActionService.js");
const { resetPulseAlertsSchemaStatusCache } = await import("../../services/pulseAlertsSchemaStatus.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const {
  collectAndPersistSystemIntegrityTelemetry,
  getSystemHealthSummary,
  checkAndNotifySystemHealth,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");
const {
  ALERTS_BURNIN_TELEMETRY_KEY,
  collectAndPersistAlertsBurnInTelemetry,
} = await import("../../services/alertsParityWatchdogService.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "../..");

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
  return res;
}

function makeStage1cFixture() {
  const f = buildPureRelationalPhase9TenantFixture();
  const clientId = f.clientId;
  const clientName = f.clientName;
  const jobHighRowId = makeSyntheticUuid(17001);
  const invHighRowId = makeSyntheticUuid(17002);

  // Fill ALL 98 contractor template rows (13..110) so rows 13..110 are completely full
  const contractors = [];
  for (let r = 13; r <= 110; r++) {
    contractors.push({
      id: makeSyntheticUuid(17100 + r),
      client_id: clientId,
      client_name: clientName,
      section: "contractor",
      sort_order: r,
      sheet_row_num: r,
      name: `Existing Contractor ${r}`,
      vat_applicable: "Yes",
      invoice_timing: "Next",
      payment_timing: "Next",
      delivery_pct: 1,
      raw_scalars: { "0": `Existing Contractor ${r}`, "1": "Yes" },
      monthly_amounts: {},
      monthly_ym_amounts: {},
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    });
  }
  const unpinnedContractorId = makeSyntheticUuid(17300);
  contractors.push({
    id: unpinnedContractorId,
    client_id: clientId,
    client_name: clientName,
    section: "contractor",
    sort_order: 111,
    sheet_row_num: null,
    name: "Overflow Studio Ltd",
    vat_applicable: "No",
    invoice_timing: "Next",
    payment_timing: "Next",
    delivery_pct: 1,
    raw_scalars: { "0": "Overflow Studio Ltd", "1": "No" },
    monthly_amounts: {},
    monthly_ym_amounts: { "2029-05": 950 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {
      "ym:2029-05": "{App ID: OVERFLOW-BILL-1}{Amt: £950.00}{Status: Unpaid}{Rec date: 05-May-29}{Pay date: 28-May-29}{Description: Design sprint}",
    },
  });

  const existingProductLines = Array.from({ length: 14 }, (_, i) => `Product ${i + 1}`);
  const existingLeadSources = Array.from({ length: 11 }, (_, i) => `Custom Lead ${i + 1}`);

  const tables = {
    ...f.tables,
    clients: [
      {
        ...f.tables.clients[0],
        alerts_exec_mode: "shadow",
        sheet_bridge_mode: "off",
        metadata: {
          ...(f.tables.clients[0].metadata || {}),
          stage2_write_mode: "pure_entity",
          phase9_calc_mode: "pure_relational",
          jobs_mode: "relational",
          jobs_read_mode: "relational",
          inputs_mode: "relational",
          inputs_read_mode: "relational",
          master_mode: "supabase",
          alerts_exec_mode: "shadow",
        },
      },
    ],
    tenant_key_info: [
      {
        ...(f.tables.tenant_key_info?.[0] || {}),
        client_id: clientId,
        client_name: clientName,
        product_lines: existingProductLines,
        product_line_mappings: [],
        standard_lead_sources: ["Referral"],
        lead_source_mappings: [],
        key_info_extra: { clientLeadSources: existingLeadSources },
      },
    ],
    pulse_jobs: [
      ...(f.tables.pulse_jobs || []),
      {
        id: jobHighRowId,
        client_id: clientId,
        client_name: clientName,
        tab_type: "confirmed",
        sheet_row_num: 6200,
        sheet_child_row_count: 0,
        customer_name: "Skyline Corp",
        job_name: "Platform Build",
        project_code: "SKY-6200",
        revenue: 10000,
        direct_costs: 1000,
        recharged_expenses: 200,
        vat_applicable: "Yes",
        job_type: "Project",
        start_date: "01-Jan-26",
        end_date: "31-Dec-26",
        custom_formulas: { "17": "=100+100" },
        field_formulas: { recharged_expenses: "=100+100" },
        field_notes: {},
        semantic_formulas: {},
        extra_fields: {},
      },
    ],
    pulse_job_invoices: [
      ...(f.tables.pulse_job_invoices || []),
      {
        id: invHighRowId,
        client_id: clientId,
        client_name: clientName,
        job_id: jobHighRowId,
        row_offset: 0,
        slot_index: 0,
        amount: 2200,
        invoice_ref: "INV-6200",
        send_date: "01-Jun-26",
        days_to_pay: 30,
        status: "Sent",
        of_which_recharged: 200,
        cost_month: "",
        is_placeholder: false,
        custom_formulas: { "0": "=2000+R6200" },
        field_formulas: { amount: "=2000+R6200" },
        field_notes: {},
        semantic_formulas: {},
      },
      {
        id: makeSyntheticUuid(17003),
        client_id: clientId,
        client_name: clientName,
        job_id: jobHighRowId,
        row_offset: 1,
        slot_index: 1,
        amount: 500,
        invoice_ref: "INV-6200-4",
        send_date: "02-Jun-26",
        days_to_pay: 30,
        status: "Sent",
        of_which_recharged: 0,
        cost_month: "",
        is_placeholder: false,
        custom_formulas: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      },
      {
        id: makeSyntheticUuid(17004),
        client_id: clientId,
        client_name: clientName,
        job_id: jobHighRowId,
        row_offset: 1,
        slot_index: 2,
        amount: 400,
        invoice_ref: "INV-6200-5",
        send_date: "03-Jun-26",
        days_to_pay: 30,
        status: "Sent",
        of_which_recharged: 0,
        cost_month: "",
        is_placeholder: false,
        custom_formulas: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      },
      {
        id: makeSyntheticUuid(17005),
        client_id: clientId,
        client_name: clientName,
        job_id: jobHighRowId,
        row_offset: 2,
        slot_index: 0,
        amount: 300,
        invoice_ref: "INV-6200-6",
        send_date: "04-Jun-26",
        days_to_pay: 30,
        status: "Sent",
        of_which_recharged: 0,
        cost_month: "",
        is_placeholder: false,
        custom_formulas: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      },
    ],
    pulse_outgoing_items: contractors,
    pulse_contractor_entries: [
      {
        id: makeSyntheticUuid(17301),
        client_id: clientId,
        outgoing_item_id: unpinnedContractorId,
        entry_type: "contractor",
        sheet_row_num: null,
        sheet_col_idx: null,
        period_ym: "2029-05",
        block_order: 0,
        external_app_id: "OVERFLOW-BILL-1",
        amount: 950,
        status: "Unpaid",
        received_date: "05-May-29",
        payment_date: "28-May-29",
        description: "Design sprint",
        is_placeholder: false,
        raw_block: "{App ID: OVERFLOW-BILL-1}{Amt: £950.00}{Status: Unpaid}{Rec date: 05-May-29}{Pay date: 28-May-29}{Description: Design sprint}",
      },
    ],
    pulse_automation_logs: [
      {
        id: makeSyntheticUuid(17400),
        client_id: clientId,
        raw_timestamp_cell: 46023,
        timestamp_display: "01-Jan-26 10:00",
        category: "EXPENSE",
        summary: "Expense added",
        details: "[Outgoings] Created New Row: Overflow Studio Ltd (£950.00)",
        row_order: 1,
      },
    ],
    pulse_alerts: [],
    alert_memory: [],
    pma_tasks: [],
    system_config: [],
  };

  return { f, clientId, clientName, jobHighRowId, invHighRowId, unpinnedContractorId, tables };
}

test("Cat170.1: SYSTEM_VERSION >= 2.986 and relationalTriageService has zero parseTabGridToRelationalModel / reconcileAndPersistJobSlotsDirect_ calls", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 2.986);
  const src = fs.readFileSync(path.join(APP_ROOT, "services/relationalTriageService.js"), "utf8");
  assert.equal(src.includes("parseTabGridToRelationalModel"), false, "Must not call parseTabGridToRelationalModel");
  assert.equal(src.includes("reconcileAndPersistJobSlotsDirect_"), false, "Must not call reconcileAndPersistJobSlotsDirect_");
});

test("Cat170.2: Pure-entity createTriageJobDirect, applyTriageCellUpdatesDirect (semantic + high row 6200 formula preservation), applyTriageSplitInvoiceDirect & 1:N invoice scan", async () => {
  const { f, clientId, clientName, jobHighRowId, invHighRowId, tables } = makeStage1cFixture();
  const harness = resetOfflineHarness({ supabaseSeed: tables, strictSchema: true });
  invalidateSheetContextCache();

  // 1. 1:N scan finds invoice beyond slot 3
  const scanRes = scanLiveConfirmedMatchesForInvoice_([], "INV-6200-6", {
    vatIncluded: 60,
    totalExclVAT: 300,
    jobsBundle: {
      confirmedJobs: tables.pulse_jobs.filter((j) => j.tab_type === "confirmed"),
      invoicesByJobId: new Map([[jobHighRowId, tables.pulse_job_invoices.filter((i) => i.job_id === jobHighRowId)]]),
    },
  });
  assert.equal(scanRes.matchedJobs.length, 1);
  assert.equal(scanRes.matchedJobs[0].jobUuid, jobHighRowId);
  assert.equal(scanRes.matchedJobs[0].slotAmtNum, 300);

  // 2. Pure-entity createTriageJobDirect (no parseTabGridToRelationalModel)
  const createRes = await createTriageJobDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName,
    option: {
      tabName: "Confirmed",
      newJobData: {
        clientName: "Nova Co",
        jobName: "Brand Refresh",
        projectCode: "NOVA-1",
        revenue: 4500,
        directCosts: 500,
        vat: "Yes",
        projectType: "Project",
        startDate: "2026-06-01",
        endDate: "2026-07-31",
        inv1Amount: 4500,
        inv1Ref: "INV-NOVA-1",
        inv1SentDate: "01-Jun-26",
        inv1Status: "Sent",
      },
      cellUpdates: [
        { cell: "AP2", value: 4500 },
        { cell: "AQ2", value: "INV-NOVA-1" },
        { cell: "AR2", value: "01-Jun-26" },
        { cell: "AT2", value: "Sent" },
      ],
    },
    isSystemAuthorized: true,
  });
  assert.equal(createRes.success, true);
  assert.ok(createRes.jobUuid);
  const createdJob = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === createRes.jobUuid);
  assert.equal(createdJob.customer_name, "Nova Co");
  assert.equal(createdJob.job_name, "Brand Refresh");
  assert.equal(Number(createdJob.revenue), 4500);
  const createdInv = harness.supabase.__getRows("pulse_job_invoices").find((i) => i.job_id === createRes.jobUuid);
  assert.equal(createdInv.invoice_ref, "INV-NOVA-1");

  // 3. applyTriageCellUpdatesDirect on row 6200 (> 5,000 cap) preserving additive formula (=2000+R6200)
  const cellRes = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName,
    option: {
      tabName: "Confirmed",
      jobUuid: jobHighRowId,
      jobName: "Platform Build",
      cellUpdates: [
        { cell: "R6200", value: 300 },
        { cell: "AP6200", value: 2300 },
      ],
    },
    alert: { type: "invoice", sheetName: "InvComp", summary: { invoiceNo: "INV-6200", client: "Skyline Corp", amount: 2300 } },
    isSystemAuthorized: true,
  });
  assert.equal(cellRes.success, true);
  const updatedHighJob = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === jobHighRowId);
  assert.equal(Number(updatedHighJob.recharged_expenses), 300);
  assert.equal(updatedHighJob.field_formulas?.recharged_expenses, "=100+100+100");
  const updatedHighInv = harness.supabase.__getRows("pulse_job_invoices").find((i) => i.id === invHighRowId);
  assert.equal(Number(updatedHighInv.amount), 2300);
  assert.equal(updatedHighInv.custom_formulas?.["0"], "=2000+R6200");
  assert.equal(updatedHighInv.semantic_formulas?.amount, "=2000+@{job.recharged_expenses}");

  // 4. applyTriageCellUpdatesDirect pure semanticAction-only (no cellUpdates array!)
  const semRes = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName,
    option: {
      tabName: "Confirmed",
      jobUuid: jobHighRowId,
      semanticAction: {
        kind: "update_job_and_child",
        tabName: "Confirmed",
        jobId: jobHighRowId,
        jobFields: { product_line: "PL1 - Digital" },
        childUpdates: [{ kind: "invoice", field: "status", value: "Paid" }],
      },
    },
    alert: { type: "invoice", sheetName: "InvComp", summary: { invoiceNo: "INV-6200" } },
    isSystemAuthorized: true,
  });
  assert.equal(semRes.success, true);
  assert.equal(
    harness.supabase.__getRows("pulse_jobs").find((j) => j.id === jobHighRowId).product_line,
    "PL1 - Digital"
  );
  assert.equal(
    harness.supabase.__getRows("pulse_job_invoices").find((i) => i.id === invHighRowId).status,
    "Paid"
  );

  // 5. Pure-entity applyTriageSplitInvoiceDirect
  const splitRes = await applyTriageSplitInvoiceDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName,
    option: {
      splitAllocations: [
        { jobUuid: jobHighRowId, jobName: "Platform Build", amount: 1200, ofWhichRechgd: 0 },
      ],
    },
    alert: {
      type: "invoice",
      summary: { invoiceNo: "INV-SPLIT-1", client: "Skyline Corp", amount: 1200, sentDate: "10-Jun-26", status: "Sent" },
    },
    isSystemAuthorized: true,
  });
  assert.equal(splitRes.success, true);
  assert.equal(splitRes.allocationsWritten, 1);
  assert.ok(
    harness.supabase.__getRows("pulse_job_invoices").some((i) => i.job_id === jobHighRowId && i.invoice_ref === "INV-SPLIT-1")
  );
});

test("Cat170.3: Uncapped Outgoings vendors (>row 110 + FY4 writes), unpinned VAT semanticAction, CRM >15/10 mappings, and sheet-ID-free no-action analysis", async () => {
  const { f, clientId, clientName, unpinnedContractorId, tables } = makeStage1cFixture();
  const harness = resetOfflineHarness({ supabaseSeed: tables, strictSchema: true });
  invalidateSheetContextCache();

  // 1. buildOutgoingsLookupGridFromBundle_ keeps overflow unpinned contractor past row 305
  const gridOut = buildOutgoingsLookupGridFromBundle_({ outgoingItems: tables.pulse_outgoing_items, fyCalendar: { months: [] } });
  const hasOverflow = gridOut.valuesGrid.some((row) => Array.isArray(row) && row[0] === "Overflow Studio Ltd");
  assert.equal(hasOverflow, true, "Overflow unpinned contractor must not be truncated from lookup grid");

  // 2. writeOutgoingsExpenseDirect creates unpinned contractor when rows 13..110 are full & writes FY4 month 2029-05
  const wRes = await writeOutgoingsExpenseDirect({
    clientSheetId: f.clientSheetId,
    clientName,
    outgoingsData: {
      categoryName: "Brand New Overflow Vendor",
      expenseMonth: "2029-05",
      transactionId: "TX-FY4-OVERFLOW",
      amount: 775.5,
      description: "FY4 advisory",
      status: "Unpaid",
      recDate: "12-May-29",
      vatCharged: "Yes",
    },
  });
  assert.equal(wRes.handled, true);
  assert.equal(wRes.isNewVendor, true);
  assert.equal(wRes.sheetRow, null);
  assert.equal(wRes.periodYm, "2029-05");
  const newVendor = harness.supabase.__getRows("pulse_outgoing_items").find((it) => it.id === wRes.outgoingItemUuid);
  assert.equal(Number(newVendor.monthly_ym_amounts["2029-05"]), 775.5);
  assert.ok(String(newVendor.field_notes["ym:2029-05"] || "").includes("TX-FY4-OVERFLOW"));

  // 3. applyTriageCellUpdatesDirect updates unpinned contractor VAT via semanticAction without cellUpdates
  const vatRes = await applyTriageCellUpdatesDirect({
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    clientName,
    option: {
      tabName: "Outgoings",
      outgoingItemUuid: unpinnedContractorId,
      semanticAction: {
        kind: "update_outgoing_item",
        outgoingItemId: unpinnedContractorId,
        vendorName: "Overflow Studio Ltd",
        fields: { vatApplicable: "Yes" },
      },
    },
    alert: { type: "expense", sheetName: "DirComp" },
    isSystemAuthorized: true,
  });
  assert.equal(vatRes.success, true);
  assert.equal(
    harness.supabase.__getRows("pulse_outgoing_items").find((it) => it.id === unpinnedContractorId).vat_applicable,
    "Yes"
  );

  // 4. handleMapUnmappedCrmValue allows creating 15th product line and 12th custom lead source without automationCommanderSheetId
  const crmRes = makeRes();
  await handleMapUnmappedCrmValue(
    {
      isSystemAuthorized: true,
      body: {
        clientName,
        alert: { clientName, jobUuid: null },
        mappings: [
          { fieldType: "productLine", rawCrmValue: "AI Ops", mode: "create", newName: "AI Ops", updateJob: false },
          { fieldType: "leadSource", rawCrmValue: "Podcast", mode: "create", newName: "Podcast", updateJob: false },
        ],
      },
    },
    crmRes,
    null
  );
  assert.equal(crmRes.statusCode, 200);
  assert.equal(crmRes.body?.success, true);
  const updatedTki = harness.supabase.__getRows("tenant_key_info").find((r) => r.client_id === clientId);
  assert.equal(updatedTki.product_lines.length, 15);
  assert.equal(updatedTki.key_info_extra.clientLeadSources.length, 12);

  // 5. handleAnalyzeNoActionFlag succeeds without clientSheetId/masterSheetId/acId and sees unpinned contractor
  const naRes = makeRes();
  await handleAnalyzeNoActionFlag(
    {
      isSystemAuthorized: true,
      body: {
        clientName,
        flagType: "expenseAdded",
        targetLine: "[Outgoings] Created New Row: Overflow Studio Ltd (£950.00)",
      },
    },
    naRes,
    null
  );
  assert.equal(naRes.statusCode, 200);
  assert.equal(naRes.body?.results?.[0]?.status, "awaiting_action");

  // 6. handleAnalyzeAlert is exercised for DirComp VAT mismatch on unpinned contractor (semanticAction emitted)
  const anRes = makeRes();
  await handleAnalyzeAlert(
    {
      isSystemAuthorized: true,
      body: {
        forceFresh: true,
        alert: {
          clientId: f.clientSheetId,
          masterSheetId: f.masterSheetId,
          clientName,
          type: "expense",
          sheetName: "DirComp",
          rowNumber: 6,
          data: {
            flags: ["0", "0", "0", "0", "1", "0", "0", "0"],
            accounting: ["05-May-29", "Design sprint", "950", "", "", "Unpaid", "OVERFLOW-BILL-1", "28-May-29", "190"],
            confirmed: ["OVERFLOW-BILL-1", "", "", "Overflow Studio Ltd", "", "", "", "", "", "", "OG-May29"],
          },
          summary: {
            vendor: "Overflow Studio Ltd",
            description: "Design sprint",
            amount: 950,
            vatAmount: 190,
            date: "05-May-29",
            transactionId: "OVERFLOW-BILL-1",
          },
        },
      },
    },
    anRes,
    null
  );
  assert.equal(anRes.statusCode, 200);
  assert.equal(anRes.body?.options?.[0]?.semanticAction?.kind, "update_outgoing_item");
  assert.equal(anRes.body?.options?.[0]?.semanticAction?.outgoingItemId, unpinnedContractorId);
});

test("Cat170.4: alertIdentityKeys helpers & applyAlertRemovalToTriageData prune by id/subjectKey without sheetName/rowNumber", () => {
  const a1 = { id: "uuid-1", clientName: "Acme", flagType: "invoiceDashboardDiscr", subjectKey: "acc_inv:99", fingerprintHash: "fp-1" };
  const a2 = { clientName: "Acme", flagType: "invoiceDashboardDiscr", subjectKey: "acc_inv:99", fingerprintHash: "fp-2" };
  const a3 = { id: "uuid-3", clientName: "Acme", flagType: "invoiceDashboardDiscr", subjectKey: "acc_inv:100" };
  const p1 = { id: "puuid-1", clientName: "Acme", alertType: "revenue_mismatch", subjectKey: "job:abc" };

  assert.equal(getDiscrepancyAlertIdentityKey(a1), "uuid-1");
  assert.equal(getDiscrepancyAlertIdentityKey(a2), "invoiceDashboardDiscr|acc_inv:99");
  assert.equal(getProactiveAlertIdentityKey(p1), "puuid-1");
  assert.equal(alertsShareIdentity(a1, a2), true);
  assert.equal(alertsShareIdentity(a1, a3), false);

  const removalIds = buildAlertRemovalIds(a1);
  assert.ok(removalIds.includes("uuid-1"));
  assert.ok(removalIds.includes("acc_inv:99"));
  assert.ok(removalIds.includes("invoiceDashboardDiscr|acc_inv:99"));

  const triageData = { alerts: [a2, a3], noActionAlerts: [], proactiveAlerts: [p1], totalAlerts: 2 };
  const rem = applyAlertRemovalToTriageData(triageData, ["invoiceDashboardDiscr|acc_inv:99", "puuid-1"]);
  assert.equal(rem.removedCount, 2);
  assert.deepEqual(triageData.alerts.map((x) => x.id), ["uuid-3"]);
  assert.equal(triageData.proactiveAlerts.length, 0);
});

test("Cat170.5: Watchdog Check 2d/#20 flags outgoing_item_id/employee_id orphan FKs & corrupt cached_options_json, and burn-in persists option counts", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  const cId = f.clientId;
  const cName = f.clientName;
  const freshIso = new Date().toISOString();
  const harness = resetOfflineHarness({
    supabaseSeed: {
      ...f.tables,
      clients: [{ ...f.tables.clients[0], alerts_exec_mode: "shadow" }],
      pulse_alerts: [
        {
          id: makeSyntheticUuid(17501),
          client_id: cId,
          client_name: cName,
          category: "discrepancy",
          alert_type: "invoiceDashboardDiscr",
          subject_key: "orphan-outg-emp-corrupt",
          condition_hash: "c1",
          status: "active",
          outgoing_item_id: makeSyntheticUuid(17598),
          employee_id: makeSyntheticUuid(17599),
          cached_options_json: "{not valid json",
          last_rechecked_at: freshIso,
          payload: {},
          history: [],
        },
        {
          id: makeSyntheticUuid(17502),
          client_id: cId,
          client_name: cName,
          category: "proactive",
          alert_type: "revenue_mismatch",
          subject_key: "valid-sem-opt",
          condition_hash: "c2",
          status: "active",
          cached_options_json: JSON.stringify([{ optionId: 1, title: "Fix", semanticAction: { kind: "update_job_and_child" } }]),
          last_rechecked_at: freshIso,
          payload: {},
          history: [],
        },
      ],
      alert_memory: [],
      pma_tasks: [],
      system_config: [
        { key: "supabase_cron_clock", value: { lastWebhookReceivedAt: freshIso } },
        { key: "daily_log_retention_state", value: { lastRunAt: freshIso } },
        { key: "system_watchdog_sweep_telemetry", value: { lastRunAt: freshIso, lastRunClientsChecked: 1, lastRunExpectedClients: 1, lastRunErrorsCount: 0 } },
      ],
    },
    strictSchema: true,
  });
  resetPulseAlertsSchemaStatusCache();
  invalidateSystemHealthCache();

  const integrity = await collectAndPersistSystemIntegrityTelemetry({ sb: harness.supabase });
  assert.equal(integrity.pulseAlertsIntegrityIssues.length, 1);
  assert.equal(integrity.pulseAlertsIntegrityIssues[0].orphanFkCount, 2);
  assert.equal(integrity.pulseAlertsIntegrityIssues[0].corruptCachedOptionsCount, 1);

  const summary = await getSystemHealthSummary({ bypassCache: true, sb: harness.supabase });
  const paIssue = summary.issues.find((i) => i.id === "pulse_alerts_integrity");
  assert.ok(paIssue, "Should emit pulse_alerts_integrity issue");
  assert.ok(paIssue.detail.includes("orphanFK=2"));
  assert.ok(paIssue.detail.includes("corruptOpts=1"));

  const notifyRes = await checkAndNotifySystemHealth({ dryRunEmail: true, persistState: false });
  assert.ok(notifyRes.emailHtml.includes("corruptOpts=1"));

  const burnIn = await collectAndPersistAlertsBurnInTelemetry({
    triggerSource: "test_1c",
    supabase: harness.supabase,
    dryRunEmail: true,
  });
  assert.equal(burnIn.cachedOptionsRowsTotal, 2);
  assert.equal(burnIn.semanticOptionRowsTotal, 1);
  const persisted = harness.supabase.__getRows("system_config").find((r) => r.key === ALERTS_BURNIN_TELEMETRY_KEY)?.value;
  assert.equal(persisted?.cachedOptionsRowsTotal, 2);
  assert.equal(persisted?.semanticOptionRowsTotal, 1);
});
