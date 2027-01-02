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

const {
  resetOfflineHarness,
} = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");
const { extractTypedKeyInfoFromGrids } = await import("../../services/tenantKeyInfoService.js");
const { NATIVE_INVOICE_DEFAULT_HEADERS } = await import("../../services/nativeAccountingPullService.js");

const { findSlotWithTolerance_ } = await import("../../services/nativeInvoiceAutomatorService.js");
const {
  checkCreditAdjustedRetainerInvoicesFromEntities_,
  applyCreditAdjustedRetainerMatchOnRepo_,
} = await import("../../services/retainerCreditAdjustedInvoiceService.js");
const {
  computeRetainerMoveInvoicePreviewDirect,
  applyRetainerMoveInvoiceDirect,
} = await import("../../services/retainerMoveInvoiceService.js");
const {
  getAlertPriorityTier,
  getProactiveCardTitle,
  PROACTIVE_TYPE_LABELS,
  ADMIN_ONLY_PROACTIVE_TYPES,
} = await import("../../utils/helpers.js");
const { ALERT_TYPE_MANIFEST } = await import("../../services/relationalAlertsIdentityService.js");
const {
  invalidateSheetContextCache,
  resolveSupabaseSheetContext,
} = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const { resetInvoiceLineAllocationsSchemaStatusCache } = await import("../../services/invoiceLineAllocationsSchemaStatus.js");
const { runPureInvoiceSequenceDirect } = await import("../../services/automators/pureInvoiceAutomatorService.js");
const { preloadClientRelationalJobsBundle } = await import("../../services/relationalJobsService.js");
const { checkRetainerInvoicesFromEntities_ } = await import("../../services/proactiveEntityChecks.js");
const { buildProactiveFinancialImpactNote } = await import("../../utils/proactiveFinancialImpact.js");

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function makeConfirmedHeaders() {
  const h = new Array(105).fill("");
  h[0] = "Client";
  h[1] = "Job name";
  h[2] = "Project code";
  h[17] = "Recharged expenses (excl VAT)";
  h[30] = "Uneven split";
  h[32] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  h[33] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  h[34] = "VAT?";
  h[35] = "Project / retainer";
  h[37] = "Start date";
  h[38] = "End date";
  h[41] = "Project invoice 1 / monthly retainer (excl VAT)";
  h[42] = "Inv 1 ref";
  h[43] = "Inv 1 SEND date";
  h[44] = "Inv 1 days to pay";
  h[45] = "Inv 1 status";
  h[48] = "Project invoice 2 (excl VAT)";
  h[49] = "Inv 2 ref";
  h[50] = "Inv 2 SEND date";
  h[51] = "Inv 2 days to pay";
  h[52] = "Inv 2 status";
  h[55] = "Project invoice 3 (excl VAT)";
  h[56] = "Inv 3 ref";
  h[57] = "Inv 3 SEND date";
  h[58] = "Inv 3 days to pay";
  h[59] = "Inv 3 status";
  return h;
}

function makeFixedRetainerRows(headers) {
  const parent = new Array(headers.length).fill("");
  parent[0] = "THE OXFORD BOYS LIMITED";
  parent[1] = "Samuel Windsor support retainer (Oct 26-)";
  parent[32] = 2500;
  parent[34] = "Yes";
  parent[35] = "Retainer";
  parent[37] = "2026-10-01";
  parent[38] = "2050-12-31";

  const childOct = new Array(headers.length).fill("");
  childOct[0] = "THE OXFORD BOYS LIMITED";
  childOct[1] = "Samuel Windsor support retainer (Oct 26-)";
  childOct[41] = 2500;
  childOct[42] = "INV-1900";
  childOct[43] = "2026-10-25";
  childOct[45] = "Paid";

  const childNov = new Array(headers.length).fill("");
  childNov[0] = "THE OXFORD BOYS LIMITED";
  childNov[1] = "Samuel Windsor support retainer (Oct 26-)";
  childNov[41] = 2000;
  childNov[42] = "INV-1977";
  childNov[43] = "2026-11-25";
  childNov[45] = "Sent";

  const childDec = new Array(headers.length).fill("");
  childDec[0] = "THE OXFORD BOYS LIMITED";
  childDec[1] = "Samuel Windsor support retainer (Oct 26-)";
  childDec[41] = 2500;
  childDec[42] = "";
  childDec[43] = "2026-12-25";

  return [headers, parent, childOct, childNov, childDec];
}

function clearCaches() {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientYmLookupsCache();
  resetInvoiceLineAllocationsSchemaStatusCache();
}

test("Cat267.1: retainer_credit_adjusted_invoice is registered as non-admin info alert", () => {
  assert.equal(
    PROACTIVE_TYPE_LABELS.retainer_credit_adjusted_invoice,
    "Retainer invoice matched with credit adjustment"
  );
  assert.equal(ADMIN_ONLY_PROACTIVE_TYPES.has("retainer_credit_adjusted_invoice"), false);
  assert.equal(getAlertPriorityTier("retainer_credit_adjusted_invoice"), "info");
  assert.equal(ALERT_TYPE_MANIFEST.retainer_credit_adjusted_invoice.category, "proactive");
  assert.equal(ALERT_TYPE_MANIFEST.retainer_credit_adjusted_invoice.adminOnly, false);
  assert.equal(
    getProactiveCardTitle({ alertType: "retainer_credit_adjusted_invoice", invoiceRef: "INV-2028", periodLabel: "Dec 2026" }, false),
    "Retainer invoice #INV-2028 matched with credit adjustment (Dec 2026)"
  );
});

test("Cat267.2: findSlotWithTolerance_ matches INV-2028 (+2500 / -500 = 2000 net) to fixed retainer Dec 26 child slot", () => {
  const headers = makeConfirmedHeaders();
  const data = makeFixedRetainerRows(headers);
  const headerMap = {};
  headers.forEach((h, i) => {
    if (h) headerMap[h] = i;
  });

  const inv2028 = {
    client: "THE OXFORD BOYS LIMITED",
    job: "Klaviyo Support",
    invoiceNo: "INV-2028",
    totalExclVat: 2000,
    sentDate: "2026-12-25",
    status: "Sent",
    currency: "GBP",
    lineItems: [
      { id: "li-1", description: "Klaviyo Support", amount: 2500, isRecharged: false },
      { id: "li-2", description: "Credit - SMS issue", amount: -500, isRecharged: false },
    ],
  };

  const match = findSlotWithTolerance_(inv2028, data, headerMap, 1, "Yes", "GBP");
  assert.ok(match, "Expected INV-2028 to match Dec 2026 retainer slot");
  assert.equal(match.row, 5);
  assert.equal(match.invSection, 1);
  assert.equal(match.matchType, "RetainerCreditAdjusted");
  assert.equal(match.creditAdjustedMeta.standardRetainerFee, 2500);
  assert.equal(match.creditAdjustedMeta.creditAmount, -500);
  assert.equal(match.creditAdjustedMeta.netFeeAmount, 2000);
  assert.deepEqual(match.creditAdjustedMeta.creditLineDescriptions, ["Credit - SMS issue"]);
});

test("Cat267.3: safety guards reject extra positive ad-hoc work, foreign credit project code, and ambiguous ties", () => {
  const headers = makeConfirmedHeaders();
  const data = makeFixedRetainerRows(headers);
  const headerMap = {};
  headers.forEach((h, i) => {
    if (h) headerMap[h] = i;
  });

  // Extra positive ad-hoc work: +2500 + 800 - 500 = 2800 (positiveFeeSum = 3300 != 2500)
  const extraWorkInv = {
    client: "THE OXFORD BOYS LIMITED",
    job: "Klaviyo Support",
    invoiceNo: "INV-3001",
    totalExclVat: 2800,
    sentDate: "2026-12-25",
    status: "Sent",
    currency: "GBP",
    lineItems: [
      { id: "li-1", description: "Klaviyo Support", amount: 2500, isRecharged: false },
      { id: "li-2", description: "Extra email templates", amount: 800, isRecharged: false },
      { id: "li-3", description: "Credit - SMS issue", amount: -500, isRecharged: false },
    ],
  };
  assert.equal(findSlotWithTolerance_(extraWorkInv, data, headerMap, 1, "Yes", "GBP"), null);

  // Ambiguous tie: two identical unhinted retainers for the same client at £2,500
  const tieData = makeFixedRetainerRows(headers);
  const p2 = [...tieData[1]];
  p2[1] = "Second support retainer";
  const c2 = [...tieData[4]];
  c2[1] = "Second support retainer";
  tieData.push(p2, c2);
  const tieInv = {
    client: "THE OXFORD BOYS LIMITED",
    job: "Klaviyo Support",
    invoiceNo: "INV-3002",
    totalExclVat: 2000,
    sentDate: "2026-12-25",
    status: "Sent",
    currency: "GBP",
    lineItems: [
      { id: "li-1", description: "Klaviyo Support", amount: 2500, isRecharged: false },
      { id: "li-2", description: "Credit - SMS issue", amount: -500, isRecharged: false },
    ],
  };
  assert.equal(findSlotWithTolerance_(tieInv, tieData, headerMap, 1, "Yes", "GBP"), null);

  // Foreign project code in negative credit line
  const codeData = makeFixedRetainerRows(headers);
  const otherProj = new Array(headers.length).fill("");
  otherProj[0] = "THE OXFORD BOYS LIMITED";
  otherProj[1] = "Other project";
  otherProj[2] = "PRJ-999";
  otherProj[32] = 5000;
  otherProj[35] = "Project";
  otherProj[37] = "2026-12-01";
  otherProj[38] = "2026-12-31";
  codeData.push(otherProj);
  const foreignCreditInv = {
    client: "THE OXFORD BOYS LIMITED",
    job: "Klaviyo Support",
    invoiceNo: "INV-3003",
    totalExclVat: 2000,
    sentDate: "2026-12-25",
    status: "Sent",
    currency: "GBP",
    lineItems: [
      { id: "li-1", description: "Klaviyo Support", amount: 2500, isRecharged: false },
      { id: "li-2", description: "Credit for PRJ-999", amount: -500, isRecharged: false },
    ],
  };
  assert.equal(findSlotWithTolerance_(foreignCreditInv, codeData, headerMap, 1, "Yes", "GBP"), null);
});

test("Cat267.4: variable retainer credit-adjusted match updates month revenue and sets override:rev preserving baseRev", () => {
  const headers = makeConfirmedHeaders();
  const varRow = new Array(headers.length).fill("");
  varRow[0] = "Acme Co";
  varRow[1] = "Acme Retainer - Dec 2026";
  varRow[30] = "[VarRetainer] Acme Retainer | baseRev:2500 | baseDC:0 | end:31-Dec-2050 | day:28";
  varRow[32] = 2500;
  varRow[34] = "Yes";
  varRow[35] = "Retainer";
  varRow[37] = "2026-12-01";
  varRow[38] = "2026-12-31";
  varRow[41] = 2500;
  varRow[42] = "PLACE-INV-DEC26";
  varRow[43] = "2026-12-28";

  const headerMap = {};
  headers.forEach((h, i) => {
    if (h) headerMap[h] = i;
  });
  const inv = {
    client: "Acme Co",
    job: "Acme Retainer",
    invoiceNo: "INV-4001",
    totalExclVat: 2000,
    sentDate: "2026-12-25",
    status: "Sent",
    currency: "GBP",
    lineItems: [
      { id: "li-1", description: "Acme Retainer", amount: 2500, isRecharged: false },
      { id: "li-2", description: "Credit adjustment", amount: -500, isRecharged: false },
    ],
  };

  const match = findSlotWithTolerance_(inv, [headers, varRow], headerMap, 1, "Yes", "GBP");
  assert.ok(match);
  assert.equal(match.matchType, "RetainerCreditAdjusted");
  assert.equal(match.creditAdjustedMeta.isVariableRetainer, true);

  const upsertedJobs = [];
  const upsertedInvs = [];
  const jobObj = {
    id: "job-var-1",
    customer_name: "Acme Co",
    job_name: "Acme Retainer - Dec 2026",
    retainer_period_ym: "2026-12",
    revenue: 2500,
    direct_costs: 0,
    uneven_split: varRow[30],
    raw_scalars: { "30": varRow[30] },
    start_date: "1-Dec-26",
    field_formulas: {},
    custom_formulas: {},
  };
  const invObj = { id: "inv-var-1", amount: 2000, invoice_ref: "INV-4001", of_which_recharged: 0, field_notes: {} };
  const fakeRepo = {
    clientName: "Test Client",
    syncJobRawScalars: () => {},
    upsertJob: (_t, j) => upsertedJobs.push(j),
    upsertInvoice: (i) => upsertedInvs.push(i),
    getPeriodsForJob: () => [],
    getInvoicesForJob: () => [invObj],
  };
  const res = applyCreditAdjustedRetainerMatchOnRepo_(fakeRepo, {
    job: jobObj,
    rowOffset: 0,
    inv: invObj,
    creditAdjustedMeta: match.creditAdjustedMeta,
    canonicalRef: "INV-4001",
    sentStr: "25-Dec-26",
    srcStatus: "Sent",
    nowDate: new Date("2026-12-30T12:00:00Z"),
  });

  assert.equal(jobObj.revenue, 2000);
  assert.ok(jobObj.uneven_split.includes("baseRev:2500"));
  assert.ok(jobObj.uneven_split.includes("override:rev"));
  assert.equal(res.alertItem?.alertType, "retainer_credit_adjusted_invoice");
  assert.ok(upsertedJobs.length === 1);
  assert.ok(upsertedInvs.length === 1);
});

function makePhase9Seed(base, {
  jobs = [],
  series = [],
  periods = [],
  jobInvoices = [],
  accountingInvoices = [],
  handlingMethod = "Look then create",
} = {}) {
  const tables = JSON.parse(JSON.stringify(base.tables));
  const alert = Array.from({ length: 55 }, () => new Array(10).fill(""));
  alert[38][1] = "Include";
  alert[38][3] = handlingMethod;
  alert[38][5] = 1;
  alert[38][7] = "Yes";
  alert[39][0] = "Client mismatch"; alert[39][1] = "Include";
  alert[40][0] = "Inv amt mismatch?"; alert[40][1] = "Exclude";
  alert[41][0] = "Sent date mismatch?"; alert[41][1] = "Include";
  alert[42][0] = "Duplicate inv no ?"; alert[42][1] = "Ignore";
  alert[43][0] = "Fully paid on mismatch?"; alert[43][1] = "Include";
  alert[44][0] = "Status mismatch?"; alert[44][1] = "Include";
  alert[46][1] = "No";
  alert[49][1] = "50-50";
  alert[50][1] = 28;
  alert[51][1] = 30;
  const invAppRows = Array.from({ length: 4 }, () => new Array(90).fill(""));
  invAppRows[0][5] = "Full";
  invAppRows[0][78] = "Yes";
  const prevTki = tables.tenant_key_info?.[0] || {
    client_id: base.clientId,
    client_name: base.clientName,
    normalized_key: base.clientName.toLowerCase(),
  };
  const extracted = extractTypedKeyInfoFromGrids({
    clientId: base.clientId,
    clientName: base.clientName,
    keyInfoGrid: [],
    alertGrid: alert,
    existing: prevTki,
  });
  tables.clients = (tables.clients || []).map((c) => ({
    ...c,
    sheet_bridge_mode: "off",
    metadata: {
      ...(c.metadata || {}),
      stage1_read_mode: "pure_entity",
      stage2_write_mode: "pure_entity",
      stage3_automator_mode: "pure_entity",
      sheet_bridge_mode: "off",
    },
  }));
  tables.tenant_key_info = [{
    ...prevTki,
    ...extracted,
    fy_start_date: prevTki.fy_start_date || "1-Apr-2026",
    invoice_method: "Whole",
    primary_currency: "GBP",
    automation_config: {
      ...(prevTki.automation_config || {}),
      ...(extracted.automation_config || {}),
      invoiceNumberFormatting: "Full",
      invoices: {
        ...(extracted.automation_config?.invoices || {}),
        handlingMethod,
        monthTolerance: "1",
        autoMatchDrafts: "Yes",
        includeHalfThird: "Yes",
        createInvoiceRowsRetainers: "Yes",
        defaultDaysToPay: "30",
        discrepancies: {
          clientMismatch: "Include",
          duplicateInvNo: "Ignore",
          invAmtMismatch: "Exclude",
          missingInvoice: "Include",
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

test("Cat267.5: runPureInvoiceSequenceDirect auto-matches INV-2028 on fixed retainer without creating duplicate job and emits info alert", async () => {
  clearCaches();
  const base = buildPureRelationalPhase9TenantFixture();
  const clientId = base.clientId;
  const retJobId = makeSyntheticUuid(26710001);
  const seriesId = makeSyntheticUuid(26720001);
  const pDecId = makeSyntheticUuid(26730001);
  const pJanId = makeSyntheticUuid(26730002);
  const acctInvId = makeSyntheticUuid(26740001);

  const seed = makePhase9Seed(base, {
    series: [
      {
        id: seriesId,
        client_id: clientId,
        client_name: base.clientName,
        series_key: "oxford-sw",
        customer_name: "THE OXFORD BOYS LIMITED",
        job_name: "Samuel Windsor support retainer (Oct 26-)",
        billing_interval_months: 1,
        monthly_revenue: 2500,
        status: "active",
      },
    ],
    jobs: [
      {
        id: retJobId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        retainer_series_id: seriesId,
        sheet_row_num: 2,
        sheet_child_row_count: 2,
        sort_order: 0,
        customer_name: "THE OXFORD BOYS LIMITED",
        job_name: "Samuel Windsor support retainer (Oct 26-)",
        job_type: "Retainer",
        revenue: 2500,
        direct_costs: 0,
        recharged_expenses: 0,
        vat_applicable: "Yes",
        start_date: "1-Dec-26",
        end_date: "31-Dec-50",
        no_end_date: true,
        raw_scalars: { "32": 2500, "34": "Yes", "35": "Retainer" },
        extra_fields: {},
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
        semantic_formulas: {},
      },
    ],
    periods: [
      {
        id: pDecId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        retainer_series_id: seriesId,
        job_id: retJobId,
        period_index: 0,
        period_ym: "2026-12",
        customer_name: "THE OXFORD BOYS LIMITED",
        job_name: "Samuel Windsor support retainer (Oct 26-)",
        revenue: 0,
        direct_costs: 0,
        metadata: { sourceRowOffset: 1 },
      },
      {
        id: pJanId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        retainer_series_id: seriesId,
        job_id: retJobId,
        period_index: 1,
        period_ym: "2027-01",
        customer_name: "THE OXFORD BOYS LIMITED",
        job_name: "Samuel Windsor support retainer (Oct 26-)",
        revenue: 0,
        direct_costs: 0,
        metadata: { sourceRowOffset: 2 },
      },
    ],
    jobInvoices: [
      {
        id: makeSyntheticUuid(26750001),
        client_id: clientId,
        client_name: base.clientName,
        job_id: retJobId,
        retainer_period_id: pDecId,
        row_offset: 1,
        slot_index: 0,
        slot_order: 3,
        amount: 2500,
        invoice_ref: "",
        send_date: "25-Dec-26",
        days_to_pay: 30,
        status: "",
        of_which_recharged: 0,
        is_placeholder: true,
        raw_cells: [2500, "", "25-Dec-26", 30, "", 0, ""],
        field_notes: {},
      },
      {
        id: makeSyntheticUuid(26750002),
        client_id: clientId,
        client_name: base.clientName,
        job_id: retJobId,
        retainer_period_id: pJanId,
        row_offset: 2,
        slot_index: 0,
        slot_order: 6,
        amount: 2500,
        invoice_ref: "",
        send_date: "25-Jan-27",
        days_to_pay: 30,
        status: "",
        of_which_recharged: 0,
        is_placeholder: true,
        raw_cells: [2500, "", "25-Jan-27", 30, "", 0, ""],
        field_notes: {},
      },
    ],
    accountingInvoices: [
      {
        id: acctInvId,
        client_id: clientId,
        client_name: base.clientName,
        external_id: "xero-inv-2028",
        record_kind: "invoice",
        invoice_number: "INV-2028",
        contact_name: "THE OXFORD BOYS LIMITED",
        description: "Klaviyo Support",
        reference: "Klaviyo Support",
        issue_date: "2026-12-25",
        due_date: "2027-01-22",
        fully_paid_date: "",
        status: "AUTHORISED",
        invoice_type: "ACCREC",
        sub_total: 2000,
        tax_total: 400,
        total: 2400,
        recharged_amount: 0,
        currency_code: "GBP",
        currency_rate: 1,
        line_items: [
          { id: "li-2500", a: 2500, d: "Klaviyo Support", r: 0, t: 500 },
          { id: "li-cred", a: -500, d: "Credit - SMS issue", r: 0, t: -100 },
        ],
      },
    ],
  });

  const harness = resetOfflineHarness({ supabaseSeed: seed });
  const ctx = await resolveSupabaseSheetContext({ clientName: base.clientName });
  await runPureInvoiceSequenceDirect(ctx, {
    skipPull: true,
    nowDate: new Date("2026-12-30T12:00:00Z"),
  });

  const allJobs = harness.supabase.__getRows("pulse_jobs");
  assert.equal(allJobs.length, 1, "Must NOT create a standalone Klaviyo Support job");
  const retJob = allJobs[0];
  assert.equal(retJob.revenue, 2500, "Ongoing retainer fee must stay £2,500");
  assert.equal(retJob.extra_fields?._periodRevenueOverrides?.["0"]?.amount, 2000, "Dec 2026 override must be £2,000");

  const allInvs = harness.supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === retJobId);
  const decInv = allInvs.find((i) => i.row_offset === 1);
  assert.equal(decInv?.invoice_ref, "INV-2028");
  assert.equal(decInv?.amount, 2000);
  assert.equal(decInv?.is_placeholder, false);
  assert.equal(decInv?.field_notes?._creditAdjustedRetainerMatch?.invoiceRef, "INV-2028");

  const jobsBundle = await preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: false });
  const proactiveBundle = {
    ...jobsBundle,
    confirmedJobs: jobsBundle.jobsByTab?.Confirmed || [],
    pipelineJobs: [],
    seriesById: jobsBundle.relLookup?.seriesById || new Map(),
    bridgeByTab: jobsBundle.bridgeLayoutByTab || {},
  };
  const checkAlerts = checkCreditAdjustedRetainerInvoicesFromEntities_(base.clientName, {
    now: new Date("2026-12-30T12:00:00Z"),
    relationalBundle: proactiveBundle,
  });
  assert.equal(checkAlerts.length, 1);
  assert.equal(checkAlerts[0].alertType, "retainer_credit_adjusted_invoice");
  assert.equal(checkAlerts[0].severity, "info");
  assert.equal(checkAlerts[0].periodLabel, "Dec 2026");
  assert.equal(checkAlerts[0].standardFee, "2500.00");
  assert.equal(checkAlerts[0].creditAmount, "-500.00");
});

test("Cat267.6: computeRetainerMoveInvoicePreviewDirect & applyRetainerMoveInvoiceDirect move single-invoice job and delete standalone source", async () => {
  clearCaches();
  const base = buildPureRelationalPhase9TenantFixture();
  const clientId = base.clientId;
  const retJobId = makeSyntheticUuid(26760001);
  const srcJobId = makeSyntheticUuid(26760002);
  const seriesId = makeSyntheticUuid(26760003);
  const pDecId = makeSyntheticUuid(26760004);
  const srcInvId = makeSyntheticUuid(26760005);
  const acctInvId = makeSyntheticUuid(26760006);

  const seed = makePhase9Seed(base, {
    series: [
      {
        id: seriesId,
        client_id: clientId,
        client_name: base.clientName,
        series_key: "oxford-sw",
        customer_name: "THE OXFORD BOYS LIMITED",
        job_name: "Samuel Windsor support retainer (Oct 26-)",
        billing_interval_months: 1,
        monthly_revenue: 2500,
        status: "active",
      },
    ],
    jobs: [
      {
        id: retJobId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        retainer_series_id: seriesId,
        sheet_row_num: 2,
        sheet_child_row_count: 1,
        sort_order: 0,
        customer_name: "THE OXFORD BOYS LIMITED",
        job_name: "Samuel Windsor support retainer (Oct 26-)",
        job_type: "Retainer",
        revenue: 2500,
        start_date: "1-Dec-26",
        end_date: "31-Dec-50",
        no_end_date: true,
        vat_applicable: "Yes",
        extra_fields: {},
      },
      {
        id: srcJobId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        sheet_row_num: 10,
        sheet_child_row_count: 0,
        sort_order: 1,
        customer_name: "THE OXFORD BOYS LIMITED",
        job_name: "Klaviyo Support",
        job_type: "Project",
        revenue: 2000,
        start_date: "1-Dec-26",
        end_date: "31-Dec-26",
        vat_applicable: "Yes",
        extra_fields: {},
      },
    ],
    periods: [
      {
        id: pDecId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        retainer_series_id: seriesId,
        job_id: retJobId,
        period_index: 0,
        period_ym: "2026-12",
        customer_name: "THE OXFORD BOYS LIMITED",
        job_name: "Samuel Windsor support retainer (Oct 26-)",
        revenue: 0,
        direct_costs: 0,
        metadata: { sourceRowOffset: 1 },
      },
    ],
    jobInvoices: [
      {
        id: makeSyntheticUuid(26760007),
        client_id: clientId,
        client_name: base.clientName,
        job_id: retJobId,
        retainer_period_id: pDecId,
        row_offset: 1,
        slot_index: 0,
        slot_order: 3,
        amount: 2500,
        invoice_ref: "",
        send_date: "25-Dec-26",
        days_to_pay: 30,
        status: "",
        is_placeholder: true,
        raw_cells: [2500, "", "25-Dec-26", 30, "", 0, ""],
      },
      {
        id: srcInvId,
        client_id: clientId,
        client_name: base.clientName,
        job_id: srcJobId,
        accounting_invoice_id: acctInvId,
        row_offset: 0,
        slot_index: 0,
        slot_order: 0,
        amount: 2000,
        invoice_ref: "INV-2028",
        send_date: "25-Dec-26",
        days_to_pay: 28,
        status: "Sent",
        is_placeholder: false,
        raw_cells: [2000, "INV-2028", "25-Dec-26", 28, "Sent", 0, ""],
      },
    ],
    accountingInvoices: [
      {
        id: acctInvId,
        client_id: clientId,
        client_name: base.clientName,
        record_kind: "invoice",
        invoice_number: "INV-2028",
        contact_name: "THE OXFORD BOYS LIMITED",
        issue_date: "2026-12-25",
        due_date: "2027-01-22",
        status: "AUTHORISED",
        sub_total: 2000,
        tax_total: 400,
        recharged_amount: 0,
        line_items: [
          { id: "li-1", a: 2500, d: "Klaviyo Support", r: 0 },
          { id: "li-2", a: -500, d: "Credit - SMS issue", r: 0 },
        ],
      },
    ],
  });

  const harness = resetOfflineHarness({ supabaseSeed: seed });

  const preview = await computeRetainerMoveInvoicePreviewDirect({
    clientId,
    clientName: base.clientName,
    jobUuid: retJobId,
    possibleMatchInvoiceNo: "INV-2028",
    possibleMatchAmount: 2000,
    possibleMatchSentDate: "25-Dec-26",
    possibleMatchConfirmedRow: 10,
  });
  assert.equal(preview.success, true);
  assert.equal(preview.periodLabel, "Dec 2026");
  assert.equal(preview.amountDiffers, true);
  assert.equal(preview.defaultOverridePeriodRevenue, true);
  assert.equal(preview.sourceJobInfo?.willDeleteSourceJob, true);

  const applied = await applyRetainerMoveInvoiceDirect({
    clientId,
    clientName: base.clientName,
    jobUuid: retJobId,
    retainerPeriodId: preview.retainerPeriodId,
    targetRowOffset: preview.targetRowOffset,
    targetPeriodIndex: preview.targetPeriodIndex,
    targetPeriodYm: preview.targetPeriodYm,
    invoiceNo: preview.invoiceNo,
    invoiceAmount: preview.invoiceAmount,
    invoiceSentDate: preview.invoiceSentDate,
    invoiceStatus: preview.invoiceStatus,
    overridePeriodRevenue: true,
    sourceJobUuid: preview.sourceJobInfo.jobUuid,
    sourceInvoiceUuid: preview.sourceJobInfo.invoiceUuid,
    sourceConfirmedRow: preview.sourceJobInfo.confirmedRow,
    sourceSlotNum: preview.sourceJobInfo.slotNum,
    isSysAdmin: true,
  });
  assert.equal(applied.success, true);
  assert.equal(applied.deletedSourceJob, true);
  assert.equal(applied.periodRevenueUpdated, true);

  const remJobs = harness.supabase.__getRows("pulse_jobs");
  assert.equal(remJobs.length, 1);
  assert.equal(remJobs[0].id, retJobId);
  assert.equal(remJobs[0].revenue, 2500);
  assert.equal(remJobs[0].extra_fields?._periodRevenueOverrides?.["0"]?.amount, 2000);
});

test("Cat267.7: multi-invoice source job preserves source job and unattached invoice attaches cleanly", async () => {
  clearCaches();
  const base = buildPureRelationalPhase9TenantFixture();
  const clientId = base.clientId;
  const retJobId = makeSyntheticUuid(26770001);
  const srcJobId = makeSyntheticUuid(26770002);
  const pDecId = makeSyntheticUuid(26770003);
  const acctInvId = makeSyntheticUuid(26770004);

  const seed = makePhase9Seed(base, {
    jobs: [
      {
        id: retJobId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        sheet_row_num: 2,
        sheet_child_row_count: 1,
        sort_order: 0,
        customer_name: "THE OXFORD BOYS LIMITED",
        job_name: "Samuel Windsor support retainer",
        job_type: "Retainer",
        revenue: 2500,
        start_date: "1-Dec-26",
        end_date: "31-Dec-50",
        no_end_date: true,
        vat_applicable: "Yes",
      },
      {
        id: srcJobId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        sheet_row_num: 12,
        sheet_child_row_count: 0,
        sort_order: 1,
        customer_name: "THE OXFORD BOYS LIMITED",
        job_name: "Mixed project",
        job_type: "Project",
        revenue: 4000,
        start_date: "1-Dec-26",
        end_date: "31-Dec-26",
        vat_applicable: "Yes",
      },
    ],
    periods: [
      {
        id: pDecId,
        client_id: clientId,
        client_name: base.clientName,
        tab_type: "confirmed",
        job_id: retJobId,
        period_index: 0,
        period_ym: "2026-12",
        revenue: 0,
        direct_costs: 0,
        metadata: { sourceRowOffset: 1 },
      },
    ],
    jobInvoices: [
      {
        id: makeSyntheticUuid(26770005),
        client_id: clientId,
        client_name: base.clientName,
        job_id: srcJobId,
        accounting_invoice_id: acctInvId,
        row_offset: 0,
        slot_index: 0,
        amount: 2000,
        invoice_ref: "INV-2028",
        send_date: "25-Dec-26",
        status: "Sent",
        is_placeholder: false,
      },
      {
        id: makeSyntheticUuid(26770006),
        client_id: clientId,
        client_name: base.clientName,
        job_id: srcJobId,
        row_offset: 0,
        slot_index: 1,
        amount: 2000,
        invoice_ref: "INV-2029",
        send_date: "28-Dec-26",
        status: "Sent",
        is_placeholder: false,
      },
    ],
    accountingInvoices: [
      {
        id: acctInvId,
        client_id: clientId,
        client_name: base.clientName,
        record_kind: "invoice",
        invoice_number: "INV-2028",
        contact_name: "THE OXFORD BOYS LIMITED",
        issue_date: "2026-12-25",
        status: "AUTHORISED",
        sub_total: 2000,
        tax_total: 400,
        recharged_amount: 0,
        line_items: [],
      },
      {
        id: makeSyntheticUuid(26770007),
        client_id: clientId,
        client_name: base.clientName,
        record_kind: "invoice",
        invoice_number: "INV-UNATTACHED",
        contact_name: "THE OXFORD BOYS LIMITED",
        issue_date: "2026-12-25",
        status: "AUTHORISED",
        sub_total: 2500,
        tax_total: 500,
        recharged_amount: 0,
        line_items: [],
      },
    ],
  });

  resetOfflineHarness({ supabaseSeed: seed });

  const multiPreview = await computeRetainerMoveInvoicePreviewDirect({
    clientId,
    clientName: base.clientName,
    jobUuid: retJobId,
    possibleMatchInvoiceNo: "INV-2028",
    possibleMatchConfirmedRow: 12,
  });
  assert.equal(multiPreview.sourceJobInfo?.willDeleteSourceJob, false);

  const unattachedApplied = await applyRetainerMoveInvoiceDirect({
    clientId,
    clientName: base.clientName,
    jobUuid: retJobId,
    retainerPeriodId: pDecId,
    targetRowOffset: 1,
    targetPeriodIndex: 0,
    targetPeriodYm: "2026-12",
    invoiceNo: "INV-UNATTACHED",
    invoiceAmount: 2500,
    invoiceSentDate: "25-Dec-26",
    invoiceStatus: "Sent",
    overridePeriodRevenue: false,
    isSysAdmin: true,
  });
  assert.equal(unattachedApplied.success, true);
  assert.equal(unattachedApplied.deletedSourceJob, false);
});

test("Cat267.8: UI removes duplicate inline View job on retainer_invoice and wires shared RetainerInvoiceAlertCard + move modal + info card", () => {
  const adminSrc = fs.readFileSync(
    path.join(APP_ROOT, "components/alerts/AlertSelectionSurfaceSection.jsx"),
    "utf8"
  );
  const nonAdminSrc = fs.readFileSync(
    path.join(APP_ROOT, "components/NonAdminAlertListView.jsx"),
    "utf8"
  );
  const cardSrc = fs.readFileSync(
    path.join(APP_ROOT, "components/alerts/RetainerInvoiceAlertCard.jsx"),
    "utf8"
  );

  assert.equal(adminSrc.includes("<RetainerInvoiceAlertCard"), true);
  assert.equal(nonAdminSrc.includes("<RetainerInvoiceAlertCard"), true);
  assert.equal(adminSrc.includes("<RetainerMoveInvoiceModal"), true);
  assert.equal(adminSrc.includes("<RetainerCreditAdjustedAlertCard"), true);
  assert.equal(nonAdminSrc.includes("<RetainerCreditAdjustedAlertCard"), true);

  assert.equal(cardSrc.includes("View job"), false, "RetainerInvoiceAlertCard must not render duplicate inline View job button");
  assert.equal(cardSrc.includes("Move invoice to retainer"), true);
  assert.equal(cardSrc.includes("Attach invoice to retainer"), true);
  assert.equal(cardSrc.includes("Full retainer fee with credit line"), true);
  assert.equal(cardSrc.includes("Full retainer fee plus extra items"), true);
  assert.equal(cardSrc.includes("Possible retainer change"), true);
});

test("Cat267.9: checkRetainerInvoicesFromEntities_, getProactiveCardTitle, and buildProactiveFinancialImpactNote classify credit_adjusted, mixed_extra, and changed accurately", async () => {
  const CLIENT_ID = makeSyntheticUuid(26790001);
  const JOB_ID = makeSyntheticUuid(26790002);
  const SERIES_ID = makeSyntheticUuid(26790003);
  const P0_ID = makeSyntheticUuid(26790004);
  const P1_ID = makeSyntheticUuid(26790005);

  const makeBundle = ({ invoiceNo, grossAmt, netAmt, vatAmt, lineItems, attached = false }) => {
    const srcJobId = makeSyntheticUuid(26790006);
    const job = {
      id: JOB_ID,
      client_id: CLIENT_ID,
      tab_type: "confirmed",
      retainer_series_id: SERIES_ID,
      customer_name: "THE OXFORD BOYS LIMITED",
      job_name: "Samuel Windsor support retainer (Oct 26-)",
      job_type: "Retainer",
      revenue: 2500,
      direct_costs: 0,
      start_date: "01-Oct-26",
      end_date: "31-Dec-27",
      vat_applicable: "Yes",
      likelihood_pct: 100,
      raw_scalars: {},
      extra_fields: {},
    };
    const jobs = attached
      ? [
          job,
          {
            id: srcJobId,
            client_id: CLIENT_ID,
            tab_type: "confirmed",
            customer_name: "THE OXFORD BOYS LIMITED",
            job_name: "Klaviyo Support",
            job_type: "Project",
            revenue: netAmt,
            direct_costs: 0,
            start_date: "01-Dec-26",
            end_date: "31-Dec-26",
            vat_applicable: "Yes",
            likelihood_pct: 100,
            raw_scalars: {},
            extra_fields: {},
          },
        ]
      : [job];
    const invoicesByJobId = new Map([
      [
        JOB_ID,
        [
          { id: "r0", job_id: JOB_ID, retainer_period_id: P0_ID, row_offset: 1, slot_index: 0, amount: 2500, invoice_ref: "INV-2001", send_date: "2026-11-25", days_to_pay: 30, status: "Paid", is_placeholder: false },
          { id: "r1", job_id: JOB_ID, retainer_period_id: P1_ID, row_offset: 2, slot_index: 0, amount: 2500, invoice_ref: "", send_date: "2026-12-25", days_to_pay: 30, status: "", is_placeholder: true },
        ],
      ],
    ]);
    if (attached) {
      invoicesByJobId.set(srcJobId, [
        { id: "s0", job_id: srcJobId, row_offset: 0, slot_index: 0, amount: netAmt, invoice_ref: invoiceNo, send_date: "2026-12-25", days_to_pay: 30, status: "Sent", is_placeholder: false },
      ]);
    }
    return {
      confirmedJobs: jobs,
      pipelineJobs: [],
      outgoingItems: [],
      invoicesByJobId,
      expensesByJobId: new Map(),
      retainerPeriodsByJobId: new Map([
        [
          JOB_ID,
          [
            { id: P0_ID, client_id: CLIENT_ID, job_id: JOB_ID, period_index: 0, period_ym: "2026-11", revenue: 0, metadata: { sourceRowOffset: 1 } },
            { id: P1_ID, client_id: CLIENT_ID, job_id: JOB_ID, period_index: 1, period_ym: "2026-12", revenue: 0, metadata: { sourceRowOffset: 2 } },
          ],
        ],
      ]),
      seriesById: new Map([[SERIES_ID, { id: SERIES_ID, client_id: CLIENT_ID, series_type: "fixed" }]]),
      invCompCandidateRows: [
        ["THE OXFORD BOYS LIMITED", "", grossAmt, netAmt, vatAmt, invoiceNo, "2026-12-25", "", "", "Sent"],
      ],
      accountingInvoices: [
        {
          id: makeSyntheticUuid(26790099),
          invoice_number: invoiceNo,
          contact_name: "THE OXFORD BOYS LIMITED",
          line_items: lineItems,
        },
      ],
      bridgeByTab: {
        Confirmed: new Map([
          [JOB_ID, 50],
          ...(attached ? [[srcJobId, 1777]] : []),
        ]),
        Pipeline: new Map(),
      },
    };
  };

  // (a) Credit-adjusted retainer invoice (attached to standalone job)
  const creditAlerts = await checkRetainerInvoicesFromEntities_("Get Better", {
    relationalBundle: makeBundle({
      invoiceNo: "INV-2028",
      grossAmt: 2400,
      netAmt: 2000,
      vatAmt: 400,
      attached: true,
      lineItems: [
        { a: 2500, d: "Klaviyo Support", r: false },
        { a: -500, d: "Credit - SMS issue", r: false },
      ],
    }),
    now: new Date("2026-12-31T12:00:00Z"),
  });
  assert.equal(creditAlerts.length, 1);
  assert.equal(creditAlerts[0].possibleMatchCase, "credit_adjusted");
  assert.equal(creditAlerts[0].possibleMatchRetainerFeeAmount, "2500");
  assert.equal(creditAlerts[0].possibleMatchAdjustmentAmount, "-500");
  assert.equal(creditAlerts[0].possibleMatchAdjustmentSummary, "Credit - SMS issue");
  assert.match(creditAlerts[0].detail, /full £2500\.00 retainer fee less £500\.00 credit \(Credit - SMS issue\)/);
  assert.equal(
    getProactiveCardTitle({ alertType: "retainer_invoice", metadata: creditAlerts[0] }),
    "Expected retainer invoice includes a credit or discount"
  );
  const creditImpact = buildProactiveFinancialImpactNote({ alertType: "retainer_invoice", metadata: creditAlerts[0] });
  assert.match(creditImpact.headline, /credit-adjusted invoice/);
  assert.match(creditImpact.detail, /single billing period/);

  // (b) Mixed retainer + extra charges invoice
  const mixedAlerts = await checkRetainerInvoicesFromEntities_("Get Better", {
    relationalBundle: makeBundle({
      invoiceNo: "INV-2029",
      grossAmt: 3900,
      netAmt: 3250,
      vatAmt: 650,
      attached: false,
      lineItems: [
        { a: 2500, d: "Monthly retainer", r: false },
        { a: 750, d: "Strategy workshop", r: false },
      ],
    }),
    now: new Date("2026-12-31T12:00:00Z"),
  });
  assert.equal(mixedAlerts.length, 1);
  assert.equal(mixedAlerts[0].possibleMatchCase, "mixed_extra");
  assert.equal(mixedAlerts[0].possibleMatchRetainerFeeAmount, "2500");
  assert.equal(mixedAlerts[0].possibleMatchAdjustmentAmount, "750");
  assert.equal(mixedAlerts[0].possibleMatchAdjustmentSummary, "Strategy workshop");
  assert.match(mixedAlerts[0].detail, /full £2500\.00 retainer fee plus £750\.00 in additional items \(Strategy workshop\)/);
  assert.equal(
    getProactiveCardTitle({ alertType: "retainer_invoice", metadata: mixedAlerts[0] }),
    "Expected retainer invoice includes additional charges"
  );
  const mixedImpact = buildProactiveFinancialImpactNote({ alertType: "retainer_invoice", metadata: mixedAlerts[0] });
  assert.match(mixedImpact.detail, /Split the invoice/);

  // (c) Genuine single-line rate change
  const changedAlerts = await checkRetainerInvoicesFromEntities_("Get Better", {
    relationalBundle: makeBundle({
      invoiceNo: "INV-2030",
      grossAmt: 2400,
      netAmt: 2000,
      vatAmt: 400,
      attached: false,
      lineItems: [{ a: 2000, d: "Monthly retainer", r: false }],
    }),
    now: new Date("2026-12-31T12:00:00Z"),
  });
  assert.equal(changedAlerts.length, 1);
  assert.equal(changedAlerts[0].possibleMatchCase, "changed");
  assert.equal(
    getProactiveCardTitle({ alertType: "retainer_invoice", metadata: changedAlerts[0] }),
    "Expected retainer invoice not found at current retainer amount"
  );
});
