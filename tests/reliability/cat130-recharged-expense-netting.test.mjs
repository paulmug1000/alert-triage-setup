import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

resetOfflineHarness();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function loadExpensesViewHelpers() {
  const src = readRel("components/ExpensesView.jsx");
  const startIdx = src.indexOf("const parseNum =");
  const endIdx = src.indexOf("export default function ExpensesView");
  assert.ok(startIdx > 0 && endIdx > startIdx, "Expected ExpensesView helper block");
  const helperCode =
    src.slice(startIdx, endIdx).replace(/export\s+/g, "") +
    "\nreturn { computeBulkCopyPlan, extractSourceRechargedRecovery, formatCurrency, formatMoneyRounded, parseNum, detectCurrencySymbol, normalizeExpenseCategoryName };";
  return new Function(helperCode)();
}

const { invalidateMasterEngineCache, invalidateSheetContextCache } = await import(
  "../../services/masterEngineService.js"
);
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache: invalidateMasterCoreCache } = await import("../../services/masterEngineCore.js");
const { memoryCache } = await import("../../services/cacheService.js");
const {
  allocateRechargedExpenseDeduction,
  allocateMonthlyRechargedDeductions,
  roundToIncrement,
} = await import("../../utils/budgetCalcHelper.js");
const {
  previewPullPrevFyActualExpenses,
  previewPullCurrentExpenses,
} = await import("../../services/budgetPmaService.js");

function buildThreeFyHeaderRow() {
  const SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const MONTHS = [];
  for (let i = 0; i < 36; i++) {
    const dt = new Date(Date.UTC(2025, 1 + i, 1));
    MONTHS.push(`${SHORT[dt.getUTCMonth()]} ${String(dt.getUTCFullYear()).slice(-2)}`);
  }
  const colPositions = [
    ...Array.from({ length: 12 }, (_, i) => 6 + i),
    ...Array.from({ length: 12 }, (_, i) => 21 + i),
    ...Array.from({ length: 12 }, (_, i) => 36 + i),
  ];
  const headerRow = { "0": "Category", "1": "VAT?", "4": "Del", "19": "FY26 total", "34": "FY27 total", "49": "FY28 total" };
  colPositions.forEach((c, idx) => {
    headerRow[String(c)] = MONTHS[idx];
  });
  return headerRow;
}

function buildFy1MonthlyMaps(vals12) {
  const mv = {};
  const ym = {};
  for (let i = 0; i < 12; i++) {
    const dt = new Date(Date.UTC(2025, 1 + i, 1));
    const iso = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
    mv[String(6 + i)] = vals12[i] ?? 0;
    ym[iso] = vals12[i] ?? 0;
  }
  return { mv, ym };
}

function setupTenantFixture(seedIdBase) {
  const clientId = makeSyntheticUuid(seedIdBase);
  const f = buildPureRelationalPhase9TenantFixture({
    clientId,
    clientName: `Cat130 Tenant ${seedIdBase}`,
    clientSheetId: `sb-client-cat130-${seedIdBase}`,
    masterSheetId: `sb-master-cat130-${seedIdBase}`,
    reconSheetId: `sb-recon-cat130-${seedIdBase}`,
  });
  const headerRow = buildThreeFyHeaderRow();
  f.tables.tenant_key_info[0].fy_start_date = "2025-02-01";
  f.tables.pulse_nb_to_find[0].outgoings_rollups = { rowCount: 305, rows: { "0": { ...headerRow } } };
  f.tables.pulse_nb_to_find[0].budget_rollups = { rowCount: 260, rows: { "0": { ...headerRow } } };
  f.tables.pulse_master_sync_configs = [
    {
      id: makeSyntheticUuid(seedIdBase + 1),
      client_id: clientId,
      client_name: f.clientName,
      pl_headers: ["Description", ...Object.values(headerRow).slice(0, 12)],
      year0_pl_headers: [
        "Description",
        "Feb 24",
        "Mar 24",
        "Apr 24",
        "May 24",
        "Jun 24",
        "Jul 24",
        "Aug 24",
        "Sep 24",
        "Oct 24",
        "Nov 24",
        "Dec 24",
        "Jan 25",
      ],
    },
  ];
  return { f, clientId };
}

function cleanupHarness() {
  memoryCache.clear();
  invalidateMasterEngineCache();
  invalidateMasterCoreCache();
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  resetOfflineHarness();
}

test("Cat130-1: Pure recharged expense allocators handle single, proportional, capping, credits, and cross-month timing lag", () => {
  // User's exact example: £10,000 delivery spend, £8,000 recharged -> £2,000 net (£170/mth rounded to nearest £10)
  const singleRes = allocateRechargedExpenseDeduction({
    items: [
      { key: "Travel & Delivery", name: "Travel & Delivery", grossAmount: 10000, isEligible: true },
      { key: "Software", name: "Software", grossAmount: 3000, isEligible: false },
    ],
    recoveryAmount: 8000,
    mode: "proportional",
  });
  assert.equal(singleRes.effectiveMode, "single");
  assert.equal(singleRes.appliedTotal, 8000);
  assert.equal(singleRes.unallocatedTotal, 0);
  assert.equal(singleRes.netByKey["Travel & Delivery"], 2000);
  assert.equal(singleRes.netByKey["Software"], 3000);
  assert.equal(roundToIncrement(singleRes.netByKey["Travel & Delivery"] / 12, 10), 170);

  // Proportional allocation with odd ratios preserves exact penny sum & ignores negative credits
  const propRes = allocateRechargedExpenseDeduction({
    items: [
      { key: "Cat A", name: "Cat A", grossAmount: 3333.33, isEligible: true },
      { key: "Cat B", name: "Cat B", grossAmount: 3333.33, isEligible: true },
      { key: "Cat C", name: "Cat C", grossAmount: 3333.34, isEligible: true },
      { key: "Credit Cat", name: "Credit Cat", grossAmount: -250, isEligible: true },
    ],
    recoveryAmount: 1000.01,
    mode: "proportional",
  });
  assert.equal(propRes.effectiveMode, "proportional");
  assert.equal(propRes.appliedTotal, 1000.01);
  const sumDeductions =
    propRes.deductionByKey["Cat A"] + propRes.deductionByKey["Cat B"] + propRes.deductionByKey["Cat C"];
  assert.equal(Math.round(sumDeductions * 100), 100001);
  assert.equal(propRes.deductionByKey["Credit Cat"], 0);
  assert.equal(propRes.netByKey["Credit Cat"], -250);

  // Single-category mode caps at £0 and reports unallocatedTotal
  const cappedRes = allocateRechargedExpenseDeduction({
    items: [
      { key: "Travel", name: "Travel", grossAmount: 1500, isEligible: true },
      { key: "Print", name: "Print", grossAmount: 8500, isEligible: true },
    ],
    recoveryAmount: 2500,
    mode: "single",
    targetKey: "Travel",
  });
  assert.equal(cappedRes.deductionByKey["Travel"], 1500);
  assert.equal(cappedRes.netByKey["Travel"], 0);
  assert.equal(cappedRes.deductionByKey["Print"], 0);
  assert.equal(cappedRes.appliedTotal, 1500);
  assert.equal(cappedRes.unallocatedTotal, 1000);

  // Zero recovery is a strict no-op
  const zeroRes = allocateRechargedExpenseDeduction({
    items: [{ key: "Travel", name: "Travel", grossAmount: 5000, isEligible: true }],
    recoveryAmount: 0,
  });
  assert.equal(zeroRes.appliedTotal, 0);
  assert.equal(zeroRes.netByKey["Travel"], 5000);

  // Cross-month timing lag: £1,000 cost in Jan (m=0), £800 recharged invoice in Feb (m=1) -> net £200 across the year
  const lagMonthly = allocateMonthlyRechargedDeductions({
    items: [
      {
        key: "Production",
        name: "Production",
        isEligible: true,
        monthlyValues: [1000, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      },
    ],
    monthlyRecoveries: [0, 800, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    activeMonthIndices: Array.from({ length: 12 }, (_, i) => i),
    mode: "proportional",
  });
  assert.equal(lagMonthly.usedTimingLagCarryover, true);
  assert.equal(lagMonthly.appliedTotal, 800);
  assert.equal(lagMonthly.unallocatedTotal, 0);
  assert.equal(lagMonthly.netByKeyMonth["Production"][0], 200);
  assert.equal(lagMonthly.netByKeyMonth["Production"][1], 0);
});

test("Cat130-2: previewPullPrevFyActualExpenses and previewPullCurrentExpenses return rechargedRecovery across FY2/FY1 and Year 0 fallback paths", async () => {
  const { f, clientId } = setupTenantFixture(130200);
  const outBase = f.tables.pulse_outgoing_items[0];
  const delExpMaps = buildFy1MonthlyMaps([1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 0, 0]);
  const nonDelExpMaps = buildFy1MonthlyMaps([500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 0, 0]);
  // Recharged recovery in months 0..9 (-800/mth), forecast offset in months 10..11 (r225=+600, r226=-600 -> net 0)
  const r225Maps = buildFy1MonthlyMaps([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 600, 600]);
  const r226Maps = buildFy1MonthlyMaps([-800, -800, -800, -800, -800, -800, -800, -800, -800, -800, -600, -600]);

  f.tables.pulse_outgoing_items = [
    {
      ...outBase,
      id: makeSyntheticUuid(130210),
      section: "expense",
      sheet_row_num: 126,
      sort_order: 126,
      name: "Delivery Costs",
      delivery_pct: 1,
      monthly_amounts: delExpMaps.mv,
      monthly_ym_amounts: delExpMaps.ym,
      raw_scalars: { "0": "Delivery Costs", "1": "Yes", "4": 1 },
    },
    {
      ...outBase,
      id: makeSyntheticUuid(130211),
      section: "expense",
      sheet_row_num: 127,
      sort_order: 127,
      name: "Office Rent",
      delivery_pct: 0,
      monthly_amounts: nonDelExpMaps.mv,
      monthly_ym_amounts: nonDelExpMaps.ym,
      raw_scalars: { "0": "Office Rent", "1": "No", "4": 0 },
    },
    {
      ...outBase,
      id: makeSyntheticUuid(130212),
      section: "system",
      sheet_row_num: 225,
      sort_order: 225,
      name: "Recharged expenses (forecast)",
      delivery_pct: 1,
      is_system_row: true,
      monthly_amounts: r225Maps.mv,
      monthly_ym_amounts: r225Maps.ym,
      raw_scalars: { "0": "Recharged expenses (forecast)", "4": 1 },
    },
    {
      ...outBase,
      id: makeSyntheticUuid(130213),
      section: "system",
      sheet_row_num: 226,
      sort_order: 226,
      name: "Recharged expenses recovery",
      delivery_pct: 1,
      is_system_row: true,
      monthly_amounts: r226Maps.mv,
      monthly_ym_amounts: r226Maps.ym,
      raw_scalars: { "0": "Recharged expenses recovery", "4": 1 },
    },
  ];
  f.tables.bank_recon_periods = Array.from({ length: 10 }, (_, i) => {
    const dt = new Date(Date.UTC(2025, 1 + i, 1));
    const yy = String(dt.getUTCFullYear()).slice(-2);
    const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
    return {
      id: makeSyntheticUuid(130220 + i),
      client_id: clientId,
      client_name: f.clientName,
      month_key: `${yy}${mm}`,
      is_complete: true,
      completion_value: "TRUE",
      raw_cr2: true,
    };
  });
  f.tables.tenant_key_info[0].recharged_expenses_delivery_pct = 1;
  f.tables.tenant_key_info[0].use_gross_profit_method = "Yes";

  // Seed Year 0 P&L + Year 0 accounting_invoices fallback
  f.tables.accounting_pl_lines = [
    {
      id: makeSyntheticUuid(130230),
      client_id: clientId,
      client_name: f.clientName,
      source_tab: "Year0PLFromApp",
      account_name: "Delivery Costs",
      row_kind: "account",
      section: "Cost of Sales",
      monthly_amounts: [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 0, 0],
      sort_order: 1,
    },
  ];
  f.tables.pulse_jobs = [];
  f.tables.pulse_job_invoices = [];
  f.tables.accounting_invoices = [
    {
      id: makeSyntheticUuid(130240),
      client_id: clientId,
      client_name: f.clientName,
      record_kind: "invoice",
      external_id: "inv-y0-1",
      invoice_number: "INV-001",
      contact_name: "Client A",
      invoice_type: "ACCREC",
      status: "PAID",
      issue_date: "2024-05-15",
      currency_code: "GBP",
      currency_rate: 1,
      sub_total: 10000,
      tax_total: 2000,
      total: 12000,
      amount_paid: 12000,
      amount_due: 0,
      recharged_amount: 8000,
      line_items: [],
      raw_row: [],
    },
    {
      id: makeSyntheticUuid(130241),
      client_id: clientId,
      client_name: f.clientName,
      record_kind: "invoice",
      external_id: "inv-y0-void",
      invoice_number: "INV-002",
      contact_name: "Client B",
      invoice_type: "ACCREC",
      status: "VOIDED",
      issue_date: "2024-06-15",
      currency_code: "GBP",
      currency_rate: 1,
      sub_total: 1000,
      tax_total: 200,
      total: 1200,
      amount_paid: 0,
      amount_due: 0,
      recharged_amount: 500,
      line_items: [],
      raw_row: [],
    },
  ];

  resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });
  memoryCache.clear();
  invalidateMasterEngineCache();
  invalidateMasterCoreCache();
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();

  try {
    // 1. FY2 preview (reading FY1 Outgoings rows 225 & 226 stored with section='system')
    const fy2Prev = await previewPullPrevFyActualExpenses({
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      selectedFyIdx: 1,
    });
    assert.equal(fy2Prev.completedMonthCount, 10);
    assert.equal(fy2Prev.rechargedRecovery.completedTotal, 8000);
    assert.equal(fy2Prev.rechargedRecovery.fullYearTotal, 8000);
    assert.equal(fy2Prev.rechargedRecovery.section, "delivery");
    assert.equal(fy2Prev.rechargedRecovery.source, "outgoings_recovery");
    assert.equal(fy2Prev.rechargedRecovery.monthlyAmounts[10], 0, "Forecast month r225+r226 must net to 0");

    // 2. Current FY1 expenses pull preview (for Budget 'Copy from actual expenses')
    const curPrev = await previewPullCurrentExpenses({
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      selectedFyIdx: 0,
    });
    assert.equal(curPrev.rechargedRecovery.annualTotal, 8000);
    assert.equal(curPrev.rechargedRecovery.monthlyAmounts[0], 800);
    assert.equal(curPrev.rechargedRecovery.monthlyAmounts[10], 0);
    assert.equal(curPrev.rechargedRecovery.section, "delivery");

    // 3. FY1 preview (Year 0 P&L + accounting_invoices fallback, ignoring VOIDED invoice)
    const fy1PrevAcct = await previewPullPrevFyActualExpenses({
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      selectedFyIdx: 0,
    });
    assert.equal(fy1PrevAcct.rechargedRecovery.source, "accounting_invoices");
    assert.equal(fy1PrevAcct.rechargedRecovery.completedTotal, 8000);
    assert.equal(fy1PrevAcct.rechargedRecovery.fullYearTotal, 8000);

    // 4. Year 0 Confirmed pulse_job_invoices takes priority over accounting_invoices when present
    const baseJob = buildPureRelationalPhase9TenantFixture({ clientId }).tables.pulse_jobs[0];
    f.tables.pulse_jobs = [
      { ...baseJob, id: makeSyntheticUuid(130250), client_id: clientId, client_name: f.clientName, tab_type: "confirmed" },
    ];
    f.tables.pulse_job_invoices = [
      {
        id: makeSyntheticUuid(130251),
        client_id: clientId,
        client_name: f.clientName,
        job_id: makeSyntheticUuid(130250),
        slot_order: 0,
        row_offset: 0,
        slot_index: 0,
        amount: 6000,
        invoice_ref: "CINV-1",
        send_date: "2024-04-10",
        status: "Sent",
        of_which_recharged: 4500,
        cost_month: "[Split] Mar-24: 2000 | Apr-24: 2500",
        raw_cells: [],
        field_formulas: {},
        semantic_formulas: {},
      },
    ];
    resetOfflineHarness({
      supabaseSeed: f.tables,
      supabaseOptions: { strictSchema: true },
    });
    memoryCache.clear();
    invalidateMasterEngineCache();
    invalidateMasterCoreCache();
    invalidateSheetContextCache();
    invalidateTenantKeyInfoCache();
    const fy1PrevConf = await previewPullPrevFyActualExpenses({
      clientName: f.clientName,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      selectedFyIdx: 0,
    });
    assert.equal(fy1PrevConf.rechargedRecovery.source, "confirmed_invoices");
    assert.equal(fy1PrevConf.rechargedRecovery.completedTotal, 4500);
  } finally {
    cleanupHarness();
  }
});

test("Cat130-3: ExpensesView computeBulkCopyPlan & extractSourceRechargedRecovery deduct recharged recovery cleanly", () => {
  const { computeBulkCopyPlan, extractSourceRechargedRecovery } = loadExpensesViewHelpers();

  const makeMonths = (vals) =>
    vals.map((v, i) => ({
      colLetter: String.fromCharCode(71 + i),
      label: `M${i + 1}`,
      isoMonth: `2025-${String(i + 1).padStart(2, "0")}`,
      isReconciled: i < 10,
      value: `£${v}`,
    }));

  const targetBlank = Array.from({ length: 12 }, (_, i) => ({
    colLetter: String.fromCharCode(71 + i),
    label: `T${i + 1}`,
    isoMonth: `2026-${String(i + 1).padStart(2, "0")}`,
    isReconciled: false,
    value: "£0",
  }));

  const expensesData = {
    useGpMethod: true,
    rechargedDeliveryPct: 100,
    fyConfigs: [
      { id: "fy1", label: "FY26", monthCols: makeMonths(new Array(12).fill(0)) },
      { id: "fy2", label: "FY27", monthCols: targetBlank },
    ],
    expenses: [
      {
        sheetRow: 126,
        category: "Delivery Freight",
        isDelivery: true,
        deliveryPct: "100%",
        isPopulated: true,
        isSystemRow: false,
        fyData: {
          fy1: { months: makeMonths([1000, 0, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000]) },
          fy2: { months: targetBlank },
        },
      },
      {
        sheetRow: 127,
        category: "Office Rent",
        isDelivery: false,
        deliveryPct: "0%",
        isPopulated: true,
        isSystemRow: false,
        fyData: {
          fy1: { months: makeMonths(new Array(12).fill(500)) },
          fy2: { months: targetBlank },
        },
      },
      {
        sheetRow: 225,
        category: "Recharged expenses (forecast)",
        isDelivery: true,
        deliveryPct: "100%",
        isPopulated: true,
        isSystemRow: true,
        fyData: {
          fy1: { months: makeMonths([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 500, 500]) },
          fy2: { months: targetBlank },
        },
      },
      {
        sheetRow: 226,
        category: "Recharged expenses recovery",
        isDelivery: true,
        deliveryPct: "100%",
        isPopulated: true,
        isSystemRow: true,
        fyData: {
          fy1: { months: makeMonths([0, -800, -800, -800, -800, -800, -800, -800, -800, -800, -500, -500]) },
          fy2: { months: targetBlank },
        },
      },
    ],
  };

  // Non-delivery scope ignores delivery recovery
  const nonDelRec = extractSourceRechargedRecovery({
    expensesData,
    sourceMode: "fy",
    sourceFyIdx: 0,
    targetMonthIndices: Array.from({ length: 12 }, (_, i) => i),
    categoryScope: "non-delivery",
  });
  assert.equal(nonDelRec.hasRecovery, false);

  // Backwards-compatible default (deductRecharged=false) copies gross amounts
  const grossPlan = computeBulkCopyPlan({
    expensesData,
    sourceMode: "fy",
    sourceFyIdx: 0,
    targetFyIdx: 1,
    targetMonthIndices: Array.from({ length: 12 }, (_, i) => i),
    categoryScope: "all",
  });
  const delGrossTotal = grossPlan.changes
    .filter((c) => c.sheetRow === 126)
    .reduce((s, c) => s + Number(c.value.replace(/[£,]/g, "")), 0);
  assert.equal(delGrossTotal, 11000);

  // With deductRecharged=true: £11,000 delivery gross - £7,200 recovery (incl. m=1 timing lag distributed across remaining 11 months)
  // Monthly rounded values: m=0,10,11 = £826 each (3*826 = 2478); m=2..9 = £165 each (8*165 = 1320) -> £3,798 rounded (£3,800 exact)
  const netPlan = computeBulkCopyPlan({
    expensesData,
    sourceMode: "fy",
    sourceFyIdx: 0,
    targetFyIdx: 1,
    targetMonthIndices: Array.from({ length: 12 }, (_, i) => i),
    categoryScope: "all",
    deductRecharged: true,
  });
  assert.equal(netPlan.rechargedInfo.hasRecovery, true);
  assert.equal(netPlan.rechargedInfo.recoveryAmount, 7200);
  assert.equal(netPlan.rechargedInfo.appliedTotal, 7200);
  assert.equal(netPlan.rechargedInfo.netEligibleTotal, 3800);
  assert.equal(netPlan.rechargedInfo.usedTimingLagCarryover, true);
  const delNetTotal = netPlan.changes
    .filter((c) => c.sheetRow === 126)
    .reduce((s, c) => s + Number(c.value.replace(/[£,]/g, "")), 0);
  assert.equal(delNetTotal, 3798);
  const nonDelTotal = netPlan.changes
    .filter((c) => c.sheetRow === 127)
    .reduce((s, c) => s + Number(c.value.replace(/[£,]/g, "")), 0);
  assert.equal(nonDelTotal, 6000, "Non-delivery Office Rent must stay untouched");

  // Single-month copy (sourceMonthIdx=2: £1,000 delivery - £800 recovery = £200/mth across 12 months)
  const monthPlan = computeBulkCopyPlan({
    expensesData,
    sourceMode: "month",
    sourceFyIdx: 0,
    sourceMonthIdx: 2,
    targetFyIdx: 1,
    targetMonthIndices: Array.from({ length: 12 }, (_, i) => i),
    categoryScope: "all",
    deductRecharged: true,
  });
  assert.equal(monthPlan.rechargedInfo.recoveryAmount, 800);
  const delMonthChanges = monthPlan.changes.filter((c) => c.sheetRow === 126);
  assert.equal(delMonthChanges.length, 12);
  assert.ok(delMonthChanges.every((c) => c.value === "£200"));
});

test("Cat130-4: Recharged recovery UI copy uses sentence case and contains zero spreadsheet jargon", () => {
  const modalsSrc = readRel("components/budget/BudgetExpensesModals.jsx");
  const bannerStart = modalsSrc.indexOf("function RechargedRecoveryHelperBanner");
  const bannerEnd = modalsSrc.indexOf("// ─────────────────────────────────────────────────────────────────────────────\n// 1.");
  assert.ok(bannerStart > 0 && bannerEnd > bannerStart, "Expected RechargedRecoveryHelperBanner block");
  const bannerSrc = modalsSrc.slice(bannerStart, bannerEnd);

  const expViewSrc = readRel("components/ExpensesView.jsx");
  const expRechStart = expViewSrc.indexOf("{/* Recharged recovery netting helper */}");
  const expRechEnd = expViewSrc.indexOf("{/* 4. Live Preview */}");
  assert.ok(expRechStart > 0 && expRechEnd > expRechStart, "Expected ExpensesView recharged helper block");
  const expRechSrc = expViewSrc.slice(expRechStart, expRechEnd);

  const forbidden = /\b(row\s*225|row\s*226|outgoings|keyinfo|year0plfromapp|plfromapp|spreadsheet|tab)\b/i;
  assert.equal(forbidden.test(bannerSrc), false, "RechargedRecoveryHelperBanner must not contain spreadsheet jargon");
  assert.equal(forbidden.test(expRechSrc), false, "ExpensesView recharged helper must not contain spreadsheet jargon");
  assert.ok(bannerSrc.includes("Net off "), "Expected sentence-case Net off label in BudgetExpensesModals");
  assert.ok(expRechSrc.includes("Net off "), "Expected sentence-case Net off label in ExpensesView");
});
