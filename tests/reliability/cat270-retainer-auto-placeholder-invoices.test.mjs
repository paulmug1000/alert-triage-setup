/**
 * Cat270: Confirmed Fixed-Retainer Period Placeholder Invoices as Automatic (`PLACE-INV-...`)
 *
 * Verifies:
 *   1. `buildRetainerPeriodPlaceholderInvoice`, `buildRetainerChildPlaceholderSlot`, and
 *      `buildRetainerChildRowsWritePlan` emit `PLACE-INV-...` (`PLACE-INV-QTR-...` for quarterly),
 *      classified as Automatic (`tier === 2`, `isAuto === true`).
 *   2. `auditInvoiceGapsOnRepo` preserves Confirmed fixed-retainer child-period `PLACE-INV-...`
 *      slots (`row_offset >= 1`, `slot_index === 0`) while clearing stray parent-row (`row_offset === 0`)
 *      `PLACE-INV-...` slots when child rows exist.
 *   3. `findSlotWithTolerance_` month-pins Confirmed fixed-retainer `PLACE-INV-...` child rows
 *      to their scheduled `send_date` tolerance window (no leapfrogging via open-ended `2050` end date)
 *      while still preferring user-converted manual (`""`) placeholders in Pass 1A ahead of `PLACE-INV-...` in Pass 1B.
 *   4. Converting an automatic retainer placeholder to manual (`invoice_ref = ""`) protects its
 *      custom manual amount from `rebalanceJobInvoicePlaceholders` and `unifiedRetainerService`.
 *   5. `inspectInboundRetainerInvoiceEdits_` does NOT falsely flag `PLACE-INV-... -> INV-1001`
 *      as `invoice_overwritten_or_shifted`.
 *   6. `PortalInvoiceDetailModal.jsx` locks Amount/Status/Send date/Days to pay when editing an
 *      automatic placeholder until toggled to manual.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  buildRetainerPeriodPlaceholderInvoice,
  classifyInvoiceEntityTier,
  generateRetainerPlaceholderInvoiceRef,
  isAutoInvoicePlaceholderRef,
  rebalanceJobInvoicePlaceholders,
} from "../../services/domain/jobItemsDomainService.js";
import {
  buildRetainerChildPlaceholderSlot,
  buildRetainerUiChildRow_,
  retGeneratePlaceholderInvoiceRef,
} from "../../services/retainersCore.js";
import { buildRetainerChildRowsWritePlan } from "../../services/retainersFixedService.js";
import { auditInvoiceGapsOnRepo, auditRetainerInvoicesOnRepo_ } from "../../services/automators/pureInvoiceAutomatorService.js";
import { findSlotWithTolerance_ } from "../../services/nativeInvoiceAutomatorService.js";
import { inspectInboundRetainerInvoiceEdits_ } from "../../services/sheetBridge/retainerInboundGuard.js";
import { healMissingRetainerPeriodPlaceholders } from "../../services/utils/retainerPeriodPlaceholderHealer.js";
import { classifyRevenueMismatchInvoiceSlot } from "../../utils/helpers.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "../..");

function makeConfirmedHeaders() {
  const headers = new Array(62).fill("");
  headers[0] = "Client";
  headers[1] = "Job name";
  headers[2] = "Project code";
  headers[3] = "Date confirmed";
  headers[4] = "Lead source";
  headers[5] = "VAT?";
  headers[6] = "Project / retainer";
  headers[7] = "Start date";
  headers[8] = "End date";
  headers[9] = "No end date";
  headers[10] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  headers[11] = "Direct costs (excl VAT)";
  headers[12] = "Recharged expenses (excl VAT)";
  headers[30] = "Uneven split";
  headers[33] = "Direct costs";
  for (let s = 1; s <= 3; s++) {
    const base = 41 + (s - 1) * 7;
    headers[base] = s === 1 ? "Project invoice 1 / monthly retainer (excl VAT)" : `Project invoice ${s} (excl VAT)`;
    headers[base + 1] = `Inv ${s} ref`;
    headers[base + 2] = `Inv ${s} SEND date`;
    headers[base + 3] = `Inv ${s} days to pay`;
    headers[base + 4] = `Inv ${s} status`;
    headers[base + 5] = `Inv ${s} of which recharged (excl VAT)`;
    headers[base + 6] = `Inv ${s} cost month`;
  }
  const map = {};
  headers.forEach((h, i) => {
    if (h) map[h] = i;
  });
  return { headers, headerMap: map };
}

test("Cat270.1: Retainer placeholder generators emit PLACE-INV / PLACE-INV-QTR and classify as automatic", () => {
  const monthlyRef = generateRetainerPlaceholderInvoiceRef({ periodYm: "2027-01", intervalMonths: 1 });
  assert.match(monthlyRef, /^PLACE-INV-Jan-27-\d{4}$/);
  assert.equal(isAutoInvoicePlaceholderRef(monthlyRef), true);

  const qtrRef = generateRetainerPlaceholderInvoiceRef({ sendDate: "28-Mar-27", intervalMonths: 3 });
  assert.match(qtrRef, /^PLACE-INV-QTR-Mar-27-\d{4}$/);
  assert.equal(isAutoInvoicePlaceholderRef(qtrRef), true);

  const coreRef = retGeneratePlaceholderInvoiceRef({ sendDate: "28-Feb-27", intervalMonths: 1 });
  assert.match(coreRef, /^PLACE-INV-Feb-27-\d{4}$/);

  const built = buildRetainerPeriodPlaceholderInvoice({
    clientId: "c1",
    clientName: "Tenant",
    job: { id: "j1", revenue: 2000 },
    period: { id: "p1", period_index: 0, period_ym: "2027-01" },
    previousSendDate: "28-Jan-27",
    defaultDaysToPay: 30,
    amount: 2000,
    intervalMonths: 1,
  });
  assert.match(built.invoice_ref, /^PLACE-INV-Jan-27-\d{4}$/);
  const tier = classifyInvoiceEntityTier(built, true);
  assert.equal(tier.tier, 2);
  assert.equal(tier.isAuto, true);
  assert.equal(classifyRevenueMismatchInvoiceSlot(built.invoice_ref, built.status).isAutoPlaceholder, true);

  const preservedBlank = buildRetainerPeriodPlaceholderInvoice({
    clientId: "c1",
    clientName: "Tenant",
    job: { id: "j1", revenue: 2000 },
    period: { id: "p1", period_index: 0, period_ym: "2027-01" },
    previousSendDate: "28-Jan-27",
    defaultDaysToPay: 30,
    amount: 2000,
    preserveBlankRef: true,
  });
  assert.equal(preservedBlank.invoice_ref, "");

  const parentRow = new Array(107).fill("");
  parentRow[32] = 1500;
  parentRow[35] = "Retainer";
  parentRow[37] = "01-Jan-27";
  const restored = buildRetainerChildPlaceholderSlot({
    parentRow,
    childRows: [{ rowNum: 4, row: new Array(107).fill("") }],
    targetRowNum: 4,
    tolerance: { defaultDaysToPay: 30 },
  });
  assert.ok(restored);
  assert.match(restored.values[1], /^PLACE-INV-[A-Z][a-z]{2}-\d{2}-\d{4}$/);
  assert.equal(restored.slot.ref, restored.values[1]);

  const uiRow = buildRetainerUiChildRow_({
    rowNum: 4,
    client: "Acme",
    jobName: "Monthly Retainer",
    vat: "Yes",
    amount: 1500,
    sentDate: "28-Jan-27",
    daysToPay: 30,
  });
  assert.match(uiRow.invoiceSlots[0].ref, /^PLACE-INV-Jan-27-\d{4}$/);

  const qPlan = buildRetainerChildRowsWritePlan({
    parentRowNum: 2,
    client: "Acme",
    jobName: "Quarterly Retainer",
    monthlyRevenue: 1000,
    vat: "Yes",
    startDate: "01-Jan-27",
    endDate: "30-Jun-27",
    invoiceFrequency: "quarterly",
    invoiceSendDay: 28,
    b51TargetDay: 28,
    defaultDaysToPay: 30,
  });
  assert.equal(qPlan.rowsToCreate, 2);
  assert.match(qPlan.childRowsForUi[0].invoiceSlots[0].ref, /^PLACE-INV-QTR-[A-Z][a-z]{2}-27-\d{4}$/);
  assert.equal(qPlan.childRowsForUi[0].invoiceSlots[0].invoiceNo, qPlan.childRowsForUi[0].invoiceSlots[0].ref);
});

test("Cat270.2: auditInvoiceGapsOnRepo keeps Confirmed fixed-retainer child PLACE-INV slots and clears stray parent PLACE-INV slots", () => {
  const job = {
    id: "j-ret-1",
    customer_name: "Acme Co",
    job_name: "Monthly Retainer",
    job_type: "Retainer",
    revenue: 2000,
    recharged_expenses: 0,
    start_date: "01-Jan-27",
    end_date: "31-Dec-50",
    no_end_date: true,
    sheet_child_row_count: 2,
  };
  const periods = [
    { id: "p1", job_id: job.id, period_index: 0, period_ym: "2027-01" },
    { id: "p2", job_id: job.id, period_index: 1, period_ym: "2027-02" },
  ];
  const invoices = [
    { id: "parent-stray", job_id: job.id, retainer_period_id: null, row_offset: 0, slot_index: 0, amount: 2000, invoice_ref: "PLACE-INV-Jan-27-1111", send_date: "28-Jan-27", status: "", is_placeholder: true },
    { id: "child-1", job_id: job.id, retainer_period_id: "p1", row_offset: 1, slot_index: 0, amount: 2000, invoice_ref: "PLACE-INV-Jan-27-2222", send_date: "28-Jan-27", status: "", is_placeholder: true },
    { id: "child-2", job_id: job.id, retainer_period_id: "p2", row_offset: 2, slot_index: 0, amount: 2000, invoice_ref: "PLACE-INV-Feb-27-3333", send_date: "28-Feb-27", status: "", is_placeholder: true },
  ];
  const removed = [];
  const repo = {
    clientId: "c1",
    clientName: "Tenant",
    seriesById: new Map(),
    getJobs: (tab) => (tab === "Confirmed" ? [job] : []),
    getInvoicesForJob: () => invoices.filter((i) => !removed.includes(i.id)),
    getExpensesForJob: () => [],
    getPeriodsForJob: () => periods,
    removeInvoice: (_jId, invId) => removed.push(invId),
    markJobTabDirty: () => {},
    computeJobCalcMeta: () => new Map(),
  };

  auditInvoiceGapsOnRepo(repo, { nowDate: new Date("2027-01-05T00:00:00Z") });
  assert.deepEqual(removed, ["parent-stray"], "Only stray parent PLACE-INV should be cleared; child period PLACE-INV slots must survive");
});

test("Cat270.3: findSlotWithTolerance_ month-pins fixed-retainer PLACE-INV child rows and prefers manual blanks in Pass 1A", () => {
  const { headers, headerMap } = makeConfirmedHeaders();
  const makeRow = () => new Array(62).fill("");

  const parent = makeRow();
  parent[0] = "Northstar Ltd";
  parent[1] = "Monthly Advisory";
  parent[6] = "Retainer";
  parent[7] = new Date(2026, 0, 1);
  parent[8] = new Date(2050, 11, 31);
  parent[9] = true;
  parent[10] = 2000;

  const augRow = makeRow();
  augRow[0] = "Northstar Ltd";
  augRow[1] = "Monthly Advisory";
  augRow[41] = 2000;
  augRow[42] = "INV-8001";
  augRow[43] = new Date(2026, 7, 28);
  augRow[45] = "Paid";

  const janRow = makeRow();
  janRow[0] = "Northstar Ltd";
  janRow[1] = "Monthly Advisory";
  janRow[41] = 2000;
  janRow[42] = "PLACE-INV-Jan-27-5555";
  janRow[43] = new Date(2027, 0, 28);

  const junRow = makeRow();
  junRow[0] = "Northstar Ltd";
  junRow[1] = "Monthly Advisory";
  junRow[41] = 2000;
  junRow[42] = "PLACE-INV-Jun-27-6666";
  junRow[43] = new Date(2027, 5, 28);

  const tabAdapter = {
    getNote: () => "",
    getPeriodYm: (r1) => (r1 === 3 ? "2026-08" : r1 === 4 ? "2027-01" : r1 === 5 ? "2027-06" : ""),
    getOriginalSendDate: () => "",
  };

  // Invoice dated Nov 2027 (far past Jan 2027 and Jun 2027 tolerance=1) must NOT match via open-ended 2050 job window
  const farInv = {
    client: "Northstar Ltd",
    job: "Advisory Nov 2027",
    totalExclVat: 2000,
    sentDate: new Date(2027, 10, 28),
    invoiceNo: "INV-9001",
    currency: "GBP",
  };
  const noMatch = findSlotWithTolerance_(farInv, [headers, parent, augRow, janRow, junRow], headerMap, 1, "Yes", "GBP", tabAdapter);
  assert.equal(noMatch, null, "Retainer PLACE-INV must remain month-pinned rather than matching via 2050 job window");

  // Invoice dated Jan 2027 MUST match Jan 2027 PLACE-INV child slot (row 4)
  const janInv = {
    client: "Northstar Ltd",
    job: "Advisory Jan",
    totalExclVat: 2000,
    sentDate: new Date(2027, 0, 28),
    invoiceNo: "INV-9002",
    currency: "GBP",
  };
  const janMatch = findSlotWithTolerance_(janInv, [headers, parent, augRow, janRow, junRow], headerMap, 1, "Yes", "GBP", tabAdapter);
  assert.ok(janMatch);
  assert.equal(janMatch.row, 4);
  assert.equal(janMatch.invSection, 1);

  // Manual blank slot (Slot 2) on Jan row wins Pass 1A over auto PLACE-INV (Slot 1) in Pass 1B
  janRow[48] = 2000;
  janRow[49] = "";
  janRow[50] = new Date(2027, 0, 28);
  const manualFirst = findSlotWithTolerance_(janInv, [headers, parent, augRow, janRow, junRow], headerMap, 1, "Yes", "GBP", tabAdapter);
  assert.ok(manualFirst);
  assert.equal(manualFirst.row, 4);
  assert.equal(manualFirst.invSection, 2);
});

test("Cat270.4: rebalanceJobInvoicePlaceholders preserves user-converted manual retainer placeholders", () => {
  const job = { id: "j1", job_type: "Retainer", revenue: 2500, recharged_expenses: 0 };
  const periods = [
    { id: "p1", period_index: 0, period_ym: "2027-01" },
    { id: "p2", period_index: 1, period_ym: "2027-02" },
  ];
  const invoices = [
    { id: "i1", job_id: "j1", retainer_period_id: "p1", row_offset: 1, slot_index: 0, amount: 2000, invoice_ref: "", send_date: "28-Jan-27", status: "", is_placeholder: true },
    { id: "i2", job_id: "j1", retainer_period_id: "p2", row_offset: 2, slot_index: 0, amount: 2000, invoice_ref: "PLACE-INV-Feb-27-1234", send_date: "28-Feb-27", status: "", is_placeholder: true },
  ];
  const res = rebalanceJobInvoicePlaceholders({
    tabName: "Confirmed",
    job,
    retainerPeriods: periods,
    invoices,
    explicitJobRevenue: 2500,
  });
  assert.equal(res.changed, true);
  assert.equal(res.invoices.find((i) => i.id === "i1").amount, 2000, "Manual blank-ref placeholder amount must be preserved");
  assert.equal(res.invoices.find((i) => i.id === "i2").amount, 2500, "Automatic PLACE-INV placeholder amount must update to new rate");
});

test("Cat270.5: retainerInboundGuard ignores PLACE-INV -> real ref replacement and unifiedRetainerService keeps manual placeholders", () => {
  const job = {
    id: "j-ret-guard",
    customer_name: "Acme Co",
    job_name: "Monthly Retainer",
    job_type: "Retainer",
    revenue: 2000,
    sheet_row_num: 3,
    sheet_child_row_count: 1,
  };
  const prevInv = {
    id: "inv-1",
    job_id: job.id,
    row_offset: 1,
    slot_index: 0,
    amount: 2000,
    invoice_ref: "PLACE-INV-Jan-27-7777",
    send_date: "28-Jan-27",
    status: "",
    of_which_recharged: 0,
  };
  const findings = inspectInboundRetainerInvoiceEdits_({
    confirmedMergeResult: {
      merge: {
        inboundCellChanges: [{ row0: 3, col0: 42, from: "PLACE-INV-Jan-27-7777", to: "INV-1001" }],
        mergedValues: [[], [], [], Object.assign(new Array(62).fill(""), { 41: 2000, 42: "INV-1001", 43: "28-Jan-27", 45: "Sent" })],
      },
    },
    confirmedJobs: [job],
    invoicesByJobId: new Map([[job.id, [prevInv]]]),
  });
  assert.equal(findings.length, 0, "Replacing PLACE-INV with a real invoice ref in Sheets must not trigger invoice_overwritten_or_shifted");

  const unifiedSrc = fs.readFileSync(path.join(ROOT, "services/unifiedRetainerService.js"), "utf8");
  assert.ok(unifiedSrc.includes("manualPhInvs"), "unifiedRetainerService must preserve user-converted manual placeholders");

  const portalModalSrc = fs.readFileSync(path.join(ROOT, "components/portal/PortalInvoiceDetailModal.jsx"), "utf8");
  assert.ok(portalModalSrc.includes("isAutoEditLocked"), "PortalInvoiceDetailModal must lock fields for automatic placeholders");
});

test("Cat270.6: auditRetainerInvoicesOnRepo_ restores missing PLACE-INV placeholders onto active unbilled periods without duplicating periods or filling paused/non-anchor rows", () => {
  // Legacy fixed-retainer job (revenue=0 on periods) + Unified anchor job (paused + grouped quarterly + active unbilled)
  const legacyJob = {
    id: "j-leg-heal",
    customer_name: "ANRPR Client",
    job_name: "Monthly PR",
    job_type: "Retainer",
    revenue: 1500,
    direct_costs: 0,
    vat_applicable: "Yes",
    start_date: "01-Jan-27",
    end_date: "31-Dec-50",
    no_end_date: true,
    sheet_child_row_count: 2,
    extra_fields: {},
  };
  const legacyPeriods = [
    { id: "lp0", job_id: legacyJob.id, period_index: 0, period_ym: "2027-01", revenue: 0, period_status: "active", billing_group_key: "", metadata: { sourceRowOffset: 1 } },
    { id: "lp1", job_id: legacyJob.id, period_index: 1, period_ym: "2027-02", revenue: 0, period_status: "active", billing_group_key: "", metadata: { sourceRowOffset: 2 } },
  ];
  const unifiedJob = {
    id: "j-uni-heal",
    customer_name: "Unified Client",
    job_name: "Quarterly Retainer",
    job_type: "Retainer",
    revenue: 2000,
    direct_costs: 0,
    vat_applicable: "Yes",
    start_date: "01-Jan-27",
    end_date: "31-May-27",
    no_end_date: false,
    sheet_child_row_count: 5,
    extra_fields: {},
  };
  const unifiedPeriods = [
    { id: "up0", job_id: unifiedJob.id, period_index: 0, period_ym: "2027-01", revenue: 2000, period_status: "active", billing_group_key: "bg_q1", metadata: { sourceRowOffset: 1, unifiedPeriodAnchor: true } },
    { id: "up1", job_id: unifiedJob.id, period_index: 1, period_ym: "2027-02", revenue: 2000, period_status: "active", billing_group_key: "bg_q1", metadata: { sourceRowOffset: 2, unifiedPeriodAnchor: true } },
    { id: "up2", job_id: unifiedJob.id, period_index: 2, period_ym: "2027-03", revenue: 2000, period_status: "active", billing_group_key: "bg_q1", metadata: { sourceRowOffset: 3, unifiedPeriodAnchor: true } },
    { id: "up3", job_id: unifiedJob.id, period_index: 3, period_ym: "2027-04", revenue: 0, period_status: "paused", billing_group_key: "", metadata: { sourceRowOffset: 4, unifiedPeriodAnchor: true } },
    { id: "up4", job_id: unifiedJob.id, period_index: 4, period_ym: "2027-05", revenue: 2000, period_status: "active", billing_group_key: "", metadata: { sourceRowOffset: 5, unifiedPeriodAnchor: true } },
  ];
  const invByJob = new Map([[legacyJob.id, []], [unifiedJob.id, []]]);
  const perByJob = new Map([[legacyJob.id, [...legacyPeriods]], [unifiedJob.id, [...unifiedPeriods]]]);
  let seq = 1;
  const repo = {
    clientId: "c1",
    clientName: "Tenant",
    confirmedJobs: [legacyJob, unifiedJob],
    seriesById: new Map(),
    retainerRateTiers: [],
    newUuid: () => `heal-${seq++}`,
    getInvoicesForJob: (jId) => invByJob.get(jId) || [],
    getExpensesForJob: () => [],
    getPeriodsForJob: (jId) => perByJob.get(jId) || [],
    syncInvoiceRawCells: () => {},
    upsertInvoice: (inv) => {
      const list = invByJob.get(inv.job_id) || [];
      const idx = list.findIndex((x) => x.id === inv.id);
      if (idx >= 0) list[idx] = inv;
      else list.push(inv);
      invByJob.set(inv.job_id, list);
    },
    upsertPeriod: (p) => {
      const list = perByJob.get(p.job_id) || [];
      const idx = list.findIndex((x) => x.id === p.id);
      if (idx >= 0) list[idx] = p;
      else list.push(p);
      perByJob.set(p.job_id, list);
    },
    removeInvoice: () => {},
    removeExpense: () => {},
    upsertJob: () => {},
    markJobTabDirty: () => {},
  };

  auditRetainerInvoicesOnRepo_(repo, { nowDate: new Date("2027-01-05T00:00:00Z") });

  const healedLegacy = invByJob.get(legacyJob.id);
  const legJan = healedLegacy.find((i) => i.retainer_period_id === "lp0");
  const legFeb = healedLegacy.find((i) => i.retainer_period_id === "lp1");
  assert.ok(legJan && legFeb, "Legacy active unbilled periods must be restored");
  assert.match(legJan.invoice_ref, /^PLACE-INV-Jan-27-\d{4}$/);
  assert.equal(legJan.amount, 1500);
  assert.equal(legFeb.amount, 1500);
  assert.equal(healedLegacy.filter((i) => i.retainer_period_id === "lp0").length, 1, "Must not duplicate lp0");
  assert.equal(healedLegacy.filter((i) => i.retainer_period_id === "lp1").length, 1, "Must not duplicate lp1");

  const healedUni = invByJob.get(unifiedJob.id);
  assert.equal(healedUni.length, 2, "Only bg_q1 anchor (up0) and active standalone (up4) should be restored");
  const uniAnchor = healedUni.find((i) => i.retainer_period_id === "up0");
  const uniMay = healedUni.find((i) => i.retainer_period_id === "up4");
  assert.ok(uniAnchor && uniMay);
  assert.equal(uniAnchor.amount, 6000, "Quarterly group anchor restores 3 * £2,000");
  assert.equal(uniMay.amount, 2000, "Active standalone month restores £2,000");
  assert.equal(healedUni.some((i) => i.retainer_period_id === "up1" || i.retainer_period_id === "up2"), false, "Non-anchor bg_q1 months must stay blank");
  assert.equal(healedUni.some((i) => i.retainer_period_id === "up3"), false, "Paused period must stay blank");
  assert.equal(perByJob.get(unifiedJob.id).length, 5, "Must not duplicate unified periods");
});

test("Cat270.7: healMissingRetainerPeriodPlaceholders ignores row_offset collisions from linked earlier invoices and aligns to shifted expense offsets", () => {
  const job = {
    id: "j-yondr-shift",
    customer_name: "Yondr | Editorial",
    job_name: "Editorial work",
    job_type: "Retainer",
    revenue: 4170,
    direct_costs: 2250,
    vat_applicable: "Yes",
    start_date: "1-Feb-26",
    end_date: "31-Dec-2050",
    no_end_date: true,
    sheet_child_row_count: 17,
    extra_fields: {},
  };
  // Earlier months had expense overflow (+3 child-row shift), so 2026-10..2026-12 sit on row_offset 12..14
  // while 2027-01..2027-03 still carry unshifted metadata.sourceRowOffset = 12..14 and expenses sit on 15..17.
  const periods = [
    { id: "p-mar", period_index: 1, period_ym: "2026-03", revenue: 7420.8, period_status: "active", metadata: { sourceRowOffset: 2, unifiedPeriodAnchor: true } },
    { id: "p-oct", period_index: 8, period_ym: "2026-10", revenue: 2539, period_status: "active", metadata: { sourceRowOffset: 9, unifiedPeriodAnchor: true } },
    { id: "p-nov", period_index: 9, period_ym: "2026-11", revenue: 3246, period_status: "active", metadata: { sourceRowOffset: 10, unifiedPeriodAnchor: true } },
    { id: "p-dec", period_index: 10, period_ym: "2026-12", revenue: 4195.88, period_status: "active", metadata: { sourceRowOffset: 11, unifiedPeriodAnchor: true } },
    { id: "p-jan", period_index: 11, period_ym: "2027-01", revenue: 4170, period_status: "active", metadata: { sourceRowOffset: 12, unifiedPeriodAnchor: true } },
    { id: "p-feb", period_index: 12, period_ym: "2027-02", revenue: 4170, period_status: "active", metadata: { sourceRowOffset: 13, unifiedPeriodAnchor: true } },
    { id: "p-mar27", period_index: 13, period_ym: "2027-03", revenue: 4170, period_status: "active", metadata: { sourceRowOffset: 14, unifiedPeriodAnchor: true } },
  ];
  const existingInvoices = [
    { id: "inv-mar", job_id: job.id, retainer_period_id: "p-mar", row_offset: 2, slot_index: 0, amount: 7420.8, invoice_ref: "T305879552", send_date: "31-Mar-26", status: "Paid", is_placeholder: false },
    { id: "inv-oct", job_id: job.id, retainer_period_id: "p-oct", row_offset: 12, slot_index: 0, amount: 2539, invoice_ref: "T305879583", send_date: "28-Oct-26", status: "Paid", is_placeholder: false },
    { id: "inv-nov", job_id: job.id, retainer_period_id: "p-nov", row_offset: 13, slot_index: 0, amount: 3246, invoice_ref: "T305879586", send_date: "30-Nov-26", status: "Paid", is_placeholder: false },
    { id: "inv-dec", job_id: job.id, retainer_period_id: "p-dec", row_offset: 14, slot_index: 0, amount: 4195.88, invoice_ref: "T305879590", send_date: "29-Dec-26", status: "Sent", is_placeholder: false },
  ];
  const existingExpenses = [
    { id: "exp-jan", job_id: job.id, retainer_period_id: "p-jan", row_offset: 15, slot_index: 0, amount: 2250, description: "Placeholder Entry - Project Direct Cost", received_date: "26-Jan-27", status: "", is_placeholder: true },
    { id: "exp-feb", job_id: job.id, retainer_period_id: "p-feb", row_offset: 16, slot_index: 0, amount: 2250, description: "Placeholder Entry - Project Direct Cost", received_date: "26-Feb-27", status: "", is_placeholder: true },
    { id: "exp-mar27", job_id: job.id, retainer_period_id: "p-mar27", row_offset: 17, slot_index: 0, amount: 2250, description: "Placeholder Entry - Project Direct Cost", received_date: "26-Mar-27", status: "", is_placeholder: true },
  ];
  const rateTiers = [
    { effective_from_ym: "2026-02", effective_to_ym: null, monthly_revenue: 4170, billing_interval_months: 1, invoice_send_day: 26, tier_status: "active" },
  ];

  const healed = healMissingRetainerPeriodPlaceholders({
    clientId: "c-inc",
    clientName: "Incredibble",
    job,
    periods,
    existingInvoices,
    existingExpenses,
    rateTiers,
    intervalMonths: 1,
    sendDay: 26,
    defaultDaysToPay: 28,
  });

  assert.equal(healed.length, 3, "All 3 unbilled Jan-Mar 2027 periods must be restored despite row_offset 12..14 collision");
  assert.deepEqual(
    healed.map((i) => ({ pid: i.retainer_period_id, roff: i.row_offset, date: i.send_date, amt: i.amount })),
    [
      { pid: "p-jan", roff: 15, date: "26-Jan-27", amt: 4170 },
      { pid: "p-feb", roff: 16, date: "26-Feb-27", amt: 4170 },
      { pid: "p-mar27", roff: 17, date: "26-Mar-27", amt: 4170 },
    ]
  );
  assert.match(healed[0].invoice_ref, /^PLACE-INV-Jan-27-\d{4}$/);
  assert.match(healed[1].invoice_ref, /^PLACE-INV-Feb-27-\d{4}$/);
  assert.match(healed[2].invoice_ref, /^PLACE-INV-Mar-27-\d{4}$/);
});
