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

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");
const { extractTypedKeyInfoFromGrids } = await import("../../services/tenantKeyInfoService.js");
const { NATIVE_INVOICE_DEFAULT_HEADERS } = await import("../../services/nativeAccountingPullService.js");
const { SYSTEM_VERSION } = await import("../../config/version.js");
const { findSlotWithTolerance_, getHeaderMap_ } = await import("../../services/nativeInvoiceAutomatorService.js");
const { runPureInvoiceSequenceDirect } = await import("../../services/automators/pureInvoiceAutomatorService.js");
const { resolveSupabaseSheetContext, invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const { resetInvoiceLineAllocationsSchemaStatusCache } = await import("../../services/invoiceLineAllocationsSchemaStatus.js");
const { computeSelectedRechargedLinesTotal } = await import("../../utils/jobItemsHelpers.js");
const { sanitizeTriageOptionsForNonAdmin_ } = await import("../../utils/helpers.js");

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const readRel = (rel) => fs.readFileSync(path.join(APP_ROOT, rel), "utf8");

function clearCaches() {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientYmLookupsCache();
  resetInvoiceLineAllocationsSchemaStatusCache();
}

function makeConfirmedHeaders() {
  const h = [];
  h[0] = "Client";
  h[1] = "Job name";
  h[2] = "Project code";
  h[3] = "Date conf";
  h[4] = "Lead src";
  h[5] = "VAT?";
  h[6] = "Project / retainer";
  h[7] = "Start date";
  h[8] = "End date";
  h[9] = "No end date?";
  h[10] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  h[11] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  h[12] = "Recharged expenses (excl VAT)";
  h[30] = "Uneven split";
  h[33] = "Direct costs - excl VAT";
  h[41] = "Project invoice 1 / monthly retainer (excl VAT)";
  h[42] = "Inv 1 ref";
  h[43] = "Inv 1 SEND date";
  h[44] = "Inv 1 days to pay";
  h[45] = "Inv 1 status";
  h[46] = "Inv 1 of which rechgd";
  h[47] = "Inv 1 cost month";
  h[48] = "Project invoice 2 (excl VAT)";
  h[49] = "Inv 2 ref";
  h[50] = "Inv 2 SEND date";
  h[51] = "Inv 2 days to pay";
  h[52] = "Inv 2 status";
  h[53] = "Inv 2 of which rechgd";
  h[54] = "Inv 2 cost month";
  h[55] = "Project invoice 3 (excl VAT)";
  h[56] = "Inv 3 ref";
  h[57] = "Inv 3 SEND date";
  h[58] = "Inv 3 days to pay";
  h[59] = "Inv 3 status";
  h[60] = "Inv 3 of which rechgd";
  h[61] = "Inv 3 cost month";
  return h;
}

function makeProjectRow({
  client = "Google",
  jobName = "Presentation to partners in Dec",
  projectCode = "cda089d2-4bc4-42cf-875f-875b19247f16",
  jobType = "Project",
  startDate = new Date(2026, 6, 15),
  endDate = new Date(2026, 11, 31),
  revenue = 3000,
  recharged = 0,
  unevenSplit = "",
  slots = [],
} = {}) {
  const row = [];
  row[0] = client;
  row[1] = jobName;
  row[2] = projectCode;
  row[5] = "Yes";
  row[6] = jobType;
  row[7] = startDate;
  row[8] = endDate;
  row[10] = revenue;
  row[11] = 0;
  row[12] = recharged;
  row[30] = unevenSplit;
  for (let s = 0; s < 3; s++) {
    const sl = slots[s];
    const base = 41 + s * 7;
    if (sl) {
      row[base] = sl.amount ?? "";
      row[base + 1] = sl.ref ?? "";
      row[base + 2] = sl.sendDate ?? "";
      row[base + 3] = sl.days ?? "";
      row[base + 4] = sl.status ?? "";
      row[base + 5] = sl.ofWhichRecharged ?? 0;
      row[base + 6] = sl.costMonth ?? "";
    }
  }
  return row;
}

function makePhase9Seed(base, { jobs = [], jobInvoices = [], accountingInvoices = [], series = [], periods = [] }) {
  const tables = structuredClone(base.tables);
  const tkiBase = extractTypedKeyInfoFromGrids({
    clientId: base.clientId,
    clientName: base.clientName,
    masterKeyInfoGrid: [],
    dataChgAlertGrid: [],
  });
  const invAppRows = [[], [], []];
  invAppRows[0][5] = "Full";
  invAppRows[1][0] = "ContactName";
  invAppRows[1][1] = "Reference";
  invAppRows[1][5] = "InvoiceNumber";
  invAppRows[1][6] = "Date";
  invAppRows[1][7] = "DueDate";
  invAppRows[1][10] = "Type";
  invAppRows[1][11] = "CurrencyCode";
  invAppRows[1][12] = "CurrencyRate";
  invAppRows[1][14] = "FullyPaidOnDate";
  invAppRows[1][15] = "Status";
  invAppRows[1][16] = "SentToContact";
  invAppRows[1][17] = "Total";
  invAppRows[1][18] = "SubTotal";
  invAppRows[1][19] = "TotalTax";

  tables.tenant_key_info = [{
    ...tkiBase,
    primary_currency: "GBP",
    accounting_tool: "Xero",
    fy_start_date: "1-Jan-2025",
    automation_config: {
      ...(tkiBase.automation_config || {}),
      invoices: {
        ...(tkiBase.automation_config?.invoices || {}),
        handlingMethod: "Look for slot",
        monthTolerance: "1",
        includeHalfThird: "Yes",
        autoMatchDrafts: "Yes",
        createInvoiceRowsRetainers: "No",
        defaultDaysToPay: "30",
        discrepancies: {
          missingInvoice: "Include",
          clientMismatch: "Include",
          invAmtMismatch: "Exclude",
          duplicateInvNo: "Ignore",
          statusMismatch: "Include",
          sentDateMismatch: "Include",
          fullyPaidMismatch: "Include",
        },
      },
    },
  }];
  tables.master_config_grids = (tables.master_config_grids || []).map((g) =>
    g?.grid_name === "inv_app_list_meta"
      ? { ...g, headers: [...NATIVE_INVOICE_DEFAULT_HEADERS], headerRows: invAppRows }
      : g
  );
  tables.pulse_retainer_series = series;
  tables.pulse_jobs = jobs;
  tables.pulse_retainer_periods = periods;
  tables.pulse_job_invoices = jobInvoices;
  tables.pulse_job_expenses = [];
  tables.accounting_invoices = accountingInvoices;
  return tables;
}

test("Cat270.1: SYSTEM_VERSION bumped to >= 3.219", () => {
  assert.match(SYSTEM_VERSION, /^\d+\.\d{3}$/);
  assert.ok(
    Number.parseFloat(SYSTEM_VERSION) >= 3.219,
    `Expected SYSTEM_VERSION >= 3.219, got ${SYSTEM_VERSION}`
  );
});

test("Cat270.2: findSlotWithTolerance_ fee-excl.-recharged auto-matching & safety guards", () => {
  const headers = makeConfirmedHeaders();
  const headerMap = getHeaderMap_(headers);

  // 2a. Exact BtB INV-0112 scenario (£5,364.22 total, £2,364.22 net recharged, £3,000 fee vs £3,000 job)
  const btbRow = makeProjectRow({
    slots: [{ amount: 3000, ref: "PLACE-INV-Dec-26-9539", sendDate: new Date(2026, 11, 31), days: 30, status: "" }],
  });
  const btbInv = {
    client: "Google Ireland Ltd",
    job: "Northern Europe Summit",
    invoiceNo: "INV-0112",
    totalExclVat: 5364.22,
    rechargedAmount: 2364.22,
    sentDate: new Date(2026, 11, 29),
    status: "Sent",
    rawStatus: "AUTHORISED",
    currency: "GBP",
    lineItems: [
      { description: "Presentation preparation + facilitation", amount: 3000, isRecharged: false },
      { description: "Travel expenses + Slido subscription", amount: 2613.02, isRecharged: true },
      { description: "Less: Credit to be received from BA for cancelled flight", amount: -248.8, isRecharged: true },
    ],
  };
  const btbMatch = findSlotWithTolerance_(btbInv, [headers, btbRow], headerMap, 1, "Yes", "GBP");
  assert.ok(btbMatch, "Expected BtB INV-0112 to match fee-excl.-recharged");
  assert.equal(btbMatch.row, 2);
  assert.equal(btbMatch.invSection, 1);
  assert.equal(btbMatch.matchType, "FullRechargedFee");
  assert.equal(btbMatch.matchedExclRecharged, true);

  // 2b. Pass 1 total-excl.-VAT takes precedence when job already carries £2,364.22 recharged
  const preRechRow = makeProjectRow({
    recharged: 2364.22,
    slots: [{ amount: 5364.22, ref: "PLACE-INV-Dec-26-9539", sendDate: new Date(2026, 11, 31), days: 30, status: "", ofWhichRecharged: 2364.22 }],
  });
  const pass1Match = findSlotWithTolerance_(btbInv, [headers, preRechRow], headerMap, 1, "Yes", "GBP");
  assert.equal(pass1Match?.matchType, "Full");
  assert.equal(Boolean(pass1Match?.matchedExclRecharged), false);

  // 2c. Partial pre-existing job recharged (£500 on job, £3,500 slot with £500 of_which_recharged -> fee £3,000)
  const partialRechRow = makeProjectRow({
    recharged: 500,
    slots: [{ amount: 3500, ref: "PLACE-INV-Dec-26-1111", sendDate: new Date(2026, 11, 31), days: 30, status: "", ofWhichRecharged: 500 }],
  });
  const partialMatch = findSlotWithTolerance_(btbInv, [headers, partialRechRow], headerMap, 1, "Yes", "GBP");
  assert.equal(partialMatch?.matchType, "FullRechargedFee");
  assert.equal(partialMatch?.matchedExclRecharged, true);

  // 2d. Fee capacity guard blocks double-invoicing an already fully invoiced £3,000 job
  const fullRow = makeProjectRow({
    slots: [
      { amount: 3000, ref: "INV-0100", sendDate: new Date(2026, 11, 1), days: 30, status: "Sent" },
      { amount: "", ref: "", sendDate: "" },
    ],
  });
  assert.equal(findSlotWithTolerance_(btbInv, [headers, fullRow], headerMap, 1, "Yes", "GBP"), null);

  // 2e. 100%-recharged invoice (£500 total, £500 recharged, £0 fee) does NOT falsely match
  const allRechInv = {
    ...btbInv,
    invoiceNo: "INV-0199",
    totalExclVat: 500,
    rechargedAmount: 500,
    lineItems: [{ description: "Pure travel recharge", amount: 500, isRecharged: true }],
  };
  assert.equal(findSlotWithTolerance_(allRechInv, [headers, btbRow], headerMap, 1, "Yes", "GBP"), null);

  // 2f. Multi-job Guard 1A still blocks invoices with distinct project codes
  const multiCodeRowA = makeProjectRow({ client: "Acme Ltd", jobName: "Alpha", projectCode: "AAA-101", revenue: 3000, slots: [{ amount: 3000, ref: "PLACE-INV-Dec-26-1", sendDate: new Date(2026, 11, 31) }] });
  const multiCodeRowB = makeProjectRow({ client: "Acme Ltd", jobName: "Beta", projectCode: "BBB-202", revenue: 2000, slots: [{ amount: 2000, ref: "PLACE-INV-Dec-26-2", sendDate: new Date(2026, 11, 31) }] });
  const multiCodeInv = {
    client: "Acme Ltd",
    job: "Combined",
    invoiceNo: "INV-0200",
    totalExclVat: 5400,
    rechargedAmount: 400,
    sentDate: new Date(2026, 11, 29),
    status: "Sent",
    currency: "GBP",
    lineItems: [
      { description: "AAA-101 fee", amount: 3000, isRecharged: false },
      { description: "BBB-202 fee", amount: 2000, isRecharged: false },
      { description: "Travel", amount: 400, isRecharged: true },
    ],
  };
  assert.equal(findSlotWithTolerance_(multiCodeInv, [headers, multiCodeRowA, multiCodeRowB], headerMap, 1, "Yes", "GBP"), null);

  // 2g. Split match Pass 2 fee-excl.-recharged (50% of £6,000 = £3,000 fee + £400 recharged = £3,400)
  const splitRow = makeProjectRow({
    client: "Google",
    jobName: "Big summit",
    revenue: 6000,
    slots: [],
  });
  const splitInv = {
    ...btbInv,
    invoiceNo: "INV-0205",
    totalExclVat: 3400,
    rechargedAmount: 400,
    lineItems: [
      { description: "Deposit 50%", amount: 3000, isRecharged: false },
      { description: "Venue deposit", amount: 400, isRecharged: true },
    ],
  };
  const splitMatch = findSlotWithTolerance_(splitInv, [headers, splitRow], headerMap, 1, "Yes", "GBP");
  assert.equal(splitMatch?.matchType, "HalfRechargedFee");
  assert.equal(splitMatch?.matchedExclRecharged, true);

  // 2h. Fixed retainer period slot matches without leapfrogging earlier uninvoiced period
  const retParent = makeProjectRow({
    client: "Google",
    jobName: "Monthly advisory",
    jobType: "Retainer",
    startDate: new Date(2026, 10, 1),
    endDate: new Date(2027, 11, 31),
    revenue: 3000,
  });
  const retNov = makeProjectRow({
    client: "Google",
    jobName: "Monthly advisory",
    jobType: "",
    startDate: "",
    endDate: "",
    revenue: "",
    slots: [{ amount: 3000, ref: "PLACE-INV-Nov-26-1", sendDate: new Date(2026, 10, 28) }],
  });
  const retDec = makeProjectRow({
    client: "Google",
    jobName: "Monthly advisory",
    jobType: "",
    startDate: "",
    endDate: "",
    revenue: "",
    slots: [{ amount: 3000, ref: "PLACE-INV-Dec-26-2", sendDate: new Date(2026, 11, 28) }],
  });
  const retInv = {
    ...btbInv,
    invoiceNo: "INV-0301",
    totalExclVat: 3500,
    rechargedAmount: 500,
    sentDate: new Date(2026, 11, 28),
    lineItems: [
      { description: "Monthly retainer", amount: 3000, isRecharged: false },
      { description: "Expenses", amount: 500, isRecharged: true },
    ],
  };
  // Nov is still uninvoiced with same fee (£3,000), so Dec must NOT leapfrog Nov
  const retBlocked = findSlotWithTolerance_(retInv, [headers, retParent, retNov, retDec], headerMap, 1, "Yes", "GBP");
  assert.equal(retBlocked?.row, 3, "Must match Nov (row 3) instead of leapfrogging to Dec (row 4)");
  assert.equal(retBlocked?.matchType, "FullRechargedFee");

  // 2i. Variable retainer Pass 1C updates revenue to fee only (not gross incl. recharged)
  const varParent = makeProjectRow({
    client: "Google",
    jobName: "Var retainer - Dec 2026",
    jobType: "Retainer",
    startDate: new Date(2026, 11, 1),
    endDate: new Date(2026, 11, 31),
    revenue: 2500,
    unevenSplit: "[VarRetainer] Var retainer | baseRev:2500 | baseDC:0 | end:31-Dec-2050 | day:28",
    slots: [{ amount: 2500, ref: "PLACE-INV-Dec-26-9", sendDate: new Date(2026, 11, 28) }],
  });
  const varInv = {
    client: "Google",
    job: "Var retainer Dec 2026",
    invoiceNo: "INV-0401",
    totalExclVat: 4200,
    rechargedAmount: 700,
    sentDate: new Date(2026, 11, 28),
    status: "Sent",
    currency: "GBP",
    lineItems: [
      { description: "Var retainer fee", amount: 3500, isRecharged: false },
      { description: "Travel", amount: 700, isRecharged: true },
    ],
  };
  const varMatch = findSlotWithTolerance_(varInv, [headers, varParent], headerMap, 1, "Yes", "GBP");
  assert.equal(varMatch?.matchType, "VariableRetainerAuto");
  assert.equal(varMatch?.updateRevenueTo, 3500);
  assert.equal(varMatch?.matchedExclRecharged, true);
});

test("Cat270.3: runPureInvoiceSequenceDirect updates slot & job.recharged_expenses without double-counting and respects formulas", async () => {
  // 3a. BtB INV-0112 end-to-end
  clearCaches();
  const base = buildPureRelationalPhase9TenantFixture();
  const clientId = base.clientId;
  const jobId = makeSyntheticUuid(27010001);
  const phId = makeSyntheticUuid(27020001);
  const acctInvId = makeSyntheticUuid(27030001);

  const seed = makePhase9Seed(base, {
    jobs: [
      {
        id: jobId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        sheet_row_num: 2,
        sheet_child_row_count: 0,
        sort_order: 0,
        customer_name: "Google",
        job_name: "Presentation to partners in Dec",
        project_code: "cda089d2-4bc4-42cf-875f-875b19247f16",
        job_type: "Project",
        revenue: 3000,
        direct_costs: 0,
        recharged_expenses: 0,
        vat_applicable: "Yes",
        start_date: "15-Jul-26",
        end_date: "31-Dec-26",
        no_end_date: false,
        raw_scalars: { "0": "Google", "1": "Presentation to partners in Dec", "17": 0, "32": 3000, "34": "Yes", "35": "Project" },
        extra_fields: {},
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      },
    ],
    jobInvoices: [
      {
        id: phId,
        client_id: clientId,
        client_name: base.clientName,
        job_id: jobId,
        row_offset: 0,
        slot_index: 0,
        slot_order: 0,
        amount: 3000,
        invoice_ref: "PLACE-INV-Dec-26-9539",
        send_date: "31-Dec-26",
        days_to_pay: 30,
        status: "",
        of_which_recharged: 0,
        cost_month: "",
        is_placeholder: true,
        raw_cells: [],
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      },
    ],
    accountingInvoices: [
      {
        id: acctInvId,
        client_id: clientId,
        client_name: base.clientName,
        external_id: "816a4191-0ba0-42ef-826b-4e97ce9d893f",
        invoice_number: "INV-0112",
        contact_name: "Google Ireland Ltd",
        reference: "Northern Europe Summit",
        description: "Northern Europe Summit",
        issue_date: "46385",
        due_date: "46395",
        fully_paid_date: "",
        status: "AUTHORISED",
        sent_to_contact: "true",
        sub_total: 5364.22,
        tax_total: 0,
        total: 5364.22,
        recharged_amount: 2364.22,
        currency_code: "GBP",
        currency_rate: 1,
        invoice_type: "ACCREC",
        record_kind: "invoice",
        sort_order: 1,
        sheet_row_num: 2,
        line_items: [
          { a: 3000, d: "Presentation preparation + facilitation", r: 0, ac: "200", an: "Sales", id: "l1" },
          { a: 2613.02, d: "Travel expenses + Slido subscription", r: 1, ac: "250", an: "Recharged Expenses", id: "l2" },
          { a: -248.8, d: "Less: Credit to be received from BA for cancelled flight", r: 1, ac: "250", an: "Recharged Expenses", id: "l3" },
        ],
      },
    ],
  });

  const harness = resetOfflineHarness({ supabaseSeed: seed });
  const ctx = await resolveSupabaseSheetContext({ clientName: base.clientName });
  await runPureInvoiceSequenceDirect(ctx, { skipPull: true, nowDate: new Date("2026-12-31T10:00:00Z") });

  const jobAfter = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === jobId);
  assert.equal(jobAfter.revenue, 3000, "Fee revenue must remain £3,000");
  assert.equal(jobAfter.recharged_expenses, 2364.22, "job.recharged_expenses must update to £2,364.22");
  assert.equal(jobAfter.raw_scalars?.["17"], 2364.22, "raw_scalars['17'] must stay synced");

  const invRows = harness.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === jobId);
  assert.equal(invRows.length, 1, "Gap re-audit must leave zero extra placeholders");
  assert.equal(invRows[0].invoice_ref, "INV-0112");
  assert.equal(invRows[0].amount, 5364.22);
  assert.equal(invRows[0].of_which_recharged, 2364.22);

  // 3b. Formula guard preserves job.field_formulas.recharged_expenses
  clearCaches();
  const fJobId = makeSyntheticUuid(27010002);
  const fPhId = makeSyntheticUuid(27020002);
  const fAcctId = makeSyntheticUuid(27030002);
  const fSeed = makePhase9Seed(base, {
    jobs: [
      {
        id: fJobId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        sheet_row_num: 2,
        sheet_child_row_count: 0,
        sort_order: 0,
        customer_name: "Google",
        job_name: "Formula job",
        job_type: "Project",
        revenue: 3000,
        direct_costs: 0,
        recharged_expenses: 0,
        vat_applicable: "Yes",
        start_date: "1-Dec-26",
        end_date: "31-Dec-26",
        no_end_date: false,
        raw_scalars: { "0": "Google", "1": "Formula job", "17": 0, "32": 3000 },
        extra_fields: {},
        custom_formulas: { "17": "=500+200" },
        cell_notes: {},
        field_formulas: { recharged_expenses: "=500+200" },
        field_notes: {},
        semantic_formulas: {},
      },
    ],
    jobInvoices: [
      {
        id: fPhId,
        client_id: clientId,
        client_name: base.clientName,
        job_id: fJobId,
        row_offset: 0,
        slot_index: 0,
        slot_order: 0,
        amount: 3000,
        invoice_ref: "PLACE-INV-Dec-26-7777",
        send_date: "31-Dec-26",
        days_to_pay: 30,
        status: "",
        of_which_recharged: 0,
        cost_month: "",
        is_placeholder: true,
        raw_cells: [],
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      },
    ],
    accountingInvoices: [
      {
        id: fAcctId,
        client_id: clientId,
        client_name: base.clientName,
        external_id: "formula-inv-ext",
        invoice_number: "INV-0555",
        contact_name: "Google",
        reference: "Formula job",
        issue_date: "46385",
        due_date: "46395",
        fully_paid_date: "",
        status: "AUTHORISED",
        sent_to_contact: "true",
        sub_total: 3700,
        tax_total: 0,
        total: 3700,
        recharged_amount: 700,
        currency_code: "GBP",
        currency_rate: 1,
        invoice_type: "ACCREC",
        record_kind: "invoice",
        sort_order: 1,
        sheet_row_num: 2,
        line_items: [
          { a: 3000, d: "Fee", r: 0, id: "fl1" },
          { a: 700, d: "Expenses", r: 1, id: "fl2" },
        ],
      },
    ],
  });
  const fHarness = resetOfflineHarness({ supabaseSeed: fSeed });
  const fCtx = await resolveSupabaseSheetContext({ clientName: base.clientName });
  await runPureInvoiceSequenceDirect(fCtx, { skipPull: true, nowDate: new Date("2026-12-31T10:00:00Z") });
  const fJobAfter = fHarness.supabase.__getRows("pulse_jobs").find((j) => j.id === fJobId);
  assert.equal(fJobAfter.field_formulas?.recharged_expenses, "=500+200", "Formula must be preserved");
  assert.equal(fJobAfter.recharged_expenses, 0, "Must not overwrite formula-driven recharged_expenses");

  // 3c. Sequential multi-invoice accumulation (0 -> 500 -> 1300 without double-counting)
  clearCaches();
  const mJobId = makeSyntheticUuid(27010003);
  const mSeed = makePhase9Seed(base, {
    jobs: [
      {
        id: mJobId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        sheet_row_num: 2,
        sheet_child_row_count: 0,
        sort_order: 0,
        customer_name: "Google",
        job_name: "Two stage project",
        job_type: "Project",
        revenue: 4000,
        direct_costs: 0,
        recharged_expenses: 0,
        vat_applicable: "Yes",
        start_date: "1-Dec-26",
        end_date: "31-Dec-26",
        no_end_date: false,
        raw_scalars: { "0": "Google", "1": "Two stage project", "17": 0, "32": 4000 },
        extra_fields: {},
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      },
    ],
    jobInvoices: [
      {
        id: makeSyntheticUuid(27020003),
        client_id: clientId,
        client_name: base.clientName,
        job_id: mJobId,
        row_offset: 0,
        slot_index: 0,
        slot_order: 0,
        amount: 2000,
        invoice_ref: "PLACE-INV-Dec-26-0001",
        send_date: "15-Dec-26",
        days_to_pay: 30,
        status: "",
        of_which_recharged: 0,
        is_placeholder: true,
        raw_cells: [],
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      },
      {
        id: makeSyntheticUuid(27020004),
        client_id: clientId,
        client_name: base.clientName,
        job_id: mJobId,
        row_offset: 0,
        slot_index: 1,
        slot_order: 1,
        amount: 2000,
        invoice_ref: "PLACE-INV-Dec-26-0002",
        send_date: "28-Dec-26",
        days_to_pay: 30,
        status: "",
        of_which_recharged: 0,
        is_placeholder: true,
        raw_cells: [],
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      },
    ],
    accountingInvoices: [
      {
        id: makeSyntheticUuid(27030003),
        client_id: clientId,
        client_name: base.clientName,
        external_id: "m-inv-1",
        invoice_number: "INV-0601",
        contact_name: "Google",
        reference: "Two stage project",
        issue_date: "46371",
        due_date: "46401",
        fully_paid_date: "",
        status: "AUTHORISED",
        sent_to_contact: "true",
        sub_total: 2500,
        tax_total: 0,
        total: 2500,
        recharged_amount: 500,
        currency_code: "GBP",
        currency_rate: 1,
        invoice_type: "ACCREC",
        record_kind: "invoice",
        sort_order: 1,
        sheet_row_num: 2,
        line_items: [{ a: 2000, d: "Stage 1", r: 0, id: "ml1" }, { a: 500, d: "Exp 1", r: 1, id: "ml2" }],
      },
      {
        id: makeSyntheticUuid(27030004),
        client_id: clientId,
        client_name: base.clientName,
        external_id: "m-inv-2",
        invoice_number: "INV-0602",
        contact_name: "Google",
        reference: "Two stage project",
        issue_date: "46384",
        due_date: "46414",
        fully_paid_date: "",
        status: "AUTHORISED",
        sent_to_contact: "true",
        sub_total: 2800,
        tax_total: 0,
        total: 2800,
        recharged_amount: 800,
        currency_code: "GBP",
        currency_rate: 1,
        invoice_type: "ACCREC",
        record_kind: "invoice",
        sort_order: 2,
        sheet_row_num: 3,
        line_items: [{ a: 2000, d: "Stage 2", r: 0, id: "ml3" }, { a: 800, d: "Exp 2", r: 1, id: "ml4" }],
      },
    ],
  });
  const mHarness = resetOfflineHarness({ supabaseSeed: mSeed });
  const mCtx = await resolveSupabaseSheetContext({ clientName: base.clientName });
  await runPureInvoiceSequenceDirect(mCtx, { skipPull: true, nowDate: new Date("2026-12-31T10:00:00Z") });
  const mJobAfter = mHarness.supabase.__getRows("pulse_jobs").find((j) => j.id === mJobId);
  assert.equal(mJobAfter.recharged_expenses, 1300, "Must accumulate to £1,300 without double-counting");
});

test("Cat270.4: computeSelectedRechargedLinesTotal & PlaceInvoiceModal netting", () => {
  const btbLines = [
    { description: "Presentation", amountGbp: 3000, isRecharged: false },
    { description: "Travel", amountGbp: 2613.02, isRecharged: true },
    { description: "BA flight credit", amountGbp: -248.8, isRecharged: true },
  ];
  assert.equal(computeSelectedRechargedLinesTotal(btbLines, new Set([1, 2]), 5364.22), 2364.22);
  assert.equal(computeSelectedRechargedLinesTotal(btbLines, new Set([1]), 5364.22), 2613.02);

  // Net-negative recharged lines on a sales invoice clamp to 0
  const negLines = [
    { amountGbp: 100, isRecharged: true },
    { amountGbp: -150, isRecharged: true },
  ];
  assert.equal(computeSelectedRechargedLinesTotal(negLines, new Set([0, 1]), 1000), 0);

  // Credit note returns positive magnitude for input box
  const cnLines = [
    { amountGbp: -600, isRecharged: true },
    { amountGbp: 100, isRecharged: true },
  ];
  assert.equal(computeSelectedRechargedLinesTotal(cnLines, new Set([0, 1]), -500), 500);

  const pimSrc = readRel("components/PlaceInvoiceModal.jsx");
  assert.ok(pimSrc.includes("computeSelectedRechargedLinesTotal("));
  assert.ok(pimSrc.includes("[isOpen, invoiceInitKey, job?.jobName, job?.client, hasClientMismatch]"));
});

test("Cat270.5: Alert screen & Triage wiring for missingInvoice Exclude and recharged quick-place", () => {
  const sweepSrc = readRel("services/triageSweepService.js");
  assert.ok(sweepSrc.includes("missingInvoiceAutoMatchExcluded"));

  const analyzerSrc = readRel("services/triageAnalyzerService.js");
  assert.ok(analyzerSrc.includes("buildMissingInvRechargedMatchDetails_"));
  assert.ok(analyzerSrc.includes("rechargedMatchChecked: true"));
  assert.ok(analyzerSrc.includes("rechargedMatchDetails"));
  assert.ok(analyzerSrc.includes("Place invoice & update recharged expenses"));
  assert.ok(analyzerSrc.includes("Missing invoices are set to exclude in this client's invoice automation settings."));
  assert.ok(
    analyzerSrc.includes("const tier2RechargedMatchDetails = buildMissingInvRechargedMatchDetails_("),
    "Tier 2 must always build rechargedMatchDetails so client-name updates always preview"
  );

  const hookSrc = readRel("hooks/useTriageEngine.js");
  assert.ok(hookSrc.includes("rechargedMatchChecked"));
  assert.ok(hookSrc.includes("missingInvoiceAutoMatchExcluded"));
  assert.ok(hookSrc.includes("o?.jobDetails?.clientName"));

  const selSrc = readRel("components/AlertSelectionView.jsx");
  assert.ok(selSrc.includes("Manual review (missing invoices excluded)"));

  const cardSrc = readRel("components/JobMatchCard.jsx");
  assert.ok(cardSrc.includes("Proposed match and actions"));
  assert.ok(cardSrc.includes("Detected recharged invoice lines"));
  assert.ok(cardSrc.includes("Actions that will be applied"));
  assert.ok(cardSrc.includes("willUpdateClientNameCard"));
  assert.ok(cardSrc.includes("Customise placement"));
  assert.ok(cardSrc.includes("onQuickPlace"));
  assert.ok(cardSrc.includes("overflowWrap: \"anywhere\""));

  const triSrc = readRel("components/TriageAnalysisView.jsx");
  assert.ok(triSrc.includes("handleQuickPlaceInvoiceOnJob"));
  assert.ok(triSrc.includes("onQuickPlace={isExpenseType ? undefined : handleQuickPlaceInvoiceOnJob}"));
  assert.ok(triSrc.includes("missingInvoiceExcluded={isMissingInvoiceExcluded}"));

  // Non-admin sanitizer strips spreadsheet terms from new matchAnalysis fields
  const [scrubbed] = sanitizeTriageOptionsForNonAdmin_([
    {
      matchAnalysis: {
        amountMatch: "Matches cell AP14 in Confirmed tab",
        whyItDidntAutoMatch: "Check DataChgAlert!B39 in Master sheet",
      },
    },
  ]);
  assert.equal(/cell|tab|Master sheet|DataChgAlert/i.test(scrubbed.matchAnalysis.amountMatch), false);
  assert.equal(/cell|tab|Master sheet|DataChgAlert/i.test(scrubbed.matchAnalysis.whyItDidntAutoMatch), false);
});
