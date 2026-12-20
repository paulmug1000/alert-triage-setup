import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const { SYSTEM_VERSION } = await import("../../config/version.js");
const { parseSupabaseMigrationsSchema } = await import("../../scripts/lib/supabaseSchemaParser.mjs");
const {
  checkPhase12Stage2SchemaStatus,
  resetPhase12Stage2SchemaStatusCache,
  extractCreditNoteMetaFromInvoiceRow,
  extractYear0BreakdownFromRow,
  readEntityMetaField,
  mirrorEntityMetaField,
} = await import("../../services/phase12SchemaStatus.js");
const { parseInvFromAppGrid } = await import("../../services/relationalMasterService.js");
const { normalizeAccountingInvoiceDbRow } = await import("../../services/sharedHelpers.js");
const { checkUnallocatedCreditNotes_ } = await import("../../services/proactiveChecks.js");
const { evaluateOverdueInvoicesRows_ } = await import("../../services/alertsOperationalViewsService.js");
const { getYear0SetupData } = await import("../../services/year0SetupService.js");
const { computeSalariesRollups } = await import("../../services/calcEngine/salariesCalc.js");
const { reconstructRelationalTabFromBundle } = await import("../../services/relationalInputsService.js");
const { projectRelationalModelToTabGrid } = await import("../../services/relationalJobsService.js");
const { projectReconPeriodToGrid } = await import("../../services/relationalReconService.js");
const {
  getClientCashBankBreakdowns,
  saveClientCashBankBreakdownMonth,
  deleteClientCashBankBreakdownMonth,
} = await import("../../services/cashBankBreakdownService.js");
const {
  getClientNoteSummaries,
  listClientNotes,
} = await import("../../services/pulseNotesService.js");
const {
  recalculateClientPureRelational,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const {
  collectAndPersistSystemIntegrityTelemetry,
  getSystemHealthSummary,
  checkAndNotifySystemHealth,
  invalidateSystemHealthCache,
} = await import("../../services/systemHealthWatchdog.js");
const { runPhase12Stage2Backfill } = await import("../../scripts/backfill-phase12-stage2.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");

test("Cat171.1: SYSTEM_VERSION >= 2.989, Migration 0063 columns indexed by schema parser, and schema status probe handles ready vs missing", async () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 2.989, `Expected SYSTEM_VERSION >= 2.989, got ${SYSTEM_VERSION}`);
  const { tables: schema } = parseSupabaseMigrationsSchema();
  assert.ok(schema.get("accounting_invoices")?.has("credit_note_meta"));
  assert.ok(schema.get("pulse_year0_lines")?.has("breakdown_label"));
  assert.ok(schema.get("pulse_year0_lines")?.has("breakdown_months"));
  assert.ok(schema.get("pulse_year0_lines")?.has("breakdown_total"));
  assert.ok(schema.get("pulse_employees")?.has("metadata"));
  assert.ok(schema.get("pulse_outgoing_items")?.has("metadata"));
  assert.ok(schema.get("pulse_budget_items")?.has("metadata"));

  const f = buildPureRelationalPhase9TenantFixture();
  const h = resetOfflineHarness({ supabaseSeed: f.tables, strictSchema: true });
  resetPhase12Stage2SchemaStatusCache();
  const ready = await checkPhase12Stage2SchemaStatus({ supabase: h.supabase, bypassCache: true });
  assert.equal(ready.schemaReady, true);
  assert.equal(ready.metricSeriesOutgoingsSalariesReady, true);

  // Simulated pre-0063 client returning missing-column errors
  const missingSb = {
    from: () => ({
      select: () => ({
        limit: async () => ({ error: { code: "42703", message: "column does not exist" } }),
      }),
    }),
  };
  const preStatus = await checkPhase12Stage2SchemaStatus({ supabase: missingSb, bypassCache: true });
  assert.equal(preStatus.schemaReady, false);
  assert.equal(preStatus.creditNoteMetaReady, false);
  assert.equal(preStatus.metricSeriesOutgoingsSalariesReady, false);
});

test("Cat171.2: parseInvFromAppGrid extracts credit_note_meta and readers prefer typed column over stale raw_row[19]", async () => {
  const cnMetaObj = { isCreditNote: true, remainingCredit: 250, allocatedInvoiceNumbers: ["INV-100"] };
  const parsed = parseInvFromAppGrid({
    clientId: makeSyntheticUuid(17100),
    clientName: "CN Test",
    grid: [
      ["InvoiceID", "ContactName", "InvoiceNumber", "Reference", "Type", "Date", "DueDate", "Status", "AmountDue", "AmountPaid", "Total", "FullyPaidOnDate", "SentToContact", "SubTotal", "TotalTax", "CurrencyCode", "CurrencyRate", "RechargedAmount", "LineBreakdown", "CreditNoteMeta"],
      ["cn-1", "Acme", "CN-100-1", "Ref", "ACCRECCREDIT", "2026-06-01", "2026-06-01", "AUTHORISED", -250, 0, -250, "", "true", -250, 0, "GBP", 1, 0, "[]", JSON.stringify(cnMetaObj)],
    ],
  });
  assert.deepEqual(parsed.rows[0].credit_note_meta, cnMetaObj);

  // Typed credit_note_meta wins over stale raw_row[19]
  const rowPrefer = {
    id: makeSyntheticUuid(17101),
    client_id: makeSyntheticUuid(17100),
    client_name: "CN Test",
    invoice_type: "ACCREC",
    invoice_number: "CN-999-1",
    status: "AUTHORISED",
    issue_date: "2026-01-10",
    due_date: "2026-01-15",
    total: -300,
    amount_due: 300,
    sub_total: -300,
    tax_total: 0,
    amount_paid: 0,
    recharged_amount: 0,
    currency_code: "GBP",
    currency_rate: 1,
    credit_note_meta: { isCreditNote: true, remainingCredit: 300, allocatedInvoiceNumbers: ["INV-9"] },
    raw_row: Object.assign(new Array(20).fill(""), { 19: JSON.stringify({ isCreditNote: false, remainingCredit: 0 }) }),
  };
  assert.equal(extractCreditNoteMetaFromInvoiceRow(rowPrefer)?.remainingCredit, 300);
  const norm = normalizeAccountingInvoiceDbRow(rowPrefer);
  assert.equal(norm.isCreditNote, true);

  // Overdue invoices skips row when typed credit_note_meta says isCreditNote=true
  const overdue = evaluateOverdueInvoicesRows_({
    accountingInvoices: [rowPrefer],
    todayDate: new Date("2026-06-01T00:00:00Z"),
  });
  assert.equal(overdue.items.length, 0);

  // Unallocated credit notes detects typed credit_note_meta amount (300)
  const cnAlerts = await checkUnallocatedCreditNotes_(
    "CN Test",
    "sb-client-cn",
    "sb-master-cn",
    {
      accountingTool: "Xero",
      relationalBundle: { accountingInvoices: [rowPrefer], invoicesByJobId: new Map() },
    },
    null,
    { now: new Date("2026-06-01T00:00:00Z") }
  );
  assert.equal(cnAlerts.length, 1);
  assert.ok(cnAlerts[0].detail.includes("300.00"));
});

test("Cat171.3: Year 0 breakdown_* typed columns win over stale raw_row[55..68] and fall back when unset", async () => {
  const rowTyped = {
    breakdown_label: "Directors dividends",
    breakdown_months: [100, 200, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    breakdown_total: 300,
    raw_row: Object.assign(new Array(70).fill(""), { 55: "Stale Label", 56: 999, 68: 999 }),
  };
  const bdTyped = extractYear0BreakdownFromRow(rowTyped);
  assert.equal(bdTyped.label, "Directors dividends");
  assert.equal(bdTyped.months12[0], 100);
  assert.equal(bdTyped.total, 300);

  const rowLegacy = {
    raw_row: Object.assign(new Array(70).fill(""), { 55: "Legacy Label", 56: 450, 68: 450 }),
  };
  const bdLegacy = extractYear0BreakdownFromRow(rowLegacy);
  assert.equal(bdLegacy.label, "Legacy Label");
  assert.equal(bdLegacy.months12[0], 450);
  assert.equal(bdLegacy.total, 450);

  const f = buildPureRelationalPhase9TenantFixture();
  resetOfflineHarness({
    supabaseSeed: {
      ...f.tables,
      pulse_year0_lines: [
        {
          id: makeSyntheticUuid(17111),
          client_id: f.clientId,
          client_name: f.clientName,
          row_index: 35,
          line_label: "Dividends",
          fy0_months: new Array(12).fill(0),
          fy0_total: 0,
          breakdown_label: "CoS Div",
          breakdown_months: [500, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
          breakdown_total: 500,
          raw_row: Object.assign(new Array(70).fill(""), { 55: "Old", 56: 123, 68: 123 }),
        },
      ],
    },
    strictSchema: true,
  });
  invalidateSheetContextCache();
  resetPhase12Stage2SchemaStatusCache();
  const y0 = await getYear0SetupData({ clientName: f.clientName, masterSheetId: f.masterSheetId });
  assert.equal(y0.dividends.cosMonthly[0], 500);
});

test("Cat171.4: Typed columns & metadata JSONB win over stale raw_scalars/raw_cells/raw_row while preserving matching Excel date serials", () => {
  // metadata helper
  const empMeta = {
    metadata: { _isSystemCommissionRow: true, _forecastOverrideMonths: { "2026-06": { manualBaseSalary: true } } },
    raw_scalars: { _isSystemCommissionRow: false, _forecastOverrideMonths: { "2026-06": { manualBaseSalary: false } } },
  };
  assert.equal(readEntityMetaField(empMeta, "_isSystemCommissionRow"), true);
  assert.equal(readEntityMetaField(empMeta, "_forecastOverrideMonths")["2026-06"].manualBaseSalary, true);
  mirrorEntityMetaField(empMeta, "_testFlag", "ok", { writeMetadata: true });
  assert.equal(empMeta.metadata._testFlag, "ok");
  assert.equal(empMeta.raw_scalars._testFlag, "ok");

  // Salaries & Outgoings typed-over-raw_scalars
  const bundle = {
    fyCalendar: { months: [{ ym: "2026-04", startSerial: 46113 }] },
    employees: [
      {
        id: makeSyntheticUuid(17121),
        sheet_row_num: 4,
        employee_name: "Alice Typed",
        role_title: "Lead",
        fte_salary: 60000,
        fte: 1,
        start_date: "01-Apr-26",
        end_date: "",
        delivery_pct: 1,
        student_loan_plan: "No",
        pension_pct: "Yes",
        raw_scalars: { "0": "Stale Alice", "2": 10000, "4": 46113 },
        monthly_overrides: {},
        monthly_ym_overrides: {},
        custom_formulas: {},
        field_formulas: {},
        cell_notes: {},
        field_notes: {},
      },
    ],
    outgoingItems: [
      {
        id: makeSyntheticUuid(17122),
        sheet_row_num: 13,
        section: "contractor",
        name: "Typed Vendor",
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_timing: "Next",
        delivery_pct: 1,
        raw_scalars: { "0": "Stale Vendor", "1": "No", "5": 999 },
        monthly_amounts: {},
        monthly_ym_amounts: {},
        custom_formulas: {},
        field_formulas: {},
        cell_notes: {},
        field_notes: {},
      },
    ],
  };
  const salGrid = reconstructRelationalTabFromBundle(bundle, "Salaries").valuesGrid;
  assert.equal(salGrid[3][0], "Alice Typed");
  assert.equal(salGrid[3][2], 60000);
  assert.equal(salGrid[3][4], 46113, "Matching same-day Excel date serial must be preserved");
  const outGrid = reconstructRelationalTabFromBundle(bundle, "Outgoings").valuesGrid;
  assert.equal(outGrid[12][0], "Typed Vendor");
  assert.equal(outGrid[12][1], "Yes");
  assert.equal(outGrid[12][5], 999, "Unmapped column without typed SQL column retains raw_scalars");

  // salariesCalc respects metadata._isSystemCommissionRow over stale raw_scalars
  const salRoll = computeSalariesRollups({
    employees: [
      {
        id: makeSyntheticUuid(17123),
        sheet_row_num: 4,
        employee_name: "Comm Row",
        fte_salary: 0,
        fte: 1,
        start_date: "2026-04-01",
        delivery_pct: 1,
        metadata: { _isSystemCommissionRow: true },
        raw_scalars: { _isSystemCommissionRow: false },
        monthly_ym_overrides: { "2026-04:salary": 1000 },
      },
    ],
    fyCalendar: { months: [{ ym: "2026-04", startSerial: 46113, endSerial: 46142, ukTaxYearCode: "27" }] },
    taxTables: {},
  });
  assert.ok(salRoll.monthlyRollups[0].empCommGrossStaffCost >= 1000);

  // Jobs typed columns + invoice raw_cells precedence
  const jobId = makeSyntheticUuid(17124);
  const jobGrid = projectRelationalModelToTabGrid({
    tabName: "Confirmed",
    jobs: [
      {
        id: jobId,
        sheet_row_num: 2,
        customer_name: "Typed Client",
        job_name: "Typed Job",
        product_line: "PL2 - Strategy",
        revenue: 5000,
        start_date: "01-Apr-26",
        raw_scalars: { "0": "Stale Client", "36": "PL1 - Old", "32": 100, "37": 46113 },
        custom_formulas: {},
        cell_notes: {},
        extra_fields: {},
      },
    ],
    invoicesByJobId: new Map([
      [
        jobId,
        [
          {
            row_offset: 0,
            slot_index: 0,
            amount: 2500,
            invoice_ref: "INV-TYPED",
            send_date: "01-Apr-26",
            days_to_pay: 30,
            status: "Paid",
            of_which_recharged: 0,
            cost_month: "",
            raw_cells: [999, "INV-STALE", 46113, 14, "Sent", 0, ""],
            custom_formulas: {},
            cell_notes: {},
          },
        ],
      ],
    ]),
    baseValuesGrid: [new Array(62).fill("")],
  }).valuesGrid;
  assert.equal(jobGrid[1][0], "Typed Client");
  assert.equal(jobGrid[1][36], "PL2 - Strategy");
  assert.equal(jobGrid[1][32], 5000);
  assert.equal(jobGrid[1][37], 46113);
  assert.equal(jobGrid[1][41], 2500);
  assert.equal(jobGrid[1][42], "INV-TYPED");
  assert.equal(jobGrid[1][45], "Paid");
  assert.equal(jobGrid[1][43], 46113);

  // Recon typed columns overlay stale raw_row
  const reconGrid = projectReconPeriodToGrid(
    { month_key: "2604", accounting_platform: "Xero" },
    [
      {
        item_type: "reconciled",
        row_index: 3,
        txn_date: "2026-04-05",
        account_name: "Main Bank",
        payee: "Typed Payee",
        particulars: "Hosting",
        reference: "REF-1",
        out_amount: 120,
        in_amount: 0,
        category: "Software",
        raw_row: ["", "2026-04-05", "Old Bank", "Old Payee", "Old Desc", "", "OLD-REF", "", 50, 0, "", "", "", "", "", "", "Old Cat"],
      },
    ]
  );
  assert.equal(reconGrid[2][3], "Typed Payee");
  assert.equal(reconGrid[2][8], 120);
  assert.equal(reconGrid[2][16], "Software");
});

test("Cat171.5: Atomic cashBankBreakdownService avoids system_config clobbering, and pulseNotesService resolves by UUID FK after entity rename", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  const jobId = makeSyntheticUuid(17131);
  const empId = makeSyntheticUuid(17132);
  const harness = resetOfflineHarness({
    supabaseSeed: {
      ...f.tables,
      pulse_cash_bank_balances: [],
      system_config: [],
      pulse_notes: [
        {
          id: makeSyntheticUuid(17141),
          client_id: f.clientId,
          client_name: f.clientName,
          job_id: jobId,
          employee_id: null,
          outgoing_item_id: null,
          contractor_entry_id: null,
          scope_type: "entity",
          entity_type: "job",
          entity_key: "old_renamed_key",
          parent_entity_key: "",
          entity_label: "Renamed Job",
          context_meta: {},
          visibility_scope: "standard",
          body: "Check final milestone",
          notify_manager: true,
          status: "open",
          author_email: "c@test.com",
          author_name: "Client User",
          author_role: "ClientUser",
          notified_emails: [],
          client_unread_reply: false,
          deleted_at: null,
          created_at: "2026-06-01T10:00:00Z",
          updated_at: "2026-06-01T10:00:00Z",
        },
        {
          id: makeSyntheticUuid(17142),
          client_id: f.clientId,
          client_name: f.clientName,
          job_id: null,
          employee_id: empId,
          outgoing_item_id: null,
          contractor_entry_id: null,
          scope_type: "entity",
          entity_type: "salary_employee",
          entity_key: "old_emp_key",
          parent_entity_key: "",
          entity_label: "Renamed Emp",
          context_meta: {},
          visibility_scope: "restricted",
          body: "Bonus note",
          notify_manager: false,
          status: "note",
          author_email: "c@test.com",
          author_name: "Client User",
          author_role: "ClientUser",
          notified_emails: [],
          client_unread_reply: false,
          deleted_at: null,
          created_at: "2026-06-01T11:00:00Z",
          updated_at: "2026-06-01T11:00:00Z",
        },
      ],
      pulse_note_replies: [],
    },
    strictSchema: true,
  });

  // Concurrent per-month saves MUST both persist atomically with zero system_config writes
  await Promise.all([
    saveClientCashBankBreakdownMonth({
      clientName: f.clientName,
      monthKey: "2026-04",
      accounts: [{ name: "Current", amount: 10000 }],
      updatedBy: "test",
    }),
    saveClientCashBankBreakdownMonth({
      clientName: f.clientName,
      monthKey: "2026-05",
      accounts: [{ name: "Current", amount: 12500 }],
      updatedBy: "test",
    }),
  ]);
  const readBd = await getClientCashBankBreakdowns(f.clientName);
  assert.equal(readBd.months["2026-04"]?.total, 10000);
  assert.equal(readBd.months["2026-05"]?.total, 12500);
  assert.equal(
    harness.supabase.__getRows("system_config").filter((r) => String(r.key).startsWith("cash_bank_breakdowns:")).length,
    0,
    "Must not overwrite system_config cash_bank_breakdowns blob when client row exists"
  );
  await deleteClientCashBankBreakdownMonth({ clientName: f.clientName, monthKey: "2026-04", updatedBy: "test" });
  const afterDel = await getClientCashBankBreakdowns(f.clientName);
  assert.equal(afterDel.months["2026-04"], undefined);
  assert.equal(afterDel.months["2026-05"]?.total, 12500);

  // Notes UUID FK lookup works even though entity_key changed
  const sums = await getClientNoteSummaries({ clientName: f.clientName, includeRestricted: true });
  assert.equal(sums.byJobId[jobId]?.count, 1);
  assert.equal(sums.byEmployeeId[empId]?.count, 1);

  const byFk = await listClientNotes({
    clientName: f.clientName,
    jobId,
    entityKey: "new_renamed_key_not_matching",
    includeRestricted: true,
  });
  assert.equal(byFk.notes.length, 1);
  assert.equal(byFk.notes[0].body, "Check final milestone");

  // Full pure-relational recalculation persists outgoings & salaries scopes in pulse_metric_series
  resetPhase12Stage2SchemaStatusCache();
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });
  const msRows = harness.supabase.__getRows("pulse_metric_series");
  assert.ok(msRows.some((r) => r.statement_scope === "outgoings"), "Should persist outgoings scope rows in pulse_metric_series");
  assert.ok(msRows.some((r) => r.statement_scope === "salaries"), "Should persist salaries scope rows in pulse_metric_series");
});

test("Cat171.6: Watchdog Check #21 flags corrupt typed metadata & unmigrated cash_bank_breakdowns months and backfill CLI defaults to dry-run", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  const normKey = String(f.clientName).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  const freshIso = new Date().toISOString();
  const harness = resetOfflineHarness({
    supabaseSeed: {
      ...f.tables,
      pulse_employees: [
        {
          id: makeSyntheticUuid(17151),
          client_id: f.clientId,
          client_name: f.clientName,
          sheet_row_num: 4,
          employee_name: "Bad Meta Emp",
          metadata: ["corrupt-array"],
          raw_scalars: { _forecastOverrideMonths: { "2026-04": { manualBaseSalary: true } } },
        },
      ],
      pulse_cash_bank_balances: [],
      system_config: [
        { key: "supabase_cron_clock", value: { lastWebhookReceivedAt: freshIso } },
        { key: "daily_log_retention_state", value: { lastRunAt: freshIso } },
        { key: "system_watchdog_sweep_telemetry", value: { lastRunAt: freshIso, lastRunClientsChecked: 1, lastRunExpectedClients: 1, lastRunErrorsCount: 0 } },
        {
          key: `cash_bank_breakdowns:${normKey}`,
          value: {
            clientName: f.clientName,
            months: { "2026-03": { total: 4200, accounts: [{ name: "Main", amount: 4200 }] } },
          },
        },
      ],
    },
    strictSchema: true,
  });
  resetPhase12Stage2SchemaStatusCache();
  invalidateSystemHealthCache();

  const integrity = await collectAndPersistSystemIntegrityTelemetry({ sb: harness.supabase });
  assert.equal(integrity.phase12Stage2IntegrityIssues.length, 1);
  assert.equal(integrity.phase12Stage2IntegrityIssues[0].corruptMetaCount, 1);
  assert.equal(integrity.phase12Stage2IntegrityIssues[0].unmigratedCashMonthsCount, 1);

  const summary = await getSystemHealthSummary({ bypassCache: true, sb: harness.supabase });
  const issue = summary.issues.find((i) => i.id === "phase12_stage2_metadata_integrity");
  assert.ok(issue, "Should emit phase12_stage2_metadata_integrity issue");
  assert.ok(issue.detail.includes("corruptMeta=1"));
  assert.ok(issue.detail.includes("unmigratedCashMonths=1"));

  const emailRes = await checkAndNotifySystemHealth({ dryRunEmail: true, persistState: false });
  assert.ok(emailRes.emailHtml.includes("corruptMeta=1"));

  // Dry-run backfill makes zero DB mutations
  const dryRep = await runPhase12Stage2Backfill({ apply: false, supabase: harness.supabase });
  assert.equal(dryRep.mode, "dry-run");
  assert.equal(dryRep.cashBreakdownsPending, 1);
  assert.equal(dryRep.cashBreakdownsUpdated, 0);
  assert.equal(harness.supabase.__getRows("pulse_cash_bank_balances").length, 0);
});
