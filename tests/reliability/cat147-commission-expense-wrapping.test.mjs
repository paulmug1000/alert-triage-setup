import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";

resetOfflineHarness();

const ROOT = process.cwd();
const readRel = (rel) => readModuleFamilySource(ROOT, rel);

const {
  buildDeepDiveData,
  buildExpenseCategoryDeepDiveData,
} = await import("../../services/deepDiveHelper.js");
const {
  buildPerformanceExpansionNodes,
  bucketExpansionNodesByPeriods,
  buildBudgetVarianceExpansionNodes,
  hasNodeCellPopoverBreakdown,
  buildNodeCellPopoverData,
} = await import("../../services/performanceExpansionHelper.js");
const {
  buildPortalExpensesCommissionViewModel,
  redactCommissionExpenseDetailsForRestrictedUser,
  splitAccountingSupplierAndDesc,
  COMMISSION_PHASING_TOOLTIP,
} = await import("../../utils/commissionExpenseFolding.js");
const {
  buildPortalCommissionExpenseBreakdown,
} = await import("../../services/commissionsService.js");
const {
  computeExpensesOverheadsKpis,
} = await import("../../utils/portalKeyDataKpis.js");

const MONTHS_FY27 = [
  "Apr 26", "May 26", "Jun 26", "Jul 26", "Aug 26", "Sep 26",
  "Oct 26", "Nov 26", "Dec 26", "Jan 27", "Feb 27", "Mar 27",
];
const YMS_FY27 = [
  "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09",
  "2026-10", "2026-11", "2026-12", "2027-01", "2027-02", "2027-03",
];

function makeBaseKeyData({ expenses = [], transactionsByMonth = {}, commissionsMeta = null } = {}) {
  return {
    currencySymbol: "£",
    thousandsSeparator: ",",
    outgoings: {
      headers: { 1: MONTHS_FY27 },
      monthYms: { 1: YMS_FY27 },
      expenses,
      contractors: [],
      dividends: [],
      transactionsByMonth,
      reconciledMonths: { 1: [true, true, true, true, false, false, false, false, false, false, false, false] },
      ...(commissionsMeta ? { commissionsMeta } : {}),
    },
    outgoingsMeta: {
      useGrossProfitMethod: true,
      mode: "Revenue",
      directCostsMode: "Contractors",
    },
    jobs: { confirmed: [], pipeline: [], all: [] },
    salaries: { staff: [] },
  };
}

test("Cat147.1: Option 1A external-only folds Commission phasing into Referral fees (and custom-named category) and preserves £0 offsetting payout months", () => {
  // Apr–Jun: £0 Referral fees bill + £500 phasing = £500 net; Jul: £1,500 Partner Ltd bill - £1,500 phasing = £0 net
  const refMonthly = [0, 0, 0, 1500, ...Array(8).fill(0)];
  const phasingMonthly = [500, 500, 500, -1500, ...Array(8).fill(0)];
  const keyData = makeBaseKeyData({
    expenses: [
      {
        outgoingItemUuid: "exp-ref",
        name: "Referral fees",
        isDelivery: true,
        vat: "Yes",
        rawAllocations: { 1: refMonthly },
      },
      {
        outgoingItemUuid: "exp-ph",
        name: "Commission phasing",
        isDelivery: true,
        isSystemRow: true,
        isCommissionPhasingRow: true,
        vat: "No",
        rawAllocations: { 1: phasingMonthly },
        commissionPhasingByTarget: {
          "exp-ref": {
            "2026-04": 500,
            "2026-05": 500,
            "2026-06": 500,
            "2026-07": -1500,
          },
        },
      },
    ],
    transactionsByMonth: {
      1: {
        3: [{ c: "Referral fees", d: "15 Jul 26", s: "Partner Ltd", r: "BILL-1", n: 1500, v: 300, g: 1800 }],
      },
    },
  });

  const nodes = buildPerformanceExpansionNodes({
    expType: "expDel",
    headerMonths: MONTHS_FY27,
    parentMonthlyValues: [500, 500, 500, 0, ...Array(8).fill(0)],
    parentTotalValue: 1500,
    yearIdx: 1,
    keyData,
  });

  assert.equal(nodes.some((n) => /commission phasing/i.test(n.label)), false, "Standalone Commission phasing row must be hidden at Depth 1");
  const refNode = nodes.find((n) => n.label === "Referral fees");
  assert.ok(refNode, "Depth 1 must preserve client category name 'Referral fees'");
  assert.deepEqual(refNode.monthlyValues.slice(0, 4), [500, 500, 500, 0]);
  assert.equal(refNode.totalValue, 1500);

  const partnerChild = refNode.children.find((c) => c.label === "Partner Ltd");
  const phChild = refNode.children.find((c) => c.label === "Commission phasing");
  assert.ok(partnerChild && phChild);
  assert.equal(partnerChild.monthlyValues[3], 1500);
  assert.deepEqual(phChild.monthlyValues.slice(0, 4), [500, 500, 500, -1500]);
  assert.equal(phChild.isAdjustment, true);

  // Point 2: £0 net July cell remains clickable when children have offsetting values
  assert.equal(hasNodeCellPopoverBreakdown(refNode, 3), true);

  // Single-month buildDeepDiveData for Apr (phasing-only) and Jul (£0 net offsetting)
  const ddApr = buildDeepDiveData({
    ddType: "expDel",
    periodLabel: "Apr 26",
    monthIndex: 0,
    cellValue: "£500",
    yearIndex: 1,
    targetDate: new Date(2026, 3, 1),
    keyData,
  });
  assert.equal(ddApr.items.length, 1);
  assert.equal(ddApr.items[0].name, "Referral fees");
  assert.equal(ddApr.items[0].amount, 500);
  assert.equal(ddApr.items[0].transactions[0].supplier, "Commission phasing (from Commissions)");

  const ddJul = buildDeepDiveData({
    ddType: "expDel",
    periodLabel: "Jul 26",
    monthIndex: 3,
    cellValue: "£0",
    yearIndex: 1,
    targetDate: new Date(2026, 6, 1),
    keyData,
  });
  assert.equal(ddJul.items.length, 1);
  assert.equal(ddJul.items[0].name, "Referral fees");
  assert.equal(ddJul.items[0].amount, 0);
  assert.equal(ddJul.items[0].transactions.some((t) => t.supplier === "Partner Ltd" && t.amount === 1500), true);
  assert.equal(ddJul.items[0].transactions.some((t) => t.supplier === "Commission phasing (from Commissions)" && t.amount === -1500), true);

  // Custom-named external category (e.g., Beyond the Blueprint "Successful proposal development fees")
  const customKd = makeBaseKeyData({
    commissionsMeta: {
      enabled: true,
      pnlRecognitionMode: "job_duration",
      defaultExpenseCategory: "Referral fees",
      deliveryExpenseItemId: "exp-custom-prop",
    },
    expenses: [
      {
        outgoingItemUuid: "exp-custom-prop",
        name: "Successful proposal development fees",
        isDelivery: true,
        rawAllocations: { 1: [0, 0, 1200, ...Array(9).fill(0)] },
      },
      {
        outgoingItemUuid: "exp-ph-custom",
        name: "Commission phasing",
        isDelivery: true,
        isSystemRow: true,
        isCommissionPhasingRow: true,
        rawAllocations: { 1: [400, 400, -800, ...Array(9).fill(0)] },
        commissionPhasingByTarget: {
          "exp-custom-prop": { "2026-04": 400, "2026-05": 400, "2026-06": -800 },
        },
      },
    ],
  });
  const customNodes = buildPerformanceExpansionNodes({
    expType: "expDel",
    headerMonths: MONTHS_FY27,
    parentMonthlyValues: [400, 400, 400, ...Array(9).fill(0)],
    parentTotalValue: 1200,
    yearIdx: 1,
    keyData: customKd,
  });
  const customNode = customNodes.find((n) => n.label === "Successful proposal development fees");
  assert.ok(customNode, "Custom category linked by deliveryExpenseItemId / commissionPhasingByTarget must wrap phasing");
  assert.deepEqual(customNode.monthlyValues.slice(0, 3), [400, 400, 400]);
});

test("Cat147.2: Option 1A employee-only keeps Depth 1 as 'Employee commissions' even when an unused £0 Referral fees row exists", () => {
  const keyData = makeBaseKeyData({
    expenses: [
      {
        outgoingItemUuid: "exp-ref-empty",
        name: "Referral fees",
        isDelivery: true,
        rawAllocations: { 1: Array(12).fill(0) },
      },
      {
        outgoingItemUuid: "exp-emp-only",
        name: "Employee commissions",
        isDelivery: true,
        isSystemRow: true,
        isEmployeeCommissionRow: true,
        rawAllocations: { 1: [320, 320, ...Array(10).fill(0)] },
      },
    ],
  });

  const nodes = buildPerformanceExpansionNodes({
    expType: "expDel",
    headerMonths: MONTHS_FY27,
    parentMonthlyValues: [320, 320, ...Array(10).fill(0)],
    parentTotalValue: 640,
    yearIdx: 1,
    keyData,
  });
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].label, "Employee commissions");
  assert.deepEqual(nodes[0].monthlyValues.slice(0, 2), [320, 320]);
});

test("Cat147.3: Option 1A unified 'Commissions' wraps external + employee + phasing (with collision guard, Quarterly bucketing, and Budget vs Actual)", () => {
  const keyData = makeBaseKeyData({
    expenses: [
      {
        outgoingItemUuid: "exp-comm-lit",
        name: "Commissions",
        isDelivery: true,
        rawAllocations: { 1: [0, 1000, ...Array(10).fill(0)] },
      },
      {
        outgoingItemUuid: "exp-emp-del",
        name: "Employee commissions",
        isDelivery: true,
        isSystemRow: true,
        isEmployeeCommissionRow: true,
        rawAllocations: { 1: [250, 250, ...Array(10).fill(0)] },
      },
      {
        outgoingItemUuid: "exp-ph-del",
        name: "Commission phasing",
        isDelivery: true,
        isSystemRow: true,
        isCommissionPhasingRow: true,
        rawAllocations: { 1: [500, -500, ...Array(10).fill(0)] },
      },
    ],
    transactionsByMonth: {
      1: {
        1: [{ c: "Commissions", d: "10 May 26", s: "Introducer Co", r: "INV-9", n: 1000, v: 200, g: 1200 }],
      },
    },
  });

  const nodes = buildPerformanceExpansionNodes({
    expType: "expDel",
    headerMonths: MONTHS_FY27,
    parentMonthlyValues: [750, 750, ...Array(10).fill(0)],
    parentTotalValue: 1500,
    yearIdx: 1,
    keyData,
  });
  const commNode = nodes.find((n) => n.label === "Commissions");
  assert.ok(commNode);
  assert.deepEqual(commNode.monthlyValues.slice(0, 2), [750, 750]);

  // Collision guard: external "Commissions" becomes Depth 2 "External commissions" -> Depth 3 "Introducer Co" -> Depth 4 Bill
  const extChild = commNode.children.find((c) => c.label === "External commissions");
  const empChild = commNode.children.find((c) => c.label === "Employee commissions");
  const phChild = commNode.children.find((c) => c.label === "Commission phasing");
  assert.ok(extChild && empChild && phChild);
  assert.equal(extChild.depth, 2);
  assert.equal(extChild.children[0]?.label, "Introducer Co");
  assert.equal(extChild.children[0]?.depth, 3);
  assert.equal(extChild.children[0]?.children[0]?.depth, 4);
  assert.equal(empChild.monthlyValues[0], 250);
  assert.equal(phChild.monthlyValues[0], 500);
  assert.equal(phChild.monthlyValues[1], -500);

  // Quarterly bucketing preserves multi-level children
  const qNodes = bucketExpansionNodesByPeriods(nodes, [
    { startIdx: 0, endIdx: 2 },
    { startIdx: 3, endIdx: 5 },
  ]);
  const qComm = qNodes.find((n) => n.label === "Commissions");
  assert.equal(qComm.monthlyValues[0], 1500);
  assert.equal(qComm.children.find((c) => c.label === "External commissions")?.monthlyValues[0], 1000);
  assert.equal(qComm.children.find((c) => c.label === "Employee commissions")?.monthlyValues[0], 500);
  assert.equal(qComm.children.find((c) => c.label === "Commission phasing"), undefined, "Zero-sum Q1/Q2 phasing child is pruned in quarterly view");

  // Budget vs Actual alignment
  const bvNodes = buildBudgetVarianceExpansionNodes({
    metricKey: "expDel",
    viewMode: "ytd",
    limit: 3,
    selectedYearIdx: 0,
    headerMonths: MONTHS_FY27,
    actParentMonthly: [750, 750, ...Array(10).fill(0)],
    budParentMonthly: [600, 600, ...Array(10).fill(0)],
    keyData,
    budgetBreakdown: {
      useGpMethod: true,
      expenses: [
        { name: "Commissions", delPct: 1, months: [600, 600, ...Array(10).fill(0)] },
      ],
    },
  });
  const bvComm = bvNodes.find((n) => n.label === "Commissions");
  assert.ok(bvComm);
  assert.deepEqual(bvComm.actMonthlyValues, [750, 750, 0]);
  assert.deepEqual(bvComm.budMonthlyValues, [600, 600, 0]);
  assert.equal(bvComm.children.some((c) => c.label === "External commissions"), true);
});

test("Cat147.4: syncExternalCommissionPhasingRows_ stores per-target _commissionPhasingByTarget idempotently and relationalInputsService preserves it", async () => {
  const { syncClientCommissionsBeforeRecalc } = await import("../../services/commissionsService.js");
  const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
  invalidateTenantKeyInfoCache();

  const clientId = "14700004-0000-4000-8000-000000000001";
  const expRefId = "14700004-0000-4000-8000-000000000101";
  const expIntroId = "14700004-0000-4000-8000-000000000102";
  const jobId = "14700004-0000-4000-8000-000000000201";
  const agr1Id = "14700004-0000-4000-8000-000000000301";
  const agr2Id = "14700004-0000-4000-8000-000000000302";

  const stub = createInMemorySupabase({
    clients: [{ id: clientId, client_name: "Multi Target Phasing Co", status: "active" }],
    tenant_key_info: [{
      client_id: clientId,
      fy_start_date: "2026-04-01",
      key_info_extra: {
        commissions: { enabled: true, pnlRecognitionMode: "job_duration" },
      },
    }],
    pulse_outgoing_items: [
      {
        id: expRefId,
        client_id: clientId,
        section: "expense",
        row_type: "item",
        sheet_row_num: 150,
        sort_order: 150,
        name: "Referral fees",
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_timing: "Curr",
        delivery_pct: 1,
        monthly_ym_amounts: {},
        monthly_amounts: {},
        raw_scalars: { 0: "Referral fees", 1: "Yes", 2: "Curr", 3: "Curr", 4: 1, _commissionExclusiveRow: true },
        field_notes: {},
        cell_notes: {},
      },
      {
        id: expIntroId,
        client_id: clientId,
        section: "expense",
        row_type: "item",
        sheet_row_num: 151,
        sort_order: 151,
        name: "Introducer fees",
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_timing: "Curr",
        delivery_pct: 1,
        monthly_ym_amounts: {},
        monthly_amounts: {},
        raw_scalars: { 0: "Introducer fees", 1: "Yes", 2: "Curr", 3: "Curr", 4: 1, _commissionExclusiveRow: true },
        field_notes: {},
        cell_notes: {},
      },
    ],
    pulse_jobs: [{
      id: jobId,
      client_id: clientId,
      tab_type: "confirmed",
      customer_name: "Acme",
      job_name: "2-Month Project",
      revenue: 10000,
      start_date: "2027-01-01",
      end_date: "2027-02-28",
    }],
    pulse_job_commissions: [
      {
        id: agr1Id,
        client_id: clientId,
        job_id: jobId,
        tab_type: "confirmed",
        payee_type: "contractor",
        outgoing_item_id: expRefId,
        payee_display_name: "Ref Partner",
        calc_basis: "fixed_amount",
        fixed_amount: 600,
        payment_trigger: "on_client_payment",
      },
      {
        id: agr2Id,
        client_id: clientId,
        job_id: jobId,
        tab_type: "confirmed",
        payee_type: "contractor",
        outgoing_item_id: expIntroId,
        payee_display_name: "Intro Partner",
        calc_basis: "fixed_amount",
        fixed_amount: 400,
        payment_trigger: "on_client_payment",
      },
    ],
    pulse_job_commission_instalments: [
      {
        id: "14700004-0000-4000-8000-000000000401",
        client_id: clientId,
        commission_id: agr1Id,
        job_id: jobId,
        instalment_index: 0,
        status: "payable",
        trigger_date: "2027-02-15",
        scheduled_ym: "2027-02",
        payment_date: "2027-02-15",
        unweighted_amount: 600,
        likelihood_pct: 1,
        effective_amount: 600,
      },
      {
        id: "14700004-0000-4000-8000-000000000402",
        client_id: clientId,
        commission_id: agr2Id,
        job_id: jobId,
        instalment_index: 0,
        status: "payable",
        trigger_date: "2027-02-15",
        scheduled_ym: "2027-02",
        payment_date: "2027-02-15",
        unweighted_amount: 400,
        likelihood_pct: 1,
        effective_amount: 400,
      },
    ],
  });

  let updatesCount = 0;
  const trackedStub = {
    __getRows: (t) => stub.__getRows(t),
    from(tableName) {
      const q = stub.from(tableName);
      if (tableName === "pulse_outgoing_items") {
        const origUpd = q.update.bind(q);
        q.update = (patch) => {
          updatesCount += 1;
          return origUpd(patch);
        };
      }
      return q;
    },
  };

  await syncClientCommissionsBeforeRecalc(trackedStub, clientId, { clientName: "Multi Target Phasing Co" });
  const phRow = trackedStub.__getRows("pulse_outgoing_items").find((o) => o.name === "Commission phasing");
  assert.ok(phRow?.raw_scalars?._commissionPhasingByTarget);
  assert.deepEqual(phRow.raw_scalars._commissionPhasingByTarget[expRefId], { "2027-01": 300, "2027-02": 300, "2027-03": -600 });
  assert.deepEqual(phRow.raw_scalars._commissionPhasingByTarget[expIntroId], { "2027-01": 200, "2027-02": 200, "2027-03": -400 });

  updatesCount = 0;
  const pass2 = await syncClientCommissionsBeforeRecalc(trackedStub, clientId, { clientName: "Multi Target Phasing Co" });
  assert.equal(updatesCount, 0, "Pass 2 must perform 0 updates when _commissionPhasingByTarget is unchanged");
  assert.deepEqual(pass2.dirtyDomains, []);

  const relInputsSrc = readRel("services/relationalInputsService.js");
  assert.ok(relInputsSrc.includes('"_commissionPhasingByTarget"'));
});

test("Cat147.5: Option 3B Expenses view model, cell popover, VAT-accurate Overheads KPIs, and UI guards", () => {
  const formatGBP = (v) => `£${Math.round(Number(v) || 0).toLocaleString("en-GB")}`;
  const parseMoney = (v) => Number(String(v ?? "").replace(/[£,\s]/g, "")) || 0;

  const userItems = [
    { outgoingItemUuid: "u-soft", name: "Software", isDelivery: false, vat: "Yes", allocations: { 1: Array(12).fill("£100") }, rawAllocations: { 1: Array(12).fill(100) } },
    { outgoingItemUuid: "u-ref", name: "Referral fees", isDelivery: false, vat: "Yes", commissionExclusiveRow: true, allocations: { 1: ["£0", "£0", "£0", "£1,500", ...Array(8).fill("£0")] }, rawAllocations: { 1: [0, 0, 0, 1500, ...Array(8).fill(0)] } },
    { outgoingItemUuid: "u-rent", name: "Rent", isDelivery: false, vat: "No", allocations: { 1: Array(12).fill("£1,000") }, rawAllocations: { 1: Array(12).fill(1000) } },
  ];
  const systemItems = [
    {
      outgoingItemUuid: "s-ph",
      name: "Commission phasing (non-delivery)",
      isDelivery: false,
      isSystemRow: true,
      isCommissionPhasingRow: true,
      vat: "No",
      allocations: { 1: ["£500", "£500", "£500", "-£1,500", ...Array(8).fill("£0")] },
      rawAllocations: { 1: [500, 500, 500, -1500, ...Array(8).fill(0)] },
    },
  ];
  const allExpenses = [...userItems, ...systemItems];

  const vmView = buildPortalExpensesCommissionViewModel({
    allExpenses,
    userItems,
    selectedYear: 1,
    monthHeaders: MONTHS_FY27,
    monthYms: YMS_FY27,
    isEditing: false,
    showUnusedItems: false,
    parseMoney,
    formatGBP,
  });
  // Preserves original row order: Software, Referral fees (net phased), Rent
  assert.deepEqual(
    vmView.nonDelivery.displayRows.map((r) => r.name),
    ["Software", "Referral fees", "Rent"]
  );
  const refDisplay = vmView.nonDelivery.displayRows[1];
  assert.equal(refDisplay._commissionBadgeLabel, "Phased");
  assert.deepEqual(refDisplay.rawAllocations[1].slice(0, 4), [500, 500, 500, 0]);
  assert.deepEqual(refDisplay._subRows[0].monthlyNums.slice(0, 4), [0, 0, 0, 1500]);
  assert.deepEqual(refDisplay._subRows[1].monthlyNums.slice(0, 4), [500, 500, 500, -1500]);
  assert.equal(refDisplay._hasZeroNetActivityByMonth[3], true);

  // Edit mode shows unphased user rows + shaded summary row with identical Total
  const vmEdit = buildPortalExpensesCommissionViewModel({
    allExpenses,
    userItems,
    selectedYear: 1,
    monthHeaders: MONTHS_FY27,
    monthYms: YMS_FY27,
    isEditing: true,
    showUnusedItems: false,
    parseMoney,
    formatGBP,
  });
  assert.equal(vmEdit.nonDelivery.editRows[1].rawAllocations[1][3], 1500);
  assert.equal(vmEdit.nonDelivery.editSystemSummaryRows.length, 1);
  assert.equal(vmEdit.nonDelivery.editSystemSummaryRows[0].label, "Commission phasing");
  assert.deepEqual(vmEdit.nonDelivery.editSystemSummaryRows[0].monthlyNums.slice(0, 4), [500, 500, 500, -1500]);

  // Cell popover on £0 July Referral fees cell with Xero bill shows Partner Ltd (+1500) & Commission phasing (-1500), zero Rounding adjustment
  const popJul = buildExpenseCategoryDeepDiveData({
    categoryName: "Referral fees",
    periodLabel: "Jul 26",
    monthIndex: 3,
    yearIndex: 1,
    cellValue: "£0",
    outgoingsData: {
      headers: { 1: MONTHS_FY27 },
      transactionsByMonth: {
        1: {
          3: [{ c: "Referral fees", d: "15 Jul 26", s: "Partner Ltd", r: "BILL-1", n: 1500, v: 300, g: 1800 }],
        },
      },
    },
    commissionBreakdown: { baselineAmount: 1500, phasingAmount: -1500 },
  });
  assert.equal(popJul.items.some((it) => it.name === "Rounding adjustment"), false);
  assert.equal(popJul.items.some((it) => it.supplier === "Partner Ltd" && it.amount === 1500), true);
  assert.equal(popJul.items.some((it) => it.supplier === "Commission phasing (from Commissions)" && it.amount === -1500), true);

  // Overheads KPIs: net phased matches Performance, VAT applies ONLY to Referral fees baseline (+20% on 1500 = +300) and Software (+20% on 1200 = +240)
  const kpis = computeExpensesOverheadsKpis({
    expenses: userItems,
    allExpenses,
    monthYms: { 1: YMS_FY27 },
    headers: { 1: MONTHS_FY27 },
    reconciledMonths: { 1: [true, true, true, true, ...Array(8).fill(false)] },
    selectedYear: 1,
    fyLabel: "FY27",
    vatRate: 0.2,
    todayYmd: "2026-04-15",
  });
  // Apr 26 net = 100 (Software) + 500 (Referral fees phased) + 1000 (Rent) = 1600; gross = 120 + 500 (0% VAT on phasing!) + 1000 = 1620
  assert.equal(kpis.thisMonth.netAmount, 1600);
  assert.equal(kpis.thisMonth.grossAmount, 1620);
  // Jul 26 net = 100 + 0 (Referral fees phased) + 1000 = 1100
  // Total FY net = 1200 (Software) + 1500 (Referral fees) + 12000 (Rent) = 14700
  // Total FY gross = 1440 (Software +20%) + 1800 (Referral fees baseline +20%, phasing 0% VAT!) + 12000 (Rent) = 15240
  assert.equal(kpis.selectedFy.netAmount, 14700);
  assert.equal(kpis.selectedFy.grossAmount, 15240);

  // Static UI / Rule 11 / Rule 18 checks
  const outSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  const expRowsSrc = readRel("components/portal/PerformanceExpandedRows.jsx");
  assert.ok(outSrc.includes("buildPortalExpensesCommissionViewModel"));
  assert.ok(outSrc.includes("expense-comm-subrow-"));
  assert.ok(outSrc.includes("expense-edit-sys-row-"));
  assert.ok(outSrc.includes("Unphased forecast"));
  assert.ok(outSrc.includes("Managed automatically in Commissions"));
  assert.ok(!expRowsSrc.includes("isNonZero && hasNodeCellPopoverBreakdown"));
});

test("Cat147.6: buildPortalCommissionExpenseBreakdown produces exact Eleven-like December payouts, phasing, and recognised P&L sums", async () => {
  const clientId = "14700006-0000-4000-8000-000000000001";
  const refId = "14700006-0000-4000-8000-000000000010";
  const empId = "14700006-0000-4000-8000-000000000020";

  const jobSuzId = "14700006-0000-4000-8000-000000000101";
  const jobBodyId = "14700006-0000-4000-8000-000000000102";
  const jobAliveId = "14700006-0000-4000-8000-000000000103";
  const jobLousinOldId = "14700006-0000-4000-8000-000000000104";
  const serPrimalId = "14700006-0000-4000-8000-000000000201";
  const perPrimalDecId = "14700006-0000-4000-8000-000000000301";
  const serLousinId = "14700006-0000-4000-8000-000000000202";
  const perLousinNovId = "14700006-0000-4000-8000-000000000302";
  const perLousinDecId = "14700006-0000-4000-8000-000000000303";

  const agrSuz = "14700006-0000-4000-8000-000000000401";
  const agrBody = "14700006-0000-4000-8000-000000000402";
  const agrAlive = "14700006-0000-4000-8000-000000000403";
  const agrLousinOld = "14700006-0000-4000-8000-000000000404";
  const agrPrimal = "14700006-0000-4000-8000-000000000405";
  const agrLousinRet = "14700006-0000-4000-8000-000000000406";
  const agrEmp = "14700006-0000-4000-8000-000000000407";

  const stub = createInMemorySupabase({
    clients: [{ id: clientId, client_name: "Eleven Fixture", status: "active" }],
    tenant_key_info: [{
      client_id: clientId,
      fy_start_date: "2026-04-01",
      revenue_spread_method: "EvenByMonth",
      uneven_split: "No",
      key_info_extra: { commissions: { enabled: true, pnlRecognitionMode: "job_duration" } },
    }],
    pulse_outgoing_items: [{
      id: refId,
      client_id: clientId,
      section: "expense",
      row_type: "item",
      sheet_row_num: 151,
      name: "Referral fees",
      delivery_pct: 1,
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      raw_scalars: { _commissionExclusiveRow: true },
    }],
    pulse_employees: [{
      id: empId,
      client_id: clientId,
      employee_name: "Jane Sales",
      delivery_pct: 0,
    }],
    pulse_vat_period_actuals: [
      { client_id: clientId, period_ym: "2026-04", is_reconciled: true },
      { client_id: clientId, period_ym: "2026-08", is_reconciled: true },
      { client_id: clientId, period_ym: "2026-09", is_reconciled: true },
      { client_id: clientId, period_ym: "2026-10", is_reconciled: true },
      { client_id: clientId, period_ym: "2026-11", is_reconciled: true },
    ],
    pulse_jobs: [
      { id: jobSuzId, client_id: clientId, tab_type: "confirmed", job_type: "Project", customer_name: "By Suzannah", job_name: "Ecommerce", start_date: "2026-09-01", end_date: "2027-02-28" },
      { id: jobBodyId, client_id: clientId, tab_type: "confirmed", job_type: "Project", customer_name: "Bodywise", job_name: "Natracare migration", start_date: "2026-12-01", end_date: "2027-06-30" },
      { id: jobAliveId, client_id: clientId, tab_type: "confirmed", job_type: "Project", customer_name: "Alive Publishing", job_name: "Web build", start_date: "2026-04-13", end_date: "2026-07-12" },
      { id: jobLousinOldId, client_id: clientId, tab_type: "confirmed", job_type: "Project", customer_name: "Lousin Apparel", job_name: "Phase 1", start_date: "2026-08-06", end_date: "2026-09-30" },
    ],
    pulse_retainer_series: [
      { id: serPrimalId, client_id: clientId, tab_type: "confirmed", series_type: "variable", customer_name: "PRIMAL STRENGTH", series_name: "Development" },
      { id: serLousinId, client_id: clientId, tab_type: "confirmed", series_type: "variable", customer_name: "Lousin Apparel", series_name: "Retainer" },
    ],
    pulse_retainer_periods: [
      { id: perPrimalDecId, client_id: clientId, retainer_series_id: serPrimalId, period_index: 0, period_ym: "2026-12", start_date: "2026-12-01" },
      { id: perLousinNovId, client_id: clientId, retainer_series_id: serLousinId, period_index: 0, period_ym: "2026-11", start_date: "2026-11-01" },
      { id: perLousinDecId, client_id: clientId, retainer_series_id: serLousinId, period_index: 1, period_ym: "2026-12", start_date: "2026-12-01" },
    ],
    pulse_job_commissions: [
      { id: agrSuz, client_id: clientId, job_id: jobSuzId, payee_type: "contractor", outgoing_item_id: refId, payee_display_name: "Noughts & Ones" },
      { id: agrBody, client_id: clientId, job_id: jobBodyId, payee_type: "contractor", outgoing_item_id: refId, payee_display_name: "Noughts & Ones" },
      { id: agrAlive, client_id: clientId, job_id: jobAliveId, payee_type: "contractor", outgoing_item_id: refId, payee_display_name: "Michael Wilson" },
      { id: agrLousinOld, client_id: clientId, job_id: jobLousinOldId, payee_type: "contractor", outgoing_item_id: refId, payee_display_name: "MNC" },
      { id: agrPrimal, client_id: clientId, retainer_series_id: serPrimalId, payee_type: "contractor", outgoing_item_id: refId, payee_display_name: "Noughts & Ones" },
      { id: agrLousinRet, client_id: clientId, retainer_series_id: serLousinId, payee_type: "contractor", outgoing_item_id: refId, payee_display_name: "MNC" },
      { id: agrEmp, client_id: clientId, job_id: jobSuzId, payee_type: "employee", employee_id: empId, payee_display_name: "Jane Sales" },
    ],
    pulse_job_commission_instalments: [
      // By Suzannah: 12 x 609.38 (last 609.32) = 7312.50 -> 6 months Sep..Feb = 1218.75/mo
      { id: "i1", client_id: clientId, commission_id: agrSuz, job_id: jobSuzId, status: "paid", scheduled_ym: "2026-09", effective_amount: 1828.14 },
      { id: "i2", client_id: clientId, commission_id: agrSuz, job_id: jobSuzId, status: "invoiced", external_bill_id: "INV-2234", scheduled_ym: "2026-12", effective_amount: 609.38 },
      { id: "i3", client_id: clientId, commission_id: agrSuz, job_id: jobSuzId, status: "scheduled", scheduled_ym: "2027-01", effective_amount: 4874.98 },
      // Bodywise: total 3997.50 -> 7 months Dec..Jun = 571.07/mo in Dec
      { id: "i4", client_id: clientId, commission_id: agrBody, job_id: jobBodyId, status: "invoiced", external_bill_id: "INV-2238", scheduled_ym: "2026-12", effective_amount: 799.50 },
      { id: "i5", client_id: clientId, commission_id: agrBody, job_id: jobBodyId, status: "scheduled", scheduled_ym: "2027-01", effective_amount: 3198.00 },
      // Alive: 1000 payable in closed Apr -> carry-forward to Dec
      { id: "i6", client_id: clientId, commission_id: agrAlive, job_id: jobAliveId, status: "payable", scheduled_ym: "2026-04", effective_amount: 1000 },
      // Lousin old: Aug + Sep payables -> carry-forward to Dec
      { id: "i7", client_id: clientId, commission_id: agrLousinOld, job_id: jobLousinOldId, status: "payable", scheduled_ym: "2026-08", effective_amount: 140.63 },
      { id: "i8", client_id: clientId, commission_id: agrLousinOld, job_id: jobLousinOldId, status: "payable", scheduled_ym: "2026-09", effective_amount: 140.62 },
      // Primal Strength retainer (combined Dec billed = 2160.60 across Primal + Furniture + FRAHM)
      { id: "i9", client_id: clientId, commission_id: agrPrimal, retainer_period_id: perPrimalDecId, status: "invoiced", external_bill_id: "INV-2201", scheduled_ym: "2026-12", effective_amount: 2160.60 },
      // Lousin retainer: Nov carry-forward 187.50, Dec payable 393.75 (for Nov period), Jan scheduled 187.50 (for Dec period)
      { id: "i10", client_id: clientId, commission_id: agrLousinRet, retainer_period_id: perLousinNovId, status: "payable", scheduled_ym: "2026-11", effective_amount: 187.50 },
      { id: "i11", client_id: clientId, commission_id: agrLousinRet, retainer_period_id: perLousinNovId, status: "payable", scheduled_ym: "2026-12", effective_amount: 393.75 },
      { id: "i12", client_id: clientId, commission_id: agrLousinRet, retainer_period_id: perLousinDecId, status: "scheduled", scheduled_ym: "2027-01", effective_amount: 187.50 },
      // Employee commission
      { id: "i13", client_id: clientId, commission_id: agrEmp, job_id: jobSuzId, status: "scheduled", scheduled_ym: "2026-12", effective_amount: 600 },
    ],
  });

  const details = await buildPortalCommissionExpenseBreakdown({
    supabase: stub,
    clientId,
    clientName: "Eleven Fixture",
    todayYmd: "2026-12-18",
  });
  assert.ok(details);
  assert.equal(details.firstOpenForecastYm, "2026-12");

  const decOpen = details.openPayoutsByTargetYm[refId]["2026-12"];
  const decOpenSum = Math.round(decOpen.reduce((s, p) => s + p.amount, 0) * 100) / 100;
  assert.equal(decOpenSum, 5431.98);
  assert.equal(decOpen.some((p) => p.payee === "Michael Wilson" && p.isCarryForward && p.origYm === "2026-04"), true);
  assert.equal(decOpen.some((p) => p.payee === "Noughts & Ones" && p.statusLabel === "Bill INV-2238"), true);

  const decRecSum = Math.round(
    details.jobLedger.reduce((s, e) => s + (Number(e.recognisedByYm["2026-12"]) || 0), 0) * 100
  ) / 100;
  const decPhSum = Math.round(
    details.jobLedger.reduce((s, e) => s + (Number(e.phasingByYm["2026-12"]) || 0), 0) * 100
  ) / 100;
  assert.equal(decRecSum, 4137.92);
  assert.equal(decPhSum, -1294.06);
  assert.equal(details.employeeJobEntries.length, 1);
  assert.equal(details.employeeJobEntries[0].payee, "Jane Sales");
});

test("Cat147.7: Option 1 Performance tree replaces Forecast/unallocated with Payee rows, expandable phasing, and top-level Recognised in P&L by job", () => {
  const refId = "14700007-0000-4000-8000-000000000010";
  const decIdx = 8; // Dec 26 in FY27
  const novIdx = 7; // Nov 26
  const refBaseline = Array(12).fill(0);
  refBaseline[novIdx] = 2769.98;
  refBaseline[decIdx] = 5431.98;
  const phasingVals = Array(12).fill(0);
  phasingVals[novIdx] = 1190.62;
  phasingVals[decIdx] = -1294.06;

  const commDetails = {
    pnlRecognitionMode: "job_duration",
    closedActualYms: ["2026-11"],
    firstOpenForecastYm: "2026-12",
    targetItemMeta: { [refId]: { name: "Referral fees", delFrac: 1, isExpenseRow: true } },
    openPayoutsByTargetYm: {
      [refId]: {
        "2026-12": [
          { payee: "Noughts & Ones", jobLabel: "By Suzannah · Ecommerce", amount: 609.38, status: "invoiced", statusLabel: "Bill INV-2234", isCarryForward: false, spanLabel: "Sep 26 – Feb 27", jobTarget: { jobId: "j-suz", customerName: "By Suzannah", jobName: "Ecommerce", stage: "confirmed" } },
          { payee: "Noughts & Ones", jobLabel: "Bodywise · Natracare", amount: 799.50, status: "invoiced", statusLabel: "Bill INV-2238", isCarryForward: false, spanLabel: "Dec 26 – Jun 27", jobTarget: { jobId: "j-body", customerName: "Bodywise", jobName: "Natracare", stage: "confirmed" } },
          { payee: "Noughts & Ones", jobLabel: "PRIMAL STRENGTH · Retainer", amount: 2160.60, status: "invoiced", statusLabel: "Bill INV-2201", isCarryForward: false, spanLabel: "Retainer" },
          { payee: "Michael Wilson", jobLabel: "Alive Publishing · Web build", amount: 1000.00, status: "payable", statusLabel: "Payable · carry-forward from Apr 26", isCarryForward: true, origYm: "2026-04", spanLabel: "Apr 26 – Jul 26", jobTarget: { jobId: "j-alive", customerName: "Alive Publishing", jobName: "Web build", stage: "confirmed" } },
          { payee: "MNC", jobLabel: "Lousin Apparel · Retainer", amount: 862.50, status: "payable", statusLabel: "Payable", isCarryForward: false, spanLabel: "Retainer" },
        ],
      },
    },
    jobLedger: [
      { key: "k-suz", targetItemId: refId, targetCategoryName: "Referral fees", isExpenseRow: true, delFrac: 1, payee: "Noughts & Ones", jobLabel: "By Suzannah · Ecommerce", spanLabel: "Sep 26 – Feb 27", jobTarget: { jobId: "j-suz", customerName: "By Suzannah", jobName: "Ecommerce", stage: "confirmed" }, recognisedByYm: { "2026-12": 1218.75 }, baselineByYm: { "2026-12": 609.38 }, phasingByYm: { "2026-12": 609.37 } },
      { key: "k-body", targetItemId: refId, targetCategoryName: "Referral fees", isExpenseRow: true, delFrac: 1, payee: "Noughts & Ones", jobLabel: "Bodywise · Natracare", spanLabel: "Dec 26 – Jun 27", jobTarget: { jobId: "j-body", customerName: "Bodywise", jobName: "Natracare", stage: "confirmed" }, recognisedByYm: { "2026-12": 571.07 }, baselineByYm: { "2026-12": 799.50 }, phasingByYm: { "2026-12": -228.43 } },
      { key: "k-primal", targetItemId: refId, targetCategoryName: "Referral fees", isExpenseRow: true, delFrac: 1, payee: "Noughts & Ones", jobLabel: "PRIMAL STRENGTH · Retainer", spanLabel: "Retainer", recognisedByYm: { "2026-12": 2160.60 }, baselineByYm: { "2026-12": 2160.60 }, phasingByYm: {} },
      { key: "k-alive", targetItemId: refId, targetCategoryName: "Referral fees", isExpenseRow: true, delFrac: 1, payee: "Michael Wilson", jobLabel: "Alive Publishing · Web build", spanLabel: "Apr 26 – Jul 26", jobTarget: { jobId: "j-alive", customerName: "Alive Publishing", jobName: "Web build", stage: "confirmed" }, recognisedByYm: {}, baselineByYm: { "2026-12": 1000.00 }, phasingByYm: { "2026-12": -1000.00 } },
      { key: "k-lousin", targetItemId: refId, targetCategoryName: "Referral fees", isExpenseRow: true, delFrac: 1, payee: "MNC", jobLabel: "Lousin Apparel · Retainer", spanLabel: "Retainer", recognisedByYm: { "2026-12": 187.50 }, baselineByYm: { "2026-12": 862.50 }, phasingByYm: { "2026-12": -675.00 } },
    ],
    employeeJobEntries: [],
  };

  const keyData = {
    outgoings: {
      headers: { 1: MONTHS_FY27 },
      reconciledMonths: { 1: Array.from({ length: 12 }, (_, m) => m <= novIdx) },
      expenses: [
        { outgoingItemUuid: refId, name: "Referral fees", isDelivery: true, commissionExclusiveRow: true, rawAllocations: { 1: refBaseline } },
        { outgoingItemUuid: "ph-del", name: "Commission phasing", isDelivery: true, isCommissionPhasingRow: true, rawAllocations: { 1: phasingVals } },
      ],
      transactionsByMonth: {
        1: {
          [novIdx]: [{ c: "Referral fees", d: "30-Nov-26", s: "Noughts & Ones", r: "INV-2190", n: 2769.98, v: 0, g: 2769.98 }],
        },
      },
      commissionExpenseDetails: commDetails,
    },
  };

  const nodes = buildPerformanceExpansionNodes({
    expType: "expDel",
    headerMonths: MONTHS_FY27,
    parentMonthlyValues: refBaseline.map((v, m) => Math.round((v + phasingVals[m]) * 100) / 100),
    yearIdx: 1,
    keyData,
  });

  const refNode = nodes.find((n) => n.label === "Referral fees");
  assert.ok(refNode);
  assert.equal(refNode.monthlyValues[decIdx], 4137.92);
  assert.equal(refNode.children.some((c) => c.label === "Forecast / unallocated"), false, "Open Dec payouts fully attributed to Payees");

  const noughts = refNode.children.find((c) => c.label === "Noughts & Ones");
  const mw = refNode.children.find((c) => c.label === "Michael Wilson");
  const mnc = refNode.children.find((c) => c.label === "MNC");
  assert.equal(noughts.monthlyValues[novIdx], 2769.98);
  assert.equal(noughts.monthlyValues[decIdx], 3569.48);
  assert.equal(mw.monthlyValues[decIdx], 1000);
  assert.equal(mw.children[0].subLabel, "Payable · carry-forward from Apr 26");
  assert.equal(mw.children[0].jobTarget?.jobId, "j-alive");
  assert.equal(mnc.monthlyValues[decIdx], 862.5);

  const phNode = refNode.children.find((c) => c.label === "Commission phasing");
  assert.equal(phNode.children.filter((c) => !c.isAdjustment).length, 4);
  assert.equal(hasNodeCellPopoverBreakdown(phNode, decIdx), true);
  const phPop = buildNodeCellPopoverData({ node: phNode, mIdx: decIdx, periodLabel: "Dec 26", cellVal: -1294.06 });
  assert.equal(phPop.items.length, 4);
  const bodyPh = phPop.items.find((it) => it.name.includes("Bodywise"));
  assert.ok(bodyPh.detail.includes("Recognised £571 vs £800 billed/forecast"));
  assert.equal(bodyPh.jobTarget?.jobId, "j-body");

  const topPop = buildNodeCellPopoverData({ node: refNode, mIdx: decIdx, periodLabel: "Dec 26", cellVal: 4137.92 });
  assert.equal(Array.isArray(topPop.sections), true);
  assert.equal(topPop.sections[0].title, "Recognised in P&L by job");
  assert.equal(topPop.sections[0].defaultExpanded, true);
  assert.equal(topPop.sections[0].items.length, 4);
  const sec1Sum = Math.round(topPop.sections[0].items.reduce((s, it) => s + it.amount, 0) * 100) / 100;
  assert.equal(sec1Sum, 4137.92);
  assert.equal(topPop.sections[1].isDivider, true);
  assert.equal(topPop.sections[2].title, "Billed & forecast payouts");
  assert.equal(topPop.sections[2].defaultExpanded, false);
  assert.equal(topPop.sections[3].title, "Commission phasing");
  assert.equal(topPop.sections[3].amount, -1294.06);

  // Quarterly bucketing keeps phasingExplain & commissionTopPopoverMeta aligned
  const qNodes = bucketExpansionNodesByPeriods(nodes, [{ label: "Q3", startIdx: 6, endIdx: 8 }]);
  const qRef = qNodes.find((n) => n.label === "Referral fees");
  assert.ok(qRef.commissionTopPopoverMeta);
  const qTopPop = buildNodeCellPopoverData({ node: qRef, mIdx: 0, periodLabel: "Q3", cellVal: qRef.monthlyValues[0] });
  assert.equal(qTopPop.sections[0].title, "Recognised in P&L by job");

  // Budget vs Actual carries commissionTopPopoverMeta
  const bvaNodes = buildBudgetVarianceExpansionNodes({
    metricKey: "expDel",
    selectedYearIdx: 0,
    keyData,
    headerMonths: MONTHS_FY27,
  });
  const bvaRef = bvaNodes.find((n) => n.label === "Referral fees");
  assert.ok(bvaRef.commissionTopPopoverMeta);
  assert.equal(hasNodeCellPopoverBreakdown(bvaRef, decIdx), true);

  // Direct buildDeepDiveData regression test (catches missing ccySymbol in buildRecognisedJobTxns)
  const ddDec = buildDeepDiveData({
    ddType: "expDel",
    periodLabel: "Dec 26",
    monthIndex: decIdx,
    yearIndex: 1,
    targetDate: new Date(2026, 11, 1),
    cellValue: 4137.92,
    keyData,
  });
  const ddRef = ddDec.items.find((it) => it.name === "Referral fees");
  assert.ok(ddRef);
  assert.equal(ddRef.amount, 4137.92);
  assert.equal(ddRef.transactions.length, 4);
  assert.ok(ddRef.transactions.every((t) => String(t.ref || "").includes("£")));
});

test("Cat147.8: Option 3B Expenses view model builds Payee sub-rows, clickable phasing popover items, and top-level Recognised in P&L sections", () => {
  const refId = "14700008-0000-4000-8000-000000000010";
  const decIdx = 8;
  const refBaseline = Array(12).fill(0);
  refBaseline[decIdx] = 5431.98;
  const phasingVals = Array(12).fill(0);
  phasingVals[decIdx] = -1294.06;
  const refItem = { outgoingItemUuid: refId, name: "Referral fees", isDelivery: true, commissionExclusiveRow: true, rawAllocations: { 1: refBaseline }, allocations: { 1: refBaseline.map((v) => `£${v}`) } };
  const phItem = { outgoingItemUuid: "ph-del", name: "Commission phasing", isDelivery: true, isCommissionPhasingRow: true, rawAllocations: { 1: phasingVals }, allocations: { 1: phasingVals.map((v) => `£${v}`) } };
  const commDetails = {
    pnlRecognitionMode: "job_duration",
    closedActualYms: ["2026-11"],
    firstOpenForecastYm: "2026-12",
    targetItemMeta: { [refId]: { name: "Referral fees", delFrac: 1, isExpenseRow: true } },
    openPayoutsByTargetYm: {
      [refId]: {
        "2026-12": [
          { payee: "Noughts & Ones", jobLabel: "By Suzannah · Ecommerce", amount: 3569.48, status: "invoiced", statusLabel: "Bill INV-2234" },
          { payee: "Michael Wilson", jobLabel: "Alive Publishing · Web build", amount: 1000, status: "payable", statusLabel: "Payable · carry-forward from Apr 26" },
          { payee: "MNC", jobLabel: "Lousin Apparel · Retainer", amount: 862.50, status: "payable", statusLabel: "Payable" },
        ],
      },
    },
    jobLedger: [
      { key: "k1", targetItemId: refId, targetCategoryName: "Referral fees", isExpenseRow: true, delFrac: 1, payee: "Noughts & Ones", jobLabel: "By Suzannah · Ecommerce", spanLabel: "Sep 26 – Feb 27", recognisedByYm: { "2026-12": 3950.42 }, baselineByYm: { "2026-12": 3569.48 }, phasingByYm: { "2026-12": 380.94 } },
      { key: "k2", targetItemId: refId, targetCategoryName: "Referral fees", isExpenseRow: true, delFrac: 1, payee: "Michael Wilson", jobLabel: "Alive Publishing · Web build", spanLabel: "Apr 26 – Jul 26", recognisedByYm: {}, baselineByYm: { "2026-12": 1000 }, phasingByYm: { "2026-12": -1000 } },
      { key: "k3", targetItemId: refId, targetCategoryName: "Referral fees", isExpenseRow: true, delFrac: 1, payee: "MNC", jobLabel: "Lousin Apparel · Retainer", spanLabel: "Retainer", recognisedByYm: { "2026-12": 187.50 }, baselineByYm: { "2026-12": 862.50 }, phasingByYm: { "2026-12": -675 } },
    ],
    employeeJobEntries: [],
  };

  const vm = buildPortalExpensesCommissionViewModel({
    allExpenses: [refItem, phItem],
    userItems: [refItem],
    selectedYear: 1,
    monthHeaders: MONTHS_FY27,
    monthYms: YMS_FY27,
    transactionsByMonthForYear: [],
    commissionExpenseDetails: commDetails,
    isEditing: false,
  });

  const viewRef = vm.delivery.viewRows.find((r) => r.name === "Referral fees");
  assert.equal(viewRef.rawAllocations[1][decIdx], 4137.92);
  assert.equal(viewRef._subRows.some((s) => s.label === "Noughts & Ones"), true);
  assert.equal(viewRef._subRows.some((s) => s.label === "Michael Wilson"), true);
  assert.equal(viewRef._subRows.some((s) => s.label === "MNC"), true);
  const phSub = viewRef._subRows.find((s) => s.label === "Commission phasing");
  assert.equal(phSub.monthlyPopoverItems[decIdx].length, 3);

  const dd = buildExpenseCategoryDeepDiveData({
    categoryName: "Referral fees",
    periodLabel: "Dec 26",
    monthIndex: decIdx,
    yearIndex: 1,
    cellValue: 4137.92,
    outgoingsData: { headers: { 1: MONTHS_FY27 }, transactionsByMonth: {} },
    commissionBreakdown: {
      baselineAmount: 5431.98,
      phasingAmount: -1294.06,
      topBreakdown: viewRef._commissionTopBreakdownByMonth[decIdx],
    },
  });
  assert.equal(dd.sections[0].title, "Recognised in P&L by job");
  assert.equal(dd.sections[0].defaultExpanded, true);
  const flatItemsSum = Math.round(dd.items.reduce((s, it) => s + it.amount, 0) * 100) / 100;
  assert.equal(flatItemsSum, 4137.92);
});

test("Cat147.9: redactCommissionExpenseDetailsForRestrictedUser strips employeeJobEntries and restricted names without mutating input", () => {
  const raw = {
    pnlRecognitionMode: "job_duration",
    openPayoutsByTargetYm: {
      r1: {
        "2026-12": [
          { payee: "Noughts & Ones", jobLabel: "Acme", amount: 500 },
          { payee: "Secret Director", jobLabel: "Bonus", amount: 900 },
        ],
      },
    },
    jobLedger: [
      { payee: "Noughts & Ones", jobLabel: "Acme" },
      { payee: "Secret Director", jobLabel: "Bonus" },
    ],
    employeeJobEntries: [{ payee: "Jane Sales", jobLabel: "Acme", baseRecognisedByYm: { "2026-12": 600 } }],
  };
  const redacted = redactCommissionExpenseDetailsForRestrictedUser(raw, (nm) => String(nm || "").includes("Director"));
  assert.deepEqual(redacted.employeeJobEntries, []);
  assert.equal(redacted.restricted, true);
  assert.equal(redacted.openPayoutsByTargetYm.r1["2026-12"].length, 1);
  assert.equal(redacted.jobLedger.length, 1);
  // Original cached object must remain unmutated
  assert.equal(raw.employeeJobEntries.length, 1);
  assert.equal(raw.openPayoutsByTargetYm.r1["2026-12"].length, 2);
});

test("Cat147.10: Supplier grouping collapses 'Contact (Desc)' under base supplier, sorts alphabetically with system rows last, and attaches Commission phasing tooltip", () => {
  // 1. splitAccountingSupplierAndDesc edge cases
  assert.deepEqual(
    splitAccountingSupplierAndDesc("Noughts & Ones (Referral fee for Suzannah London (Ref: ELE-R002))"),
    {
      supplier: "Noughts & Ones",
      lineDesc: "Referral fee for Suzannah London (Ref: ELE-R002)",
      isSystemSupplier: false,
    }
  );
  assert.deepEqual(
    splitAccountingSupplierAndDesc("Xero (UK) Ltd (Standard Subscription)"),
    {
      supplier: "Xero (UK) Ltd",
      lineDesc: "Standard Subscription",
      isSystemSupplier: false,
    }
  );
  assert.deepEqual(
    splitAccountingSupplierAndDesc("Bodywise (UK) Ltd"),
    {
      supplier: "Bodywise (UK) Ltd",
      lineDesc: "",
      isSystemSupplier: false,
    }
  );
  assert.deepEqual(
    splitAccountingSupplierAndDesc("Journal / adjustment (from P&L)"),
    {
      supplier: "Journal / adjustment (from P&L)",
      lineDesc: "",
      isSystemSupplier: true,
    }
  );

  // 2. End-to-end Performance, Budget vs Actual, and Expenses View grouping, sorting & tooltip
  const refId = "14700010-0000-4000-8000-000000000010";
  const octIdx = 6; // Oct 26
  const decIdx = 8; // Dec 26
  const refBaseline = Array(12).fill(0);
  refBaseline[octIdx] = 2682.53;
  refBaseline[decIdx] = 5431.98;
  const phasingVals = Array(12).fill(0);
  phasingVals[octIdx] = 609.37;
  phasingVals[decIdx] = -1294.06;

  const commDetails = {
    pnlRecognitionMode: "job_duration",
    closedActualYms: ["2026-10"],
    firstOpenForecastYm: "2026-12",
    targetItemMeta: { [refId]: { name: "Referral fees", delFrac: 1, isExpenseRow: true } },
    openPayoutsByTargetYm: {
      [refId]: {
        "2026-12": [
          { payee: "Noughts & Ones", jobLabel: "By Suzannah · Ecommerce", amount: 3569.48, status: "invoiced", statusLabel: "Bill INV-2234" },
          { payee: "Michael Wilson", jobLabel: "Alive Publishing · Web build", amount: 1000, status: "payable", statusLabel: "Payable · carry-forward from Apr 26" },
          { payee: "MNC", jobLabel: "Lousin Apparel · Retainer", amount: 862.50, status: "payable", statusLabel: "Payable" },
        ],
      },
    },
    jobLedger: [
      { key: "k-suz", targetItemId: refId, targetCategoryName: "Referral fees", isExpenseRow: true, delFrac: 1, payee: "Noughts & Ones", jobLabel: "By Suzannah · Ecommerce", spanLabel: "Sep 26 – Feb 27", recognisedByYm: { "2026-12": 1218.75 }, baselineByYm: { "2026-12": 609.38 }, phasingByYm: { "2026-12": 609.37 } },
      { key: "k-alive", targetItemId: refId, targetCategoryName: "Referral fees", isExpenseRow: true, delFrac: 1, payee: "Michael Wilson", jobLabel: "Alive Publishing · Web build", spanLabel: "Apr 26 – Jul 26", recognisedByYm: {}, baselineByYm: { "2026-12": 1000 }, phasingByYm: { "2026-12": -1000 } },
    ],
    employeeJobEntries: [],
  };

  const closedOctTxns = [
    { c: "Referral fees", d: "1-Oct-26", s: "Noughts & Ones (Introduction fee for Primal Strength 4/6 (Ref: ELE-I002))", r: "INV-2199", n: 1008, v: 201.6, g: 1209.6 },
    { c: "Referral fees", d: "1-Oct-26", s: "Noughts & Ones (Referral fee for Suzannah London 2/10 (Ref: ELE-R007))", r: "INV-2199", n: 609.38, v: 121.88, g: 731.26 },
    { c: "Referral fees", d: "1-Oct-26", s: "Noughts & Ones (Introduction fee for FRAHM 4/6 (Ref: ELE-I006))", r: "INV-2199", n: 375, v: 75, g: 450 },
    { c: "Referral fees", d: "1-Oct-26", s: "Noughts & Ones (Introduction fee for Furniture Online 3/6 (Ref: ELE-I004))", r: "INV-2199", n: 777.6, v: 155.52, g: 933.12 },
    { c: "Referral fees", d: "31-Oct-26", s: "Journal / adjustment (from P&L)", r: "P&L", n: -87.45, v: 0, g: -87.45 },
  ];

  const refItem = {
    outgoingItemUuid: refId,
    name: "Referral fees",
    isDelivery: true,
    commissionExclusiveRow: true,
    rawAllocations: { 1: refBaseline },
    allocations: { 1: refBaseline.map((v) => `£${v}`) },
  };
  const phItem = {
    outgoingItemUuid: "ph-del",
    name: "Commission phasing",
    isDelivery: true,
    isCommissionPhasingRow: true,
    rawAllocations: { 1: phasingVals },
    allocations: { 1: phasingVals.map((v) => `£${v}`) },
  };

  const keyData = {
    outgoings: {
      headers: { 1: MONTHS_FY27 },
      reconciledMonths: { 1: Array.from({ length: 12 }, (_, m) => m === octIdx) },
      expenses: [refItem, phItem],
      transactionsByMonth: { 1: { [octIdx]: closedOctTxns } },
      commissionExpenseDetails: commDetails,
    },
  };

  const nodes = buildPerformanceExpansionNodes({
    expType: "expDel",
    headerMonths: MONTHS_FY27,
    parentMonthlyValues: refBaseline.map((v, m) => Math.round((v + phasingVals[m]) * 100) / 100),
    yearIdx: 1,
    keyData,
  });

  const refNode = nodes.find((n) => n.label === "Referral fees");
  assert.ok(refNode);
  assert.deepEqual(
    refNode.children.map((c) => c.label),
    ["Michael Wilson", "MNC", "Noughts & Ones", "Journal / adjustment (from P&L)", "Commission phasing"]
  );

  const noughts = refNode.children.find((c) => c.label === "Noughts & Ones");
  assert.equal(noughts.monthlyValues[octIdx], 2769.98);
  assert.equal(noughts.monthlyValues[decIdx], 3569.48);
  // Individual line descriptions sit under Noughts & Ones, sorted alphabetically
  assert.deepEqual(
    noughts.children.map((c) => c.label),
    [
      "By Suzannah · Ecommerce",
      "Introduction fee for FRAHM 4/6 (Ref: ELE-I006)",
      "Introduction fee for Furniture Online 3/6 (Ref: ELE-I004)",
      "Introduction fee for Primal Strength 4/6 (Ref: ELE-I002)",
      "Referral fee for Suzannah London 2/10 (Ref: ELE-R007)",
    ]
  );

  const jnl = refNode.children.find((c) => c.label === "Journal / adjustment (from P&L)");
  assert.equal(jnl.isAdjustment, true);
  assert.equal(jnl.monthlyValues[octIdx], -87.45);
  assert.equal(jnl.children.length, 0);

  const phNode = refNode.children.find((c) => c.label === "Commission phasing");
  assert.equal(phNode.tooltip, COMMISSION_PHASING_TOOLTIP);
  assert.equal(phNode.tooltip, "Adjustments to align commission with recognised revenue");

  // Budget vs Actual forwards tooltip on Commission phasing
  const bvaNodes = buildBudgetVarianceExpansionNodes({
    metricKey: "expDel",
    selectedYearIdx: 0,
    keyData,
    headerMonths: MONTHS_FY27,
  });
  const bvaRef = bvaNodes.find((n) => n.label === "Referral fees");
  const bvaPh = bvaRef.children.find((c) => c.label === "Commission phasing");
  assert.equal(bvaPh.tooltip, "Adjustments to align commission with recognised revenue");

  // Expenses View model merges closed & open Noughts & Ones, sorts alphabetically with system rows last, and attaches tooltip
  const vm = buildPortalExpensesCommissionViewModel({
    allExpenses: [refItem, phItem],
    userItems: [refItem],
    selectedYear: 1,
    monthHeaders: MONTHS_FY27,
    monthYms: YMS_FY27,
    transactionsByMonthForYear: Array.from({ length: 12 }, (_, m) => (m === octIdx ? closedOctTxns : [])),
    commissionExpenseDetails: commDetails,
    isEditing: false,
  });
  const viewRef = vm.delivery.viewRows.find((r) => r.name === "Referral fees");
  assert.deepEqual(
    viewRef._subRows.map((s) => s.label),
    ["Michael Wilson", "MNC", "Noughts & Ones", "Journal / adjustment (from P&L)", "Commission phasing"]
  );
  assert.equal(
    viewRef._subRows.find((s) => s.label === "Commission phasing").tooltip,
    "Adjustments to align commission with recognised revenue"
  );
  assert.equal(
    vm.delivery.editSystemSummaryRows.find((s) => s.label === "Commission phasing").tooltip,
    "Adjustments to align commission with recognised revenue"
  );

  // Verify InlineRowTooltipBadge is wired into PerformanceExpandedRows & PortalOutgoingsView
  const expRowsSrc = readRel("components/portal/PerformanceExpandedRows.jsx");
  const outSrc = readRel("components/portal/PortalOutgoingsView.jsx");
  assert.ok(expRowsSrc.includes("export function InlineRowTooltipBadge"));
  assert.ok(expRowsSrc.includes("node.tooltip && <InlineRowTooltipBadge"));
  assert.ok(outSrc.includes("InlineRowTooltipBadge"));
  assert.ok(outSrc.includes("sub.tooltip && <InlineRowTooltipBadge"));
  assert.ok(outSrc.includes("sr.tooltip && <InlineRowTooltipBadge"));
});
