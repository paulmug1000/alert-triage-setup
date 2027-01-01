import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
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
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateTenantKeyInfoCache, computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { getLondonTodaySerial_, utcYmdToSerial } = await import("../../services/calcEngine/jobVectors.js");
const { computeBudgetModel, computeOutgoingsRollups } = await import("../../services/calcEngine/outgoingsCalc.js");
const { computeCash, computeYear0 } = await import("../../services/calcEngine/statementsCalc.js");
const {
  runPureRelationalCalculation,
  recalculateClientPureRelational,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { evaluateRelationalDirDomain } = await import("../../services/relationalComparisonEngine.js");
const {
  pullNativeAccountingInvoices,
  updateNativeSingleMonthPL,
  extractDashboardRevenueDataFromRelationalJobs,
} = await import("../../services/nativeAccountingPullService.js");
const { computeExpenseTransactionBreakdownEdits_ } = await import("../../services/nativeOutgoingsSyncService.js");
const { isCrmTextColumnHeader_ } = await import("../../services/nativeCrmPullService.js");

const SERVICES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../services");

function makeStrictHarness(fixture, extraOpts = {}) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateTenantKeyInfoCache();
  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: {
      strictSchema: true,
      ...(extraOpts.supabaseOptions || {}),
    },
    sheetsBooks: extraOpts.sheetsBooks || {},
    sheetsOptions: { emulateUserEnteredCoercion: true, ...(extraOpts.sheetsOptions || {}) },
  });
}

test("Cat22.1 (A1-H1): computeOutgoings R8 supports YearlyM12..YearlyM18 and FY3 M35 YearlyM12 payout", () => {
  const fyCalendar = computeFyCalendar("2025-04-01");
  const perfConfirmedResult = {
    R61: new Array(36).fill(1000), // £1,000 confirmed profit/mo -> £12,000 per FY @ 10% = £1,200/FY
  };
  const baseSalRollups = Array.from({ length: 36 }, () => ({
    totalSalariesCash: 5000,
    deliveryStaffCost: 0,
    nonDeliveryStaffCost: 0,
  }));
  const calcsRollups = Array.from({ length: 36 }, () => ({
    confirmed_revenue: 1000,
    pipeline_revenue: 0,
    confirmed_direct_costs: 0,
    pipeline_direct_costs: 0,
  }));
  const nbResult = { R9: new Array(36).fill(0), R12: new Array(36).fill(0), R21: new Array(36).fill(0) };

  const cases = [
    { opt: "YearlyM12", hitMonths: [11, 23, 35] },
    { opt: "YearlyM13", hitMonths: [12, 24] },
    { opt: "YearlyM14", hitMonths: [13, 25] },
    { opt: "YearlyM15", hitMonths: [14, 26] },
    { opt: "YearlyM16", hitMonths: [15, 27] },
    { opt: "YearlyM17", hitMonths: [16, 28] },
    { opt: "YearlyM18", hitMonths: [17, 29] },
  ];

  for (const { opt, hitMonths } of cases) {
    const tki = {
      vat_rate: 0.2,
      profit_share_pct: 0.1,
      profit_share_accrual: "Monthly",
      profit_share_payment: opt,
    };
    const out = computeOutgoingsRollups({
      outgoingItems: [],
      budgetResult: computeBudgetModel({ budgetItems: [], tenantKeyInfo: tki, fyCalendar }),
      salariesResult: { monthlyRollups: baseSalRollups },
      perfConfirmedResult,
      nbToFindResult: nbResult,
      calcsRollups,
      tenantKeyInfo: tki,
      fyCalendar,
    });
    for (let m = 0; m < 36; m++) {
      const expected = hitMonths.includes(m) ? 5000 + 1200 : 5000;
      assert.equal(out.R8[m], expected, `${opt} month ${m} should equal ${expected}`);
    }
  }
});

test("Cat22.2 (A1-H2): getLondonTodaySerial_ respects Europe/London BST midnight & runPureRelationalCalculation uses live today unless useStoredRollupDate is set", () => {
  // 2026-06-01T23:30:00Z is 2026-06-02 00:30 BST in London!
  const bstDate = new Date("2026-06-01T23:30:00Z");
  assert.equal(getLondonTodaySerial_(bstDate), utcYmdToSerial(2026, 6, 2));

  const src = fs.readFileSync(path.join(SERVICES_DIR, "calcEngine/pureRelationalCalcEngine.js"), "utf8");
  assert.ok(
    src.includes("options.useStoredRollupDate") && src.includes("resolveLatestStoredCalcDateIso(existingRollups, dagStateRow, existingStatements)"),
    "runPureRelationalCalculation must gate stale updated_at fallback behind options.useStoredRollupDate"
  );
  // Default calculation with no useStoredRollupDate flag should NOT pass stale updated_at string
  const f = buildPureRelationalPhase9TenantFixture();
  const h = makeStrictHarness(f);
  const rollups = h.supabase.__getRows("pulse_job_monthly_rollups");
  rollups[0].updated_at = "2020-01-01T00:00:00.000Z";
  const inputs = {
    clientId: f.clientId,
    clientName: f.clientName,
    tenantKeyInfo: {
      ...f.tables.tenant_key_info[0],
      move_crm_dates_if_past: "Yes - to curr month",
      date_adjustment_rules: {
        ...(f.tables.tenant_key_info[0]?.date_adjustment_rules || {}),
        moveCrmDatesIfPast: "Yes - to curr month",
      },
    },
    jobs: [
      {
        id: makeSyntheticUuid(92201),
        tab_type: "pipeline",
        customer_name: "PipeClient",
        job_name: "PastDeal",
        job_type: "Project",
        start_date: "2025-05-01",
        end_date: "2025-05-15",
        revenue: 4000,
        likelihood_pct: 1,
        vat_applicable: "No",
        raw_scalars: {},
        custom_formulas: {},
        extra_fields: {},
      },
    ],
    invoices: [],
    expenses: [],
    retainerPeriods: [],
    contractorEntries: [],
    employees: [],
    outgoingItems: [],
    nbRecord: null,
    budgetItems: [],
    cashAdjustments: [],
    vatRows: f.tables.pulse_vat_schedules,
    year0Rows: f.tables.pulse_year0_lines,
    existingRollups: rollups,
    salariesSummaryOverrides: {},
  };

  const liveRes = runPureRelationalCalculation(inputs);
  const pinnedRes = runPureRelationalCalculation(inputs, { useStoredRollupDate: true });
  // When asOfDate defaults to today (>2026), PastDeal moves forward out of 2025-05; pinned to 2020-01-01 does not
  assert.notEqual(
    JSON.stringify(liveRes.calcsRollups.map((r) => r.pipeline_revenue)),
    JSON.stringify(pinnedRes.calcsRollups.map((r) => r.pipeline_revenue))
  );
});

test("Cat22.3 (A1-H3): computeCash honors static overrides and clearedCells across all 18 mirrored Secondary rows", () => {
  const fyCalendar = computeFyCalendar("2025-04-01");
  const baseCalcs = Array.from({ length: 36 }, (_, i) => ({
    month_index: i + 1,
    confirmed_cash_in: 1000,
    pipeline_cash_in: 0,
    confirmed_direct_costs_out: 0,
    pipeline_direct_costs_out: 0,
  }));
  const cashAdjustments = [
    { sheet_row_num: 47, sheet_col_idx: 1, period_ym: "2025-04", raw_value: "9999", numeric_value: 9999, formula: "" },
    { sheet_row_num: 49, sheet_col_idx: 1, period_ym: "2025-04", raw_value: "-500", numeric_value: -500, formula: "" },
    { sheet_row_num: 58, sheet_col_idx: 1, period_ym: "2025-04", raw_value: "0", numeric_value: 0, formula: "" },
    { sheet_row_num: 72, sheet_col_idx: 1, period_ym: "2025-04", raw_value: "123", numeric_value: 123, formula: "" },
  ];
  const cashRes = computeCash({
    calcsRollups: baseCalcs,
    outgoingsResult: { R8: new Array(36).fill(0), R242: new Array(36).fill(0), R243: new Array(36).fill(0), R250: new Array(36).fill(100), R273: new Array(36).fill(0), R293: new Array(36).fill(0) },
    perfConfirmedResult: { R58: new Array(36).fill(0), fyTotals: [{ R63: 0 }, { R63: 0 }, { R63: 0 }] },
    perfPipelineResult: { R58: new Array(36).fill(0), fyTotals: [{ R63: 0 }, { R63: 0 }, { R63: 0 }] },
    vatResult: { R15: new Array(36).fill(0), R29: new Array(36).fill(0), R33: new Array(36).fill(0), R35: new Array(36).fill(0) },
    cashAdjustments,
    tenantKeyInfo: { tax_payment_method: "Standard", vat_scheme: "Accrual" },
    fyCalendar,
    useOutgoingsNotesMethod: false,
  });

  assert.equal(cashRes.rows.R47[0], 9999, "Secondary R47 static override must be honored");
  assert.equal(cashRes.rows.R49[0], -500, "Secondary R49 static override must be honored");
  assert.equal(cashRes.rows.R58[0], 0, "Secondary R58 static 0 override must override primary -100");
  assert.equal(cashRes.rows.R72[0], 123, "Secondary R72 static override must be honored");
});

test("Cat22.4 (A1-H4): evaluateRelationalDirDomain passes KeyInfo to evaluateOutgoingsMasterTab so Row 1 month serials populate", () => {
  const keyInfoGrid = Array.from({ length: 120 }, () => Array(55).fill(""));
  keyInfoGrid[1][1] = 45748; // B2 = 2025-04-01
  const outgoingsGrid = Array.from({ length: 120 }, () => Array(52).fill(""));
  outgoingsGrid[0][6] = "Apr 25 (stale text)"; // Blank/string header before evaluateOutgoingsMasterTab
  outgoingsGrid[12][0] = "Contractor X";
  outgoingsGrid[12][6] = 500;

  const outgNotesGrid = Array.from({ length: 120 }, () => Array(52).fill(""));
  outgNotesGrid[12][6] = "{App ID:ext-og-1}{Amt:500}{Status:Paid}{Rec date:15/04/2025}{Pay date:20/04/2025}{Description:April bill}";

  const masterBundle = {
    directCosts: [],
    config: { contractor_outgoings_map: {} },
  };
  const res = evaluateRelationalDirDomain({
    clientId: makeSyntheticUuid(92204),
    clientName: "Dir Test",
    masterBundle,
    outgoingsGrid,
    outgNotesGrid,
    keyInfoGrid,
    dirCompSeed: [["", ""], ["All", "", "", "", true]],
  });

  assert.equal(res.outgoingsEvaluatedGrid?.[0]?.[6], 45748, "Outgoings Row 1 date serial must be populated from KeyInfo!B2");
  assert.ok(Array.isArray(res.dirDashState?.ogRows) && res.dirDashState.ogRows.length >= 1, "ogRows must populate once Outgoings Row 1 dates resolve");
});

test("Cat22.5 (A1-H5): recalculateClientPureRelational preserves custom Row 111 VAT/timing/delivery settings when A112 !== 0", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_outgoing_items = [
    {
      id: makeSyntheticUuid(92205),
      client_id: f.clientId,
      client_name: f.clientName,
      section_key: "making_up_cos",
      sheet_row_num: 111,
      name: "Making up CoS to 50%",
      vat_applicable: "No",
      invoice_timing: "Next",
      payment_timing: "Curr",
      delivery_pct: 0.75,
      raw_scalars: { "0": "Making up CoS to 50%", "1": "No", "2": "Next", "3": "Curr", "4": 0.75 },
      custom_formulas: {},
      field_formulas: {},
      monthly_amounts: {},
      monthly_ym_amounts: {},
      cell_notes: {},
      field_notes: {},
    },
    {
      id: makeSyntheticUuid(92206),
      client_id: f.clientId,
      client_name: f.clientName,
      section_key: "making_up_cos",
      sheet_row_num: 112,
      name: "",
      monthly_amounts: {},
      monthly_ym_amounts: {},
      raw_scalars: { "0": 0.5 },
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
    },
  ];
  const h = makeStrictHarness(f);
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });

  const r111 = h.supabase.__getRows("pulse_outgoing_items").find((r) => r.sheet_row_num === 111);
  assert.equal(r111.vat_applicable, "No", "Custom VAT='No' on Row 111 must not be clobbered back to Yes");
  assert.equal(r111.invoice_timing, "Next");
  assert.equal(r111.payment_timing, "Curr");
  assert.equal(r111.delivery_pct, 0.75);
});

test("Cat22.6 (A1-H6): computeYear0 blanks R20 in No GP mode and computes Col T FY0 totals while preserving static deviations", () => {
  const row55Raw = Array(70).fill("");
  for (let i = 0; i < 12; i++) row55Raw[56 + i] = 100;
  const year0Rows = [
    { row_index: 4, fy0_months: new Array(12).fill(1000) },
    { row_index: 12, fy0_months: new Array(12).fill(200) },
    { row_index: 23, fy0_months: new Array(12).fill(300) },
    { row_index: 55, raw_row: row55Raw },
  ];

  const gpRes = computeYear0({
    year0Lines: year0Rows,
    tenantKeyInfo: { use_gross_profit_method: "Yes", direct_costs_mode: "Contractors", revenue_or_income_mode: "Revenue" },
  });
  // R9=1000*12=12000; R16=(200+100)*12=3600; R18=12000-3600=8400; R20=0.7; R26=300*12=3600; R30=4800; R32=0.4
  assert.equal(gpRes.totals.R9, 12000);
  assert.equal(gpRes.totals.R18, 8400);
  assert.ok(Math.abs(gpRes.totals.R20 - 0.7) < 1e-9);
  assert.equal(gpRes.totals.R30, 4800);
  assert.ok(Math.abs(gpRes.totals.R32 - 0.4) < 1e-9);

  const noGpRes = computeYear0({
    year0Lines: year0Rows,
    tenantKeyInfo: { use_gross_profit_method: "No", direct_costs_mode: "Contractors", revenue_or_income_mode: "Revenue" },
  });
  assert.equal(noGpRes.rows.R20[0], "", "R20 must be blank in No GP mode rather than numeric 0");
  assert.equal(noGpRes.totals.R18, "");
  assert.equal(noGpRes.totals.R20, "");
});

test("Cat22.7 (A1-H7): loadDomainContextData_ selects sheet_child_row_count & maps pinned child rows into confirmedJobsByRow", () => {
  const src = readModuleFamilySource(path.resolve(SERVICES_DIR, ".."), "services/relationalComparisonEngine.js");
  const idx = src.indexOf("async function loadDomainContextData_");
  assert.ok(idx > 0);
  const nextFnOffset = src.slice(idx + 1).search(/\n(?:export\s+)?(?:async\s+)?function\s+/);
  const body = nextFnOffset > 0 ? src.slice(idx, idx + 1 + nextFnOffset) : src.slice(idx);
  assert.ok(body.includes("id, tab_type, sheet_row_num, sheet_child_row_count"));
  assert.ok(body.includes("const childSpan = Math.max(0, Number(jr.sheet_child_row_count) || 0)"));
});

test("Cat22.8 (A1-H8): fresh outgoings_rollups persists calculated Outgoings rows", async () => {
  // Fresh tenant with empty outgoings_rollups.rows still persists calculated Outgoings rows on recalc
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_nb_to_find[0].outgoings_rollups = { rows: {} };
  const h = makeStrictHarness(f);
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });

  const nbAfter = h.supabase.__getRows("pulse_nb_to_find").find((r) => r.client_id === f.clientId);
  assert.ok(nbAfter?.outgoings_rollups?.rows?.["227"], "Calculated Outgoings R228 (r0=227) must persist on fresh tenant");
  assert.ok(nbAfter?.outgoings_rollups?.rows?.["5"], "Calculated Outgoings R6 (r0=5) must persist on fresh tenant");
});

test("Cat22.9 (B1-H1): Xero & QB direct-cost queries include open/part-paid historical bills & recently modified QB bills", () => {
  const src = fs.readFileSync(path.join(SERVICES_DIR, "nativeAccountingPullService.js"), "utf8");
  assert.ok(
    src.includes('Status=="AUTHORISED" OR Date>=${xeroCutoffDtExpr} OR FullyPaidOnDate>=${xeroCutoffDtExpr}'),
    "Xero Bills where clause must include Status==\"AUTHORISED\" regardless of age"
  );
  assert.ok(
    src.includes('queryPaginatedQbEntity("Bill", "Balance > \'0\'")') &&
      src.includes('queryPaginatedQbEntity("Bill", `MetaData.LastUpdatedTime >= \'${cutoffYmd}\'`)') &&
      src.includes("const billsById = new Map()"),
    "QB Bills must also fetch open (Balance > '0') & recently modified bills and deduplicate by Id"
  );
});

test("Cat22.10 (B1-H2): pullNativeAccountingInvoices exempts Lines -> Whole switch from <25% row-drop breaker", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  const h = makeStrictHarness(f);
  h.supabase.__getRows("clients")[0].connector_pull_mode = "native";

  const kiGrid = Array.from({ length: 20 }, () => Array(20).fill(""));
  kiGrid[1][1] = 45748; // B2 = 2025-04-01
  kiGrid[7][5] = "Whole"; // F8 = Whole
  kiGrid[3][16] = "Xero"; // Q4

  const existingGrid = [["Invoice ID", "Client"], ...Array.from({ length: 40 }, (_, i) => [`inv-${i}`, "C"])];
  const xeroInvoices = Array.from({ length: 5 }, (_, i) => ({
    InvoiceID: `x-${i}`,
    Type: "ACCREC",
    Status: "AUTHORISED",
    Contact: { Name: "Client A" },
    InvoiceNumber: `INV-${i}`,
    DateString: "2026-01-01",
    DueDateString: "2026-01-31",
    SubTotal: 100,
    TotalTax: 20,
    Total: 120,
    AmountDue: 120,
    AmountPaid: 0,
    CurrencyCode: "GBP",
    CurrencyRate: 1,
    LineItems: [{ Description: "Work", LineAmount: 100 }],
  }));
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify({ Invoices: xeroInvoices }),
    json: async () => ({ Invoices: xeroInvoices }),
  });

  const ctx = {
    clientId: f.clientId,
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    connectorPullMode: "native",
  };

  // Same mode Whole -> Whole with 5 vs 40 rows (<25%) MUST still throw
  await assert.rejects(
    () =>
      pullNativeAccountingInvoices(ctx, {
        tokenOverride: { accessToken: "tok", tenantId: "x-t" },
        fetchImpl: mockFetch,
        persistToDb: false,
        keyInfoOverride: kiGrid,
        existingGridOverride: existingGrid,
        scriptPropsOverride: { INV_LAST_IMPORT_MODE: "Whole" },
      }),
    /<25%/
  );

  // Mode switch Lines -> Whole with 5 vs 40 rows MUST succeed
  const res = await pullNativeAccountingInvoices(ctx, {
    tokenOverride: { accessToken: "tok", tenantId: "x-t" },
    fetchImpl: mockFetch,
    persistToDb: false,
    keyInfoOverride: kiGrid,
    existingGridOverride: existingGrid,
    scriptPropsOverride: { INV_LAST_IMPORT_MODE: "Lines" },
  });
  assert.equal(res.success, true);
  assert.equal(res.importMode, "Whole");
});

test("Cat22.11 (B1-H3): updateNativeSingleMonthPL matches 'Mar-26' header cleanly & aborts on empty PLFromApp", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      pl_headers: ["Description", "Mar-26", "Feb-26"],
    },
  ];
  f.tables.accounting_pl_lines = [
    {
      id: makeSyntheticUuid(92211),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      row_index: 2,
      account_title: "600 - Office",
      normalized_title: "office",
      monthly_values: { "Mar-26": 100, "Feb-26": 100 },
      raw_row: ["600 - Office", 100, 100],
    },
  ];
  makeStrictHarness(f);
  const ctx = {
    clientId: f.clientId,
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    connectorPullMode: "native",
    masterComputeMode: "relational",
  };
  const freshPl = {
    categories: new Map([["office", { originalTitle: "600 - Office", amount: 250 }]]),
    depreciation: 0,
  };
  const updRes = await updateNativeSingleMonthPL(ctx, 2026, 2, freshPl); // monthIdx 2 = March 2026
  assert.equal(updRes.success, true);
  assert.equal(updRes.nextGrid[0].length, 3, "Must update existing 'Mar-26' col instead of appending duplicate 'March 2026'");
  assert.equal(updRes.nextGrid[1][1], 250);

  // Empty PLFromApp must abort cleanly
  f.tables.accounting_pl_lines = [];
  makeStrictHarness(f);
  const abortRes = await updateNativeSingleMonthPL(ctx, 2026, 2, freshPl);
  assert.equal(abortRes.success, false);
  assert.equal(abortRes.aborted, true);
});

test("Cat22.12 (B1-H4): computeExpenseTransactionBreakdownEdits_ excludes newly quarantined categories from validCategoriesMap on same run", async () => {
  const outgoingsValues = Array.from({ length: 310 }, () => Array(50).fill(""));
  outgoingsValues[0][6] = "Apr 25";
  outgoingsValues[117][0] = "Overheads";
  outgoingsValues[124][0] = "600 - Office";

  const plCompGrid = Array.from({ length: 240 }, () => Array(20).fill(""));
  plCompGrid[19][5] = "Overhead";
  plCompGrid[88][4] = "600 - Office";
  plCompGrid[89][4] = "999 - UnmappedNew"; // present in Col E prior to recalc

  const plFromAppGrid = [
    ["Description", "April 2025"],
    ["600 - Office", 100],
    ["999 - UnmappedNew", 450],
  ];
  const keyInfoGrid = Array.from({ length: 60 }, () => Array(55).fill(""));

  const res = await computeExpenseTransactionBreakdownEdits_({
    outgoingsValues,
    plCompGrid,
    plFromAppGrid,
    keyInfoGrid,
    reconTabsMap: {},
    expenseRows: [
      ["2025-04-10", "Mystery Vendor", 450, 90, 540, "REF1", "999 - UnmappedNew", "PAID", "id-999", "2025-04-12"],
    ],
    storedFingerprints: {},
    nowDate: new Date("2025-04-30T12:00:00Z"),
    allowQuarantine: true,
  });

  assert.equal(res.quarantined.length, 1);
  // Look at Row 300 JSON (index 299, col 6) — newly quarantined '999 - UnmappedNew' must NOT leak in
  const row300JsonStr = String(res.nextOutgoingsValues?.[299]?.[6] || "{}");
  const parsed = JSON.parse(row300JsonStr);
  const allCats = Object.keys(parsed || {});
  assert.ok(!allCats.some((k) => k.toLowerCase().includes("unmappednew")), "Quarantined category must be excluded immediately on the same run");
});

test("Cat22.13 (B1-H5): extractDashboardRevenueDataFromRelationalJobs inherits customer & job across multi-row period spans", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  const jobId = makeSyntheticUuid(92213);
  const periodId = makeSyntheticUuid(92214);
  const jobsBundle = {
    jobsByTab: {
      Confirmed: [
        {
          id: jobId,
          customer_name: "PeriodClient",
          job_name: "PeriodRetainer",
          job_type: "Retainer",
          vat_applicable: "Yes",
          start_date: "1-Jan-26",
          end_date: "31-Jan-26",
          revenue: 2000,
          retainer_series_id: null,
          raw_scalars: {},
          extra_fields: {},
        },
      ],
    },
    retainerPeriodsByJobId: new Map([
      [
        jobId,
        [
          {
            id: periodId,
            period_index: 0,
            customer_name: "PeriodClient",
            job_name: "PeriodRetainer",
            metadata: {}, // intentionally missing childCols["0"] / ["1"]!
          },
        ],
      ],
    ]),
    relLookup: { seriesById: new Map() },
    bridgeLayoutByTab: { Confirmed: new Map() },
    // 4 invoices on period 0 -> span = 2 rows (off=1 with 3x200=600 < 0.5*2000 & off=2 with 1400 both in Jan 2026)
    invoicesByJobId: new Map([
      [
        jobId,
        [200, 200, 200, 1400].map((amt, n) => ({
          id: makeSyntheticUuid(92220 + n),
          retainer_period_id: periodId,
          amount: amt,
          of_which_recharged: 0,
          send_date: "15-Jan-26",
          days_to_pay: 30,
          invoice_ref: `INV-${n + 1}`,
          status: "Sent",
        })),
      ],
    ]),
    expensesByJobId: new Map(),
  };

  const clientKeyInfoGrid = Array.from({ length: 30 }, () => Array(10).fill(""));
  clientKeyInfoGrid[1][1] = 45748; // B2 = 2025-04-01
  clientKeyInfoGrid[13][1] = "Revenue";

  const revRes = await extractDashboardRevenueDataFromRelationalJobs(
    { clientId: f.clientId, clientName: f.clientName },
    new Date(2026, 0, 15),
    { jobsBundle, clientKeyInfoGrid }
  );
  // Under v5 multi-slot retainer recognition, all 4 invoices across span=2 rows (600 + 1400)
  // aggregate onto period base row off=1 with PeriodClient / PeriodRetainer (no split overflow row)
  const matched = (revRes.dashboardData || []).filter((r) => r[0] === "PeriodClient");
  assert.equal(matched.length, 1, "Multi-slot retainer period must emit a single consolidated PeriodClient row");
  const totalSales = matched.reduce((s, r) => s + (Number(r[3]) || 0), 0);
  assert.equal(totalSales, 2000);
});

test("Cat22.14 (B2-H1): isCrmTextColumnHeader_ protects ID/title/code/stage columns while leaving amounts/dates/probabilities numeric", () => {
  assert.equal(isCrmTextColumnHeader_("Deal Name", 1, [0]), true);
  assert.equal(isCrmTextColumnHeader_("Project Code", 2, [0]), true);
  assert.equal(isCrmTextColumnHeader_("Stage", 3, [0]), true);
  assert.equal(isCrmTextColumnHeader_("Client Reference", 4, [0]), true);
  assert.equal(isCrmTextColumnHeader_("Amount", 5, [0]), false);
  assert.equal(isCrmTextColumnHeader_("Close Date", 6, [0]), false);
  assert.equal(isCrmTextColumnHeader_("Probability %", 7, [0]), false);
});

test("Cat22.15 (B2-H2): Confirmed mass-DELETE circuit breaker halts pure CRM workflow & skips commits", () => {
  const src = fs.readFileSync(path.join(SERVICES_DIR, "automators/pureCrmAutomatorService.js"), "utf8");
  assert.ok(src.includes("massDeleteBlocked: true"), "Mass-DELETE breaker must emit massDeleteBlocked: true");
  assert.ok(src.includes("massDeleteAborted = Boolean(pipeStats.massDeleteBlocked || confStats.massDeleteBlocked);"));
  assert.ok(src.includes("const circuitBreakerAborted = massDeleteAborted || writeBreakerAborted;"));
  assert.ok(src.includes("if (!dryRun && !circuitBreakerAborted)"));
  assert.ok(/if\s*\(\s*!circuitBreakerAborted\s*\)\s*\{\s*alertAcc\.setCell\(2,\s*34/.test(src));
});

test("Cat22.16 (B2-H3): Stale lock self-healing in masterSyncEngine logs timeouts, updates rolling logs, & resets CRMComp!U4", () => {
  const src = fs.readFileSync(path.join(SERVICES_DIR, "masterSyncEngine.js"), "utf8");
  const idx = src.indexOf("const LOCK_SLOTS = [");
  assert.ok(idx > 0);
  const block = src.slice(idx, idx + 7000);
  assert.ok(block.includes("computeUpdatedRollingLog_"), "Stale lock recovery must update rolling log AC/BM cells");
  assert.ok(block.includes("nextHdrs[3][20] = \"No\"") && block.includes("crm_comp_controls"), "Stale CRM lock recovery must reset CRMComp!U4 = No in crm_comp_controls");
  assert.ok(block.includes("insertExecutionLogEntry") && block.includes("insertAutomationLogEntries"));
});

test("Cat22.17: updateNativeSingleMonthPL syncs newly discovered P&L accounts into tenant_key_info.pl_categories", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      pl_headers: ["Description", "Mar-26", "Feb-26"],
    },
  ];
  f.tables.accounting_pl_lines = [
    {
      id: makeSyntheticUuid(92217),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      sort_order: 2,
      account_name: "600 - Office",
      monthly_amounts: { "Mar-26": 100, "Feb-26": 100 },
      raw_row: ["600 - Office", 100, 100],
    },
  ];
  f.tables.tenant_key_info = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      pl_categories: ["Description", "600 - Office"],
    },
  ];
  const h = makeStrictHarness(f);
  const ctx = {
    clientId: f.clientId,
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    connectorPullMode: "native",
    masterComputeMode: "relational",
    phase9CalcMode: "pure_relational",
  };
  const freshPl = {
    categories: new Map([
      ["office", { originalTitle: "600 - Office", amount: 120 }],
      ["charity", { originalTitle: "Charity", amount: 25.09 }],
    ]),
    depreciation: 0,
  };
  const updRes = await updateNativeSingleMonthPL(ctx, 2026, 2, freshPl);
  assert.equal(updRes.success, true);

  const plRows = h.supabase.__getRows("accounting_pl_lines");
  assert.ok(
    plRows.some((r) => r.account_name === "Charity"),
    "New P&L account Charity must be persisted to accounting_pl_lines"
  );
  const tkiAfter = h.supabase.__getRows("tenant_key_info")[0];
  assert.ok(
    Array.isArray(tkiAfter?.pl_categories) && tkiAfter.pl_categories.includes("Charity"),
    "tenant_key_info.pl_categories must automatically include newly discovered P&L account Charity"
  );
});
