import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

function readRel(relPath) { return readModuleFamilySource(ROOT, relPath); }

const makeSyntheticUuid = (n) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const { SYSTEM_VERSION } = await import("../../config/version.js");
const {
  assembleUnifiedPortalDirectCosts,
  buildDirectCostsByMonthGroups,
  formatYmFullMonthLabel,
} = await import("../../utils/portalDirectCostsHelpers.js");
const { assembleUnifiedPortalInvoices } = await import("../../utils/portalInvoicesHelpers.js");
const { formatVariableRetainerTag, parseVariableRetainerTag } = await import("../../utils/helpers.js");
const { updateVariableRetainerMonthDirect } = await import("../../services/relationalRetainersService.js");

test("Cat185.1: Yondr-style Variable-Rate Retainer groups by linked retainer month, sorts ascending, and exposes October 2026 period summary", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.031, `SYSTEM_VERSION should be >= 3.031, got ${SYSTEM_VERSION}`);
  assert.equal(formatYmFullMonthLabel("2026-10"), "October 2026");

  const varMonths = [
    {
      id: "var-jan",
      jobUuid: makeSyntheticUuid(18511),
      rowNumber: 40,
      type: "Confirmed",
      client: "Yondr",
      jobName: "Editorial work - Jan 2026",
      projectRetainer: "Retainer",
      isVariableRetainer: true,
      varRetainerMeta: { seriesName: "Editorial work", baseRev: 4170, baseDC: 2250, overrideRev: false, overrideDc: false },
      startDate: "2026-01-01",
      endDate: "2026-01-31",
      revenue: "4170",
      revNum: 4170,
      directCosts: "2250",
      dcNum: 2250,
      invoices: [{ amount: "4170", ref: "INV-JAN", sendDate: "2026-01-28", status: "Paid" }],
      directExpenses: [
        // Real bill received early in the FOLLOWING calendar month — must still group under January 2026!
        { desc: "Editor A", amount: "2250", vat: "No", recDate: "2026-02-03", days: "30", status: "Paid", appId: "6747" },
      ],
    },
    {
      id: "var-feb",
      jobUuid: makeSyntheticUuid(18512),
      rowNumber: 41,
      type: "Confirmed",
      client: "Yondr",
      jobName: "Editorial work - Feb 2026",
      projectRetainer: "Retainer",
      isVariableRetainer: true,
      varRetainerMeta: { seriesName: "Editorial work", baseRev: 4170, baseDC: 2250, overrideRev: false, overrideDc: false },
      startDate: "2026-02-01",
      endDate: "2026-02-28",
      revenue: "4170",
      revNum: 4170,
      directCosts: "2250",
      dcNum: 2250,
      invoices: [{ amount: "4170", ref: "INV-FEB", sendDate: "2026-02-28", status: "Paid" }],
      directExpenses: [
        { desc: "Editor B", amount: "2250", vat: "No", recDate: "2026-03-03", days: "30", status: "Paid", appId: "6806" },
      ],
    },
    {
      id: "var-oct",
      jobUuid: makeSyntheticUuid(18513),
      rowNumber: 52,
      type: "Confirmed",
      client: "Yondr",
      jobName: "Editorial work - Oct 2026",
      projectRetainer: "Retainer",
      isVariableRetainer: true,
      varRetainerMeta: { seriesName: "Editorial work", baseRev: 4170, baseDC: 2250, overrideRev: false, overrideDc: true },
      startDate: "2026-10-01",
      endDate: "2026-10-31",
      revenue: "4170",
      revNum: 4170,
      directCosts: "1085",
      dcNum: 1085,
      invoices: [{ amount: "4170", ref: "INV-OCT", sendDate: "2026-10-28", status: "Paid" }],
      directExpenses: [
        // Intentionally out of date order — placeholder first, real bill second!
        { desc: "Placeholder - auto", amount: "150", vat: "Yes", recDate: "2026-10-28", days: "30", status: "", appId: "PLACE-EXP-Oct-26-150" },
        { desc: "Editor Oct", amount: "935", vat: "No", recDate: "2026-10-15", days: "30", status: "Paid", appId: "7401" },
      ],
    },
    {
      id: "var-nov",
      jobUuid: makeSyntheticUuid(18514),
      rowNumber: 53,
      type: "Confirmed",
      client: "Yondr",
      jobName: "Editorial work - Nov 2026",
      projectRetainer: "Retainer",
      isVariableRetainer: true,
      varRetainerMeta: { seriesName: "Editorial work", baseRev: 4170, baseDC: 2250, overrideRev: false, overrideDc: false },
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      revenue: "4170",
      revNum: 4170,
      directCosts: "2250",
      dcNum: 2250,
      invoices: [],
      directExpenses: [
        { desc: "Placeholder - auto", amount: "2250", vat: "No", recDate: "2026-11-28", days: "30", status: "", appId: "PLACE-EXP-Nov-26-2250" },
      ],
    },
  ];

  const assembled = assembleUnifiedPortalDirectCosts({
    confirmedJobs: varMonths,
    todayYmd: "2026-12-21",
  });

  const octPlaceholder = assembled.items.find((it) => it.appId === "PLACE-EXP-Oct-26-150");
  assert.ok(octPlaceholder, "October 2026 £150 auto-placeholder should be present");
  const attJob = octPlaceholder.attachedJobs[0];
  assert.equal(attJob.displayJobName, "Editorial work");
  assert.equal(attJob.linkedPeriodYm, "2026-10");
  assert.equal(attJob.linkedMonthFullLabel, "October 2026");
  assert.equal(attJob.matchedPeriodSummary.isVariableRetainerPeriod, true);
  assert.equal(attJob.matchedPeriodSummary.basePeriodBudget, 2250);
  assert.equal(attJob.matchedPeriodSummary.effectivePeriodBudget, 1085);
  assert.equal(attJob.matchedPeriodSummary.isPeriodOverridden, true);
  assert.equal(attJob.matchedPeriodSummary.periodCommittedDirectCosts, 935);
  assert.equal(attJob.matchedPeriodSummary.periodRemainingBudget, 150);

  const itemsById = new Map(assembled.items.map((it) => [it.id, it]));
  const siblingItems = (octPlaceholder.siblingItemIdsByJob[attJob.jobId] || [])
    .map((id) => itemsById.get(id))
    .filter(Boolean);

  const { groups, activeMonthKey } = buildDirectCostsByMonthGroups(siblingItems, attJob, octPlaceholder.id);
  assert.equal(activeMonthKey, "2026-10");
  assert.deepEqual(
    groups.map((g) => g.monthKey),
    ["2026-01", "2026-02", "2026-10", "2026-11"]
  );
  assert.deepEqual(
    groups.map((g) => g.monthLabel),
    ["January 2026", "February 2026", "October 2026", "November 2026"]
  );

  // Early-next-month supplier bill (2026-02-03) stays in January 2026!
  assert.deepEqual(
    groups[0].entries.map((e) => e.item.appId),
    ["6747"]
  );
  // October 2026 sorts ascending by recDate (real bill 15-Oct before placeholder 28-Oct)
  assert.deepEqual(
    groups[2].entries.map((e) => e.item.appId),
    ["7401", "PLACE-EXP-Oct-26-150"]
  );
  assert.equal(groups[2].periodBudget, 1085);
  assert.equal(groups[2].committedNetAmount, 935);
  assert.equal(groups[2].isActiveMonth, true);
  assert.equal(groups[0].isActiveMonth, false);
});

test("Cat185.2: Incredibble-style Fixed Retainer keeps rolled PLACE-EXP in November 2026 and exposes full month labels on both DC and Invoices", () => {
  const fixedJob = {
    id: "confirmed-94",
    jobUuid: makeSyntheticUuid(18520),
    retainerSeriesId: makeSyntheticUuid(18521),
    rowNumber: 94,
    childRowNumbers: [95, 96],
    type: "Confirmed",
    client: "Judilica UK LTD",
    jobName: "Megan McDonough",
    projectRetainer: "Retainer",
    isVariableRetainer: false,
    startDate: "2026-11-09",
    endDate: "No end date",
    noEndDate: true,
    revenue: "12316.25",
    revNum: 12316.25,
    directCosts: "7375",
    dcNum: 7375,
    vat: "Yes",
    invoices: [
      { amount: "12316.25", ref: "9584", sendDate: "2026-11-09", status: "Paid", isChild: true, childRowNum: 95, rowOffset: 1 },
      { amount: "12316.25", ref: "9588", sendDate: "2026-12-09", status: "Sent", isChild: true, childRowNum: 96, rowOffset: 2 },
    ],
    directExpenses: [
      { desc: "Megan McDonough", amount: "6490", vat: "No", recDate: "2026-11-30", days: "30", status: "Paid", appId: "7556-L0001", isChild: true, childRowNum: 95, rowOffset: 1 },
      { desc: "Placeholder - auto", amount: "885", vat: "Yes", recDate: "2026-12-28", days: "30", status: "", appId: "PLACE-EXP-Dec-26-3886", isChild: true, childRowNum: 95, rowOffset: 1 },
      { desc: "Placeholder - auto", amount: "7375", vat: "No", recDate: "2026-12-28", days: "30", status: "", appId: "PLACE-EXP-Dec-26-6516", isChild: true, childRowNum: 96, rowOffset: 2 },
    ],
  };

  const dcRes = assembleUnifiedPortalDirectCosts({ confirmedJobs: [fixedJob], todayYmd: "2026-12-21" });
  const novPh = dcRes.items.find((it) => it.appId === "PLACE-EXP-Dec-26-3886");
  assert.ok(novPh);
  const attJob = novPh.attachedJobs[0];
  assert.equal(attJob.linkedPeriodYm, "2026-11");
  assert.equal(attJob.linkedMonthFullLabel, "November 2026");

  const itemsById = new Map(dcRes.items.map((it) => [it.id, it]));
  const siblingItems = (novPh.siblingItemIdsByJob[attJob.jobId] || [])
    .map((id) => itemsById.get(id))
    .filter(Boolean);
  const { groups, activeMonthKey } = buildDirectCostsByMonthGroups(siblingItems, attJob, novPh.id);
  assert.equal(activeMonthKey, "2026-11");
  assert.deepEqual(
    groups.map((g) => g.monthLabel),
    ["November 2026", "December 2026"]
  );
  // Both 30-Nov-26 bill and rolled 28-Dec-26 rowOffset:1 placeholder stay under November 2026!
  assert.deepEqual(
    groups[0].entries.map((e) => e.item.appId),
    ["7556-L0001", "PLACE-EXP-Dec-26-3886"]
  );
  assert.deepEqual(
    groups[1].entries.map((e) => e.item.appId),
    ["PLACE-EXP-Dec-26-6516"]
  );

  const invRes = assembleUnifiedPortalInvoices({ confirmedJobs: [fixedJob], todayYmd: "2026-12-21" });
  const novInv = invRes.find((it) => it.invoiceNo === "9584");
  assert.ok(novInv);
  assert.equal(novInv.attachedJobs[0].linkedMonthFullLabel, "November 2026");
  assert.equal(novInv.attachedJobs[0].matchedPeriodRevenueSummary.periodFullLabel, "November 2026");
});

test("Cat185.3: updateVariableRetainerMonthDirect caps DC budget to received, removes auto PLACE-EXP, and preserves overrideRev orthogonally", async () => {
  const CLIENT_ID = makeSyntheticUuid(18530);
  const JOB_ID = makeSyntheticUuid(18531);
  const SERIES_ID = makeSyntheticUuid(18532);
  const CLIENT_NAME = "YondrTestCo";
  const SHEET_ID = "sb-client-185";
  const MASTER_ID = "sb-master-185";

  const initialTag = formatVariableRetainerTag({
    seriesName: "Editorial work",
    baseRev: 4170,
    baseDC: 2250,
    endDate: "31-Dec-2050",
    noEndDate: true,
    sendDay: 28,
    overrideRev: true,
    overrideDc: false,
  });

  const harness = resetOfflineHarness({
    strictSchema: true,
    supabaseSeed: {
      clients: [
        {
          id: CLIENT_ID,
          client_name: CLIENT_NAME,
          client_sheet_id: SHEET_ID,
          master_sheet_id: MASTER_ID,
          status: "active",
          client_mode: "supabase",
          master_mode: "supabase",
          jobs_mode: "relational",
          phase8_mode: "pure_relational",
          phase9_calc_mode: "pure_relational",
          comparison_exec_mode: "relational",
          proactive_exec_mode: "relational",
          sheet_bridge_mode: "off",
        },
      ],
      tenant_key_info: [
        {
          client_id: CLIENT_ID,
          client_name: CLIENT_NAME,
          normalized_key: CLIENT_NAME.toLowerCase(),
          fy_start_date: "2026-04-01",
          automation_config: {
            invoices: { defaultDaysToPay: "30", defaultRetainerInvoiceDate: "28" },
            expenses: { defaultRetainerExpenseDate: "28" },
          },
          portal_feature_flags: {},
        },
      ],
      pulse_jobs: [
        {
          id: JOB_ID,
          client_id: CLIENT_ID,
          client_name: CLIENT_NAME,
          tab_type: "confirmed",
          retainer_series_id: SERIES_ID,
          sheet_row_num: 52,
          sheet_child_row_count: 0,
          sort_order: 52,
          customer_name: "Yondr",
          job_name: "Editorial work - Oct 2026",
          project_code: "",
          job_type: "Retainer",
          start_date: "2026-10-01",
          end_date: "2026-10-31",
          no_end_date: false,
          revenue: 5000,
          direct_costs: 1085,
          vat_applicable: "Yes",
          likelihood_pct: 100,
          uneven_split: initialTag,
          raw_scalars: {
            1: "Yondr",
            2: "Editorial work - Oct 2026",
            30: initialTag,
            32: "5000",
            33: "1085",
            34: "Yes",
            35: "Retainer",
            37: "2026-10-01",
            38: "2026-10-31",
          },
          custom_formulas: {},
          extra_fields: {},
        },
      ],
      pulse_retainer_series: [
        {
          id: SERIES_ID,
          client_id: CLIENT_ID,
          series_name: "Editorial work",
          billing_interval_months: 1,
          base_monthly_revenue: 4170,
          status: "active",
        },
      ],
      pulse_job_invoices: [
        {
          id: makeSyntheticUuid(18533),
          job_id: JOB_ID,
          client_id: CLIENT_ID,
          client_name: CLIENT_NAME,
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          amount: 5000,
          of_which_recharged: 0,
          invoice_ref: "INV-99",
          send_date: "2026-10-28",
          days_to_pay: 30,
          status: "Sent",
          is_placeholder: false,
          raw_cells: [5000, "INV-99", "2026-10-28", 30, "Sent", 0, ""],
        },
      ],
      pulse_job_expenses: [
        {
          id: makeSyntheticUuid(18534),
          job_id: JOB_ID,
          client_id: CLIENT_ID,
          client_name: CLIENT_NAME,
          row_offset: 0,
          slot_index: 0,
          slot_order: 0,
          description: "Editor Oct",
          amount: 935,
          vat_applicable: "No",
          received_date: "2026-10-15",
          days_to_pay: 30,
          status: "Paid",
          external_app_id: "7401",
          is_placeholder: false,
          raw_cells: ["Editor Oct", 935, "No", "2026-10-15", 30, "Paid", "7401"],
        },
        {
          id: makeSyntheticUuid(18535),
          job_id: JOB_ID,
          client_id: CLIENT_ID,
          client_name: CLIENT_NAME,
          row_offset: 0,
          slot_index: 1,
          slot_order: 1,
          description: "Placeholder - auto",
          amount: 150,
          vat_applicable: "Yes",
          received_date: "2026-10-28",
          days_to_pay: 30,
          status: "",
          external_app_id: "PLACE-EXP-Oct-26-150",
          is_placeholder: true,
          raw_cells: ["Placeholder - auto", 150, "Yes", "2026-10-28", 30, "", "PLACE-EXP-Oct-26-150"],
        },
      ],
    },
  });

  // 1) Lower directCosts only (1085 -> 935): preserves overrideRev:true, sets overrideDc:true, removes PLACE-EXP
  const capRes = await updateVariableRetainerMonthDirect({
    clientSheetId: SHEET_ID,
    masterSheetId: MASTER_ID,
    clientName: CLIENT_NAME,
    jobUuid: JOB_ID,
    rowNum: 52,
    directCosts: 935,
    isSysAdmin: false,
  });
  assert.equal(capRes.handled, true);
  assert.equal(capRes.success, true);
  assert.equal(capRes.directCosts, 935);
  assert.equal(capRes.overrideDc, true);
  assert.equal(capRes.overrideRev, true, "Updating directCosts only must preserve existing overrideRev:true");

  const expsAfterCap = harness.supabase.__getRows("pulse_job_expenses").filter((e) => e.job_id === JOB_ID);
  assert.equal(expsAfterCap.length, 1, "Auto PLACE-EXP placeholder should be removed when budget matches received £935");
  assert.equal(expsAfterCap[0].external_app_id, "7401");

  const jobAfterCap = harness.supabase.__getRows("pulse_jobs").find((j) => j.id === JOB_ID);
  assert.equal(Number(jobAfterCap.direct_costs), 935);
  const tagAfterCap = parseVariableRetainerTag(jobAfterCap.uneven_split);
  assert.equal(tagAfterCap.overrideRev, true);
  assert.equal(tagAfterCap.overrideDc, true);

  // 2) Reset directCosts back to baseDC (2250): clears overrideDc while still preserving overrideRev:true
  const resetRes = await updateVariableRetainerMonthDirect({
    clientSheetId: SHEET_ID,
    masterSheetId: MASTER_ID,
    clientName: CLIENT_NAME,
    jobUuid: JOB_ID,
    rowNum: 52,
    directCosts: 2250,
    isSysAdmin: false,
  });
  assert.equal(resetRes.success, true);
  assert.equal(resetRes.overrideDc, false);
  assert.equal(resetRes.overrideRev, true, "Resetting directCosts to base must preserve existing overrideRev:true");
});

test("Cat185.4: PortalDirectCostDetailModal, PortalInvoiceDetailModal, and ExpenseDetailsModal enforce deduplication, elevated Attached job, linked month pill, and zero scrollIntoView", () => {
  const dcModalSrc = readRel("components/portal/PortalDirectCostDetailModal.jsx");
  const invModalSrc = readRel("components/portal/PortalInvoiceDetailModal.jsx");
  const expDetailsSrc = readRel("components/ExpenseDetailsModal.jsx");

  // Direct Cost modal: Attached job BEFORE embedded ExpenseDetailsContent
  const dcAttachedIdx = dcModalSrc.indexOf("Attached Jobs & Other Direct Costs on Each Job");
  const dcEmbeddedIdx = dcModalSrc.indexOf("<ExpenseDetailsContent");
  assert.ok(dcAttachedIdx > 0 && dcEmbeddedIdx > 0 && dcAttachedIdx < dcEmbeddedIdx, "Attached job must appear above embedded ExpenseDetailsContent");
  assert.ok(dcModalSrc.includes("embedded={true}"), "PortalDirectCostDetailModal must pass embedded={true}");
  assert.ok(dcModalSrc.includes("attached-job-linked-month"), "PortalDirectCostDetailModal must render linked month pill");
  assert.ok(dcModalSrc.includes("buildDirectCostsByMonthGroups"), "PortalDirectCostDetailModal must group direct costs by month");
  assert.ok(dcModalSrc.includes("update_variable_retainer_month"), "PortalDirectCostDetailModal must persist Variable-Rate Retainer period budget updates");
  assert.equal(dcModalSrc.includes("scrollIntoView"), false, "PortalDirectCostDetailModal must use direct scrollTop instead of scrollIntoView");
  assert.equal(dcModalSrc.includes("isFixedRetainerAutoPlaceholder"), false, "Should use unified isRetainerAutoPlaceholder");

  // Invoice modal: Attached job BEFORE Line-by-line breakdown + linked month pill
  const invAttachedIdx = invModalSrc.indexOf("Attached Jobs & Other Invoices on Each Job");
  const invLinesIdx = invModalSrc.indexOf("Line-by-line breakdown (positioned below Attached job)");
  assert.ok(invAttachedIdx > 0 && invLinesIdx > 0 && invAttachedIdx < invLinesIdx, "Attached job must appear above Line-by-line breakdown in PortalInvoiceDetailModal");
  assert.ok(invModalSrc.includes("attached-job-linked-month"), "PortalInvoiceDetailModal must render linked month pill");
  assert.ok(invModalSrc.includes("lineItems.length > 1"), "PortalInvoiceDetailModal must hide redundant 1-line total footer");

  // ExpenseDetailsModal: superfluous Customer/project & Billable pills removed + embedded support + Cat120 preserved
  assert.ok(expDetailsSrc.includes("embedded = false"), "ExpenseDetailsContent must accept embedded prop");
  assert.equal(expDetailsSrc.includes('label: "Customer / project"'), false, "Customer / project pill must be removed");
  assert.equal(expDetailsSrc.includes('label: "Billable"'), false, "Billable pill must be removed");
  assert.ok(expDetailsSrc.includes("getExpenseSourceTypeInfo("));
  assert.ok(expDetailsSrc.includes("Transaction date"));
  assert.ok(expDetailsSrc.includes("Transaction subtotal (excl. VAT)"));
});

test("Cat185.5: Desktop single-scroller flex-fit, Custom (default ...) pill, and direct Open job modal wiring across all detail modals", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.032, `SYSTEM_VERSION should be >= 3.032, got ${SYSTEM_VERSION}`);

  const expDetailsSrc = readRel("components/ExpenseDetailsModal.jsx");
  const invDetailsSrc = readRel("components/InvoiceDetailsModal.jsx");
  const dcModalSrc = readRel("components/portal/PortalDirectCostDetailModal.jsx");
  const invModalSrc = readRel("components/portal/PortalInvoiceDetailModal.jsx");
  const portalIdxSrc = readRel("pages/portal/index.jsx");
  const optASrc = readRel("components/inbox/OptionAJobAssignModal.jsx");
  const alertHostSrc = readRel("components/inbox/AlertUnassignedModalHost.jsx");
  const outgoingsSrc = readRel("components/portal/PortalOutgoingsView.jsx");

  // No nested maxHeight vertical scrollers on Line-by-line breakdown
  assert.equal(expDetailsSrc.includes('maxHeight: "260px"'), false, "ExpenseDetailsModal must not nest a 260px vertical scroller on line items");
  assert.equal(invDetailsSrc.includes('maxHeight: "280px"'), false, "InvoiceDetailsModal must not nest a 280px vertical scroller on line items");
  assert.equal(invModalSrc.includes('maxHeight: "260px"'), false, "PortalInvoiceDetailModal must not nest a 260px vertical scroller on line items");

  // Desktop single-scroller flex-fit + one-way outer-scroll safety latch + Custom (default ...) pill
  for (const [label, src] of [
    ["PortalDirectCostDetailModal", dcModalSrc],
    ["PortalInvoiceDetailModal", invModalSrc],
  ]) {
    assert.ok(src.includes("canFlexFitDesktop"), `${label} must implement canFlexFitDesktop`);
    assert.ok(src.includes("expandInnerListForOuterScroll"), `${label} must implement expandInnerListForOuterScroll safety latch`);
    assert.ok(src.includes("Custom (default "), `${label} must render self-explanatory Custom (default ...) pill`);
    assert.equal(src.includes(">\n                              Overridden\n"), false, `${label} must not render cryptic bare Overridden pill`);
    assert.equal(src.includes("scrollIntoView"), false, `${label} must use direct scrollTop rather than scrollIntoView`);
  }

  // Direct Open job modal popup wiring across Portal & PMA hosts
  const handlerCount = (portalIdxSrc.match(/onNavigateToJob=\{handleOpenAttachedJobModal\}/g) || []).length;
  assert.equal(handlerCount, 3, "PortalInvoicesView, PortalDirectCostsView, and PortalOutgoingsView must all use handleOpenAttachedJobModal");
  assert.ok(portalIdxSrc.includes("if (dataStateRef.current?.invoicesData) handleRefreshInvoices();"), "PortalJobsModalHost onRefresh must refresh invoicesData");
  assert.ok(portalIdxSrc.includes("if (dataStateRef.current?.directCostsData) handleRefreshDirectCosts();"), "PortalJobsModalHost onRefresh must refresh directCostsData");
  assert.ok(portalIdxSrc.includes("onViewInJobs={navigateToJobsScreen}"), "PortalJobsModalHost header link must still jump to Jobs screen");
  assert.ok(outgoingsSrc.includes('viewInJobsLabel="Open job →"'), "PortalOutgoingsView must label button Open job →");
  assert.equal((optASrc.match(/openJobDetailHost\(attJob\)/g) || []).length, 2, "OptionAJobAssignModal must wire onViewInJobs on both detail modals");
  assert.ok(alertHostSrc.includes("<PmaJobModalHost") && (alertHostSrc.match(/onViewInJobs=\{handleOpenAttachedJob\}/g) || []).length === 2, "AlertUnassignedModalHost must open PmaJobModalHost from both detail modals");
});
