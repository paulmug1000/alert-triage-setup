import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const {
  compileWeeklyCashflowModel,
  extractUpcomingUnpaidInvoices,
} = await import("../../services/weeklyCashflowEngine.js");
const {
  extractSandboxCandidateInvoices,
  applyWhatIfSandboxToWeekly,
} = await import("../../utils/cashWhatIfSandboxHelper.js");
const {
  resolveWeeklyItemDisplayLabel,
  buildWeeklySummaryCellPopover,
  buildWeeklyItemPopover,
  buildWeeklyRunningBalancePopover,
} = await import("../../utils/weeklyCashflowPopoverHelper.js");
const { buildWeeklyRunningBalanceRows } = await import("../../utils/cashflowHorizonAndBasisHelper.js");

const ROOT = path.resolve(import.meta.dirname, "../..");

function makeBaseWeeklyArgs(overrides = {}) {
  return {
    todayYmd: "2026-12-01",
    basisKey: "weighted",
    openingBalance: 25000,
    vatRate: 0.2,
    defaultDaysToPay: 0,
    paymentDayProfile: {
      netPayDay: 4,
      dividendsDay: 4,
      vatDdDay: 6,
      corpTaxDay: 3,
    },
    bankPotSummary: {
      latestPeriodYm: "2026-11",
      operatingCash: 18000,
      savingsCash: 7000,
      taxReserveCash: 12000,
      includedAccounts: [
        { name: "Main Current", amount: 18000, accountRole: "operating" },
        { name: "Business Saver", amount: 7000, accountRole: "savings" },
      ],
    },
    jobs: [
      {
        id: "job-conf-1",
        tab_type: "confirmed",
        job_type: "Project",
        project_code: "ACME-10",
        customer_name: "Acme Ltd",
        job_name: "Brand Refresh",
        vat_applicable: "Yes",
      },
      {
        id: "job-pipe-1",
        tab_type: "pipeline",
        job_type: "Project",
        project_code: "BETA-20",
        customer_name: "Beta Corp",
        job_name: "New Site",
        vat_applicable: "Yes",
        likelihood_pct: 50,
      },
      {
        id: "job-var-ret",
        tab_type: "confirmed",
        job_type: "Retainer",
        retainer_series_id: "series-seo-1",
        project_code: "SEO-RET",
        customer_name: "Gamma PLC",
        job_name: "SEO Retainer - Dec 2026",
        vat_applicable: "No",
      },
      {
        id: "job-pipe-ret",
        tab_type: "pipeline",
        job_type: "Retainer",
        project_code: "PR-RET",
        customer_name: "Delta Co",
        job_name: "Monthly PR",
        vat_applicable: "No",
        likelihood_pct: 80,
        start_date: "2026-12-01",
        end_date: "2027-02-28",
        no_end_date: false,
      },
    ],
    invoices: [
      {
        id: "inv-conf-1",
        job_id: "job-conf-1",
        amount: 10000,
        invoice_ref: "INV-101",
        send_date: "2026-12-02",
        days_to_pay: 0,
        status: "Sent",
      },
      {
        id: "inv-pipe-1",
        job_id: "job-pipe-1",
        amount: 6000,
        invoice_ref: "PLACE-P1",
        send_date: "2026-12-05",
        days_to_pay: 0,
        status: "",
        is_placeholder: true,
      },
      {
        id: "inv-var-ret",
        job_id: "job-var-ret",
        amount: 3000,
        invoice_ref: "INV-202",
        send_date: "2026-12-03",
        days_to_pay: 0,
        status: "Sent",
      },
      {
        id: "inv-pipe-ret",
        job_id: "job-pipe-ret",
        row_offset: 0,
        slot_index: 0,
        amount: 2000,
        invoice_ref: "PLACE-RET",
        send_date: "2026-12-04",
        days_to_pay: 0,
        status: "",
        is_placeholder: true,
      },
      {
        id: "inv-outside",
        job_id: "job-conf-1",
        amount: 4000,
        invoice_ref: "INV-LATE",
        send_date: "2027-03-10",
        days_to_pay: 0,
        status: "Sent",
      },
    ],
    jobExpenses: [
      {
        id: "exp-1",
        job_id: "job-conf-1",
        description: "Print production",
        amount: 1500,
        vat_applicable: "Yes",
        received_date: "2026-12-04",
        days_to_pay: 0,
        status: "Approved",
      },
    ],
    outgoingItems: [
      { id: "con-item-1", section: "contractor", name: "Alex Designer", vat_applicable: "Yes" },
      {
        id: "ovh-1",
        section: "expense",
        name: "Software",
        vat_applicable: "Yes",
        payment_timing: "Curr",
        invoice_timing: "Curr",
        monthly_ym_amounts: { "2026-12": 1000 },
        raw_scalars: { _cashSchedule: { mode: "follow_pnl", config: { paymentDayOfMonth: 5 } } },
      },
    ],
    contractorEntries: [
      {
        id: "ce-1",
        outgoing_item_id: "con-item-1",
        amount: 500,
        payment_date: "2026-12-05",
        received_date: "2026-12-01",
        description: "UI sprint",
        status: "Approved",
      },
    ],
    monthlyCashflowSeries: [
      { period_ym: "2026-12", metric_key: "R8", numeric_value: -8000 },
      { period_ym: "2026-12", metric_key: "R9", numeric_value: -200 },
      { period_ym: "2026-12", metric_key: "R10", numeric_value: -2500 },
      { period_ym: "2026-12", metric_key: "R11", numeric_value: 0 },
      { period_ym: "2026-12", metric_key: "R19", numeric_value: -1500 },
      { period_ym: "2026-12", metric_key: "R20", numeric_value: -100 },
      { period_ym: "2026-12", metric_key: "R21", numeric_value: -2200 },
      { period_ym: "2026-12", metric_key: "R22", numeric_value: 0 },
    ],
    cashAdjustmentItems: [
      {
        id: "adj-tax-1",
        period_ym: "2026-12",
        target_row_key: "vat_adjustment",
        pipeline_scope: "both",
        effect_mode: "delta",
        amount: -300,
        title: "December catch-up",
        client_note: "Client-visible note",
        internal_note: "SECRET INTERNAL NOTE",
        source_kind: "manual",
        is_active: true,
        metadata: { expectedDateYmd: "2026-12-06" },
      },
      {
        id: "adj-gen-1",
        period_ym: "2026-12",
        target_row_key: "other_cash_movements",
        pipeline_scope: "both",
        effect_mode: "delta",
        amount: 450,
        title: "Grant receipt",
        client_note: "One-off grant",
        internal_note: "SECRET INTERNAL NOTE 2",
        source_kind: "manual",
        is_active: true,
        metadata: { expectedDateYmd: "2026-12-07" },
      },
    ],
    nbCashSeries: {
      hasAnyNb: true,
      months: ["2026-12"],
      series: {
        nb_cash_in: [4000],
        nb_direct_costs_out: [-800],
        nb_vat_delta: [-640],
      },
    },
    ...overrides,
  };
}

function makeSampleKeyData() {
  return {
    thousandsSeparator: ",",
    salaries: {
      monthHeaders: [...new Array(11).fill(""), "Dec-26"],
      deepDive: (() => {
        const rows = [];
        rows[56] = [...new Array(11).fill(0), 5000];
        rows[57] = [...new Array(11).fill(0), 2100];
        rows[58] = [...new Array(11).fill(0), 900];
        return rows;
      })(),
    },
    outgoings: {
      headers: { 1: ["Dec-26"] },
      dividends: [
        { name: "Director A", rawAllocations: { 1: [1500] } },
        { name: "Director B", rawAllocations: { 1: [1000] } },
      ],
    },
  };
}

test("Cat200.1: Tax transfers mode adds 'transfer' to VAT, corp tax, NB VAT, and tax-targeted adjustment labels", () => {
  const transfers = compileWeeklyCashflowModel(
    makeBaseWeeklyArgs({ basisKey: "full_plan_weighted", isTransfersMode: true })
  );
  assert.equal(transfers.isTransfersMode, true);
  const trItems = transfers.weeks.flatMap((w) => w.items);

  const vatEvt = trItems.find((i) => i.id === "vat_2026-12");
  const ctEvt = trItems.find((i) => i.id === "ct_2026-12");
  const nbVatEvt = trItems.find((i) => i.id === "nb_vat_2026-12");
  const taxAdjEvt = trItems.find((i) => i.id === "adj_adj-tax-1");
  const genAdjEvt = trItems.find((i) => i.id === "adj_adj-gen-1");

  assert.match(vatEvt.label, /transfer/i);
  assert.equal(vatEvt.isTaxTransfer, true);
  assert.match(ctEvt.label, /transfer/i);
  assert.equal(ctEvt.isTaxTransfer, true);
  assert.match(nbVatEvt.label, /transfer/i);
  assert.equal(nbVatEvt.isTaxTransfer, true);
  assert.match(taxAdjEvt.label, /transfer/i);
  assert.equal(taxAdjEvt.isTaxTransfer, true);
  assert.doesNotMatch(genAdjEvt.label, /transfer/i);
  assert.equal(taxAdjEvt.internal_note, undefined, "must never expose internal_note");
  assert.equal(taxAdjEvt.clientNote, "Client-visible note");

  // Helper safety fallback even when given legacy cached item without transfer in label
  assert.match(
    resolveWeeklyItemDisplayLabel({ category: "vat", label: "VAT payment / receipt" }, { isTransfersMode: true }),
    /transfer/i
  );
  assert.match(
    resolveWeeklyItemDisplayLabel({ category: "corp_tax", label: "Corporation tax" }, { isTransfersMode: true }),
    /transfer/i
  );

  // Standard mode preserves payment labels without 'transfer'
  const standard = compileWeeklyCashflowModel(
    makeBaseWeeklyArgs({ basisKey: "full_plan_weighted", isTransfersMode: false })
  );
  assert.equal(standard.isTransfersMode, false);
  const stdItems = standard.weeks.flatMap((w) => w.items);
  assert.equal(stdItems.find((i) => i.id === "vat_2026-12").label, "VAT payment / receipt");
  assert.equal(stdItems.find((i) => i.id === "ct_2026-12").label, "Corporation tax");
  assert.equal(stdItems.find((i) => i.id === "nb_vat_2026-12").label, "New business VAT settlement");
  assert.equal(stdItems.find((i) => i.id === "adj_adj-tax-1").label, "December catch-up");
});

test("Cat200.2: jobTarget emitted on job-backed items (incl. variable retainers & sandbox shifts) and omitted on non-job items", () => {
  const args = makeBaseWeeklyArgs({ basisKey: "full_plan_weighted", isTransfersMode: true });
  const model = compileWeeklyCashflowModel(args);
  const items = model.weeks.flatMap((w) => w.items);

  const confInv = items.find((i) => i.id === "inv_inv-conf-1");
  assert.equal(confInv.jobTarget?.jobId, "job-conf-1");
  assert.equal(confInv.jobTarget?.jobUuid, "job-conf-1");
  assert.equal(confInv.jobTarget?.projectCode, "ACME-10");
  assert.equal(confInv.jobTarget?.stage, "confirmed");
  assert.equal(confInv.netAmount, 10000);
  assert.equal(confInv.vatAmount, 2000);

  const pipeInv = items.find((i) => i.id === "inv_inv-pipe-1");
  assert.equal(pipeInv.jobTarget?.jobId, "job-pipe-1");
  assert.equal(pipeInv.jobTarget?.stage, "pipeline");
  assert.equal(pipeInv.netAmount, 3000);
  assert.equal(pipeInv.vatAmount, 600);

  const varRet = items.find((i) => i.id === "inv_inv-var-ret");
  assert.equal(varRet.jobTarget?.retainerSeriesId, "series-seo-1");
  assert.equal(varRet.jobTarget?.isVariableRetainer, true);
  assert.equal(varRet.jobTarget?.jobName, "SEO Retainer");

  const pipeRet = items.find((i) => i.id.startsWith("inv_inv-pipe-ret"));
  assert.equal(pipeRet.jobTarget?.jobId, "job-pipe-ret");
  assert.equal(pipeRet.jobTarget?.stage, "pipeline");

  const dc = items.find((i) => i.id === "jexp_exp-1");
  assert.equal(dc.jobTarget?.jobId, "job-conf-1");
  assert.equal(dc.netAmount, -1500);
  assert.equal(dc.vatAmount, -300);

  for (const nonJobId of ["con_ce-1", "ovh_ovh-1_2026-12", "sal_2026-12", "div_2026-12", "vat_2026-12", "ct_2026-12", "adj_adj-gen-1", "nb_vat_2026-12"]) {
    const found = items.find((i) => i.id === nonJobId);
    assert.ok(found, `expected event ${nonJobId}`);
    assert.equal(found.jobTarget, undefined, `${nonJobId} must not emit jobTarget`);
  }

  // extractUpcomingUnpaidInvoices & sandbox shift from outside window preserve jobTarget
  const upcoming = extractUpcomingUnpaidInvoices({
    todayYmd: "2026-12-01",
    horizonDays: 400,
    vatRate: 0.2,
    defaultDaysToPay: 0,
    jobs: args.jobs,
    invoices: args.invoices,
  });
  const lateInv = upcoming.find((u) => u.id === "inv_inv-outside");
  assert.equal(lateInv.jobTarget?.jobId, "job-conf-1");

  const candidates = extractSandboxCandidateInvoices({
    weeklyData: model,
    rawWeeklyRoot: { todayYmd: "2026-12-01", upcomingUnpaidInvoices: upcoming },
    basisKey: "weighted",
  });
  const sim = applyWhatIfSandboxToWeekly({
    weeklyData: model,
    invoiceShiftsById: { "inv_inv-outside": -80 },
    candidateInvoices: candidates,
  });
  const shifted = sim.weeks.flatMap((w) => w.items).find((i) => i.id === "inv_inv-outside");
  assert.ok(shifted, "shifted outside-window invoice should land in 13-week view");
  assert.equal(shifted.jobTarget?.jobId, "job-conf-1");
  assert.equal(shifted.sandboxShiftDays, -80);
  assert.equal(shifted.originalDateYmd, "2027-03-10");
});

test("Cat200.3: Summary, item, and running balance popovers reconcile totals, link jobs, and redact senior users", () => {
  const fullModel = compileWeeklyCashflowModel(makeBaseWeeklyArgs({ isTransfersMode: true, isSeniorUser: false }));
  const week0 = fullModel.weeks[0];
  const week1 = fullModel.weeks[1];
  const keyData = makeSampleKeyData();

  // Opening Week 0 shows included bank accounts + separate tax reserve divider
  const open0 = buildWeeklySummaryCellPopover({
    columnKey: "opening",
    week: week0,
    weeks: fullModel.weeks,
    weeklyData: fullModel,
    keyData,
    isTransfersMode: true,
  });
  assert.equal(open0.total, 25000);
  assert.ok(open0.sections[0].items.some((i) => i.name === "Main Current" && i.amount === 18000));
  assert.ok(open0.sections.some((s) => s.isDivider && /Tax reserve balance/i.test(s.title)));

  // Opening Week 1 bridges from Week 0
  const open1 = buildWeeklySummaryCellPopover({
    columnKey: "opening",
    week: week1,
    weeks: fullModel.weeks,
    weeklyData: fullModel,
    keyData,
    isTransfersMode: true,
  });
  assert.equal(open1.total, week1.openingBalance);
  assert.ok(open1.sections.length >= 2);

  // Inflows has clickable jobTarget links with combined name (no separate client field)
  const inflowsPop = buildWeeklySummaryCellPopover({
    columnKey: "inflows",
    week: week0,
    weeks: fullModel.weeks,
    weeklyData: fullModel,
    isTransfersMode: true,
  });
  assert.equal(inflowsPop.total, week0.inflows);
  const confPopRow = inflowsPop.items.find((i) => i.jobTarget?.jobId === "job-conf-1");
  assert.ok(confPopRow);
  assert.equal(confPopRow.client, undefined);
  assert.match(confPopRow.name, /Acme Ltd – Brand Refresh/);

  // Payroll & tax transfers summary expands salaries and dividends when !isSenior
  const ptPop = buildWeeklySummaryCellPopover({
    columnKey: "payroll_tax",
    week: week0,
    weeks: fullModel.weeks,
    weeklyData: fullModel,
    keyData,
    isSenior: false,
    isTransfersMode: true,
  });
  assert.equal(ptPop.title, "Payroll & tax transfers");
  assert.equal(ptPop.total, week0.payrollAndTaxOut);
  const salSec = ptPop.sections.find((s) => s.key === "sal_sal_2026-12");
  assert.ok(salSec.items.some((i) => i.name === "Net payroll" && i.amount === -5000));
  const divSec = ptPop.sections.find((s) => s.key === "div_div_2026-12");
  assert.ok(divSec.items.some((i) => i.name === "Director A" && i.amount === -1500));

  // Senior redaction in both summary and item popovers
  const seniorModel = compileWeeklyCashflowModel(makeBaseWeeklyArgs({ isTransfersMode: true, isSeniorUser: true }));
  const srWeek0 = seniorModel.weeks[0];
  const srPtPop = buildWeeklySummaryCellPopover({
    columnKey: "payroll_tax",
    week: srWeek0,
    weeks: seniorModel.weeks,
    weeklyData: seniorModel,
    keyData,
    isSenior: true,
    isTransfersMode: true,
  });
  const srText = JSON.stringify(srPtPop);
  assert.doesNotMatch(srText, /Net payroll|HMRC|Pension|Director A|dividend/i);
  const srSalItem = srWeek0.items.find((i) => i.category === "salaries");
  const srSalPop = buildWeeklyItemPopover({
    item: srSalItem,
    week: srWeek0,
    weeklyData: seniorModel,
    keyData,
    isSenior: true,
    isTransfersMode: true,
  });
  assert.doesNotMatch(JSON.stringify(srSalPop), /Net payroll|HMRC|Pension|Director A/i);

  // Suppliers & overheads multi-group, outflows, adjustments, net, closing, low
  for (const col of ["supplier_overhead", "outflows", "adjustments", "net", "closing", "low"]) {
    const p = buildWeeklySummaryCellPopover({
      columnKey: col,
      week: week0,
      weeks: fullModel.weeks,
      weeklyData: fullModel,
      keyData,
      isTransfersMode: true,
    });
    assert.ok(p, `expected popover for ${col}`);
  }

  // Individual invoice item popover splits Net + VAT and returns jobTarget
  const confEvt = week0.items.find((i) => i.id === "inv_inv-conf-1");
  const invItemPop = buildWeeklyItemPopover({ item: confEvt, week: week0, weeklyData: fullModel, isTransfersMode: true });
  assert.equal(invItemPop.total, 12000);
  assert.equal(invItemPop.jobTarget?.jobId, "job-conf-1");
  assert.equal(invItemPop.items[0].amount, 10000);
  assert.equal(invItemPop.items[1].name, "VAT");
  assert.equal(invItemPop.items[1].amount, 2000);

  // Direct cost item popover splits Net + VAT and returns jobTarget
  const dcEvt = week0.items.find((i) => i.id === "jexp_exp-1");
  const dcItemPop = buildWeeklyItemPopover({ item: dcEvt, week: week0, weeklyData: fullModel, isTransfersMode: true });
  assert.equal(dcItemPop.total, -1800);
  assert.equal(dcItemPop.jobTarget?.jobId, "job-conf-1");
  assert.equal(dcItemPop.items[0].isDirectCost, true);

  // Overhead item popover includes Net + VAT & scheduled day description
  const ovhEvt = week0.items.find((i) => i.id === "ovh_ovh-1_2026-12");
  const ovhPop = buildWeeklyItemPopover({ item: ovhEvt, week: week0, weeklyData: fullModel, isTransfersMode: true });
  assert.equal(ovhPop.total, -1200);
  assert.match(ovhPop.items[0].detail, /Scheduled payment day 5/i);
  assert.equal(ovhPop.items[1].amount, -200);

  // Tax transfer item popover shows transfer wording
  const vatEvt = week0.items.find((i) => i.id === "vat_2026-12");
  const vatPop = buildWeeklyItemPopover({ item: vatEvt, week: week0, weeklyData: fullModel, isTransfersMode: true });
  assert.match(vatPop.title, /transfer/i);
  assert.match(vatPop.items[0].name, /transfer/i);

  // Adjustment item popover includes clientNote and never leaks internal_note
  const adjEvt = week0.items.find((i) => i.id === "adj_adj-tax-1");
  const adjPop = buildWeeklyItemPopover({ item: adjEvt, week: week0, weeklyData: fullModel, isTransfersMode: true });
  assert.match(adjPop.title, /transfer/i);
  assert.match(adjPop.items[0].detail, /Client-visible note/);
  assert.doesNotMatch(JSON.stringify(adjPop), /SECRET INTERNAL NOTE/);

  // Running balance popover matches row running balance
  const bd = buildWeeklyRunningBalanceRows(week0);
  const rbPop = buildWeeklyRunningBalancePopover({
    row: bd.rows[2],
    rowIndex: 2,
    breakdown: bd,
    week: week0,
    isTransfersMode: true,
  });
  assert.equal(rbPop.total, bd.rows[2].runningBalance);
  assert.equal(rbPop.sections[1].items.length, 3);
});

test("Cat200.4: UI wiring, mobile summary card popovers, PMA job modal, zero emojis, and zero spreadsheet terms", () => {
  const weeklyView = fs.readFileSync(path.join(ROOT, "components/cash/WeeklyCashflowView.jsx"), "utf8");
  const surfaceSrc = fs.readFileSync(path.join(ROOT, "components/portal/cashflow/CashflowSurfaceSection.jsx"), "utf8");
  const cashViewSrc = fs.readFileSync(path.join(ROOT, "components/CashView.jsx"), "utf8");
  const helperSrc = fs.readFileSync(path.join(ROOT, "utils/weeklyCashflowPopoverHelper.js"), "utf8");

  assert.ok(weeklyView.includes("<DeepDivePopover"), "WeeklyCashflowView mounts DeepDivePopover");
  assert.ok(weeklyView.includes("usePortalJobModal"), "WeeklyCashflowView integrates usePortalJobModal");
  assert.ok(weeklyView.includes("openSummaryPopover"), "WeeklyCashflowView wires summary popovers");
  assert.ok(weeklyView.includes("openItemPopover"), "WeeklyCashflowView wires item popovers");
  assert.ok(weeklyView.includes("openRunningBalancePopover"), "WeeklyCashflowView wires running balance popovers");
  assert.ok(weeklyView.includes("Open job"), "WeeklyCashflowView popover footer exposes Open job button");
  assert.ok(weeklyView.includes("resolveWeeklyItemDisplayLabel"), "WeeklyCashflowView resolves tax transfer labels");

  assert.ok(surfaceSrc.includes("taxBillMetaByMonth={data?.taxBillMetaByMonth || null}"));
  assert.ok(surfaceSrc.includes("isTransfersMode={Boolean("));

  assert.ok(cashViewSrc.includes("PortalJobModalProvider"), "PMA CashView provides PortalJobModalProvider");
  assert.ok(cashViewSrc.includes("PmaJobModalHost"), "PMA CashView mounts PmaJobModalHost");

  // Sky blue intra-week low colour scheme (distinct from purple/orange/teal curves & red deficit)
  for (const hex of ["#0284c7", "#0369a1", "#e0f2fe", "#7dd3fc"]) {
    assert.ok(weeklyView.includes(hex), `WeeklyCashflowView.jsx must use ${hex} for intra-week low styling`);
  }
  assert.ok(!weeklyView.includes("#f59e0b"), "WeeklyCashflowView.jsx must no longer use #f59e0b for intra-week low");
  assert.ok(!weeklyView.includes("amberPill"), "WeeklyCashflowView.jsx must rename amberPill to weekLowPill");

  for (const [name, src] of [
    ["WeeklyCashflowView.jsx", weeklyView],
    ["weeklyCashflowPopoverHelper.js", helperSrc],
  ]) {
    assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(src), `${name} contains zero decorative emojis`);
    assert.ok(!/\b(spreadsheet|workbook|keyinfo|importrange|google sheets)\b/i.test(src), `${name} leaks zero spreadsheet terms`);
  }
});
