import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { compileRetainerContractTimeline } from "../../utils/retainerLifecycleEngine.js";
import { formatInvoiceRefForDisplay } from "../../utils/helpers.js";
import { parseOptionalSplitDirectCosts } from "../../services/retainerSplitDirectCostsHelper.js";
import {
  enrichPortalJobsWithRetainerLifecycle,
  hydrateJobsRetainerLifecycleForSession,
} from "../../services/retainerLifecyclePreloadHelper.js";
import {
  partitionRetainerDisplayItems,
  resolveRetainerDisplayItemYm,
} from "../../utils/retainerModalItemsGrouping.js";

const ROOT = process.cwd();
const readRel = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("Cat263.1: compileRetainerContractTimeline preserves per-field overrides, external links, and filters placeholder refs", () => {
  const compiled = compileRetainerContractTimeline({
    series: {
      id: "ser-1",
      series_type: "fixed",
      base_revenue: 4170,
      base_direct_costs: 2250,
      start_date: "1-Feb-26",
      end_date: "30-Apr-26",
      no_end_date: false,
      billing_interval_months: 1,
      invoice_send_day: 26,
    },
    job: {
      id: "job-1",
      revenue: 4170,
      direct_costs: 2250,
      start_date: "1-Feb-26",
      end_date: "30-Apr-26",
      no_end_date: false,
    },
    rateTiers: [
      {
        id: "t-1",
        effective_from_ym: "2026-02",
        monthly_revenue: 4170,
        monthly_direct_costs: 2250,
        billing_interval_months: 1,
        billing_timing: "arrears",
        invoice_send_day: 26,
        tier_status: "active",
      },
    ],
    existingPeriods: [
      {
        id: "p-feb",
        period_index: 0,
        period_ym: "2026-02",
        revenue: 2963.51,
        direct_costs: 2250,
        is_manual_override: false,
        period_status: "active",
        metadata: {
          revenueOverridden: true,
        },
      },
      {
        id: "p-mar",
        period_index: 1,
        period_ym: "2026-03",
        revenue: 5100,
        direct_costs: 2250,
        is_manual_override: false,
        period_status: "active",
        metadata: {
          _externalLinks: {
            revenue: {
              spreadsheetId: "1234567890abcdefghij12345",
              sheetName: "Forecast",
              cellRef: "C4",
              lastStatus: "ok",
            },
          },
        },
      },
      {
        id: "p-apr",
        period_index: 2,
        period_ym: "2026-04",
        revenue: 4170,
        direct_costs: 2250,
        is_manual_override: false,
        period_status: "active",
        metadata: {},
      },
    ],
    invoices: [
      {
        id: "i-1",
        retainer_period_id: "p-feb",
        row_offset: 1,
        invoice_ref: "T305879550",
        status: "Paid",
        is_placeholder: false,
      },
      {
        id: "i-2",
        retainer_period_id: "p-apr",
        row_offset: 3,
        invoice_ref: "PLACE-INV-Apr-26-1234",
        status: "",
        is_placeholder: true,
      },
    ],
    todayYm: "2026-04",
  });

  const feb = compiled.periods.find((p) => p.periodYm === "2026-02");
  const mar = compiled.periods.find((p) => p.periodYm === "2026-03");
  const apr = compiled.periods.find((p) => p.periodYm === "2026-04");

  assert.equal(feb.revenueOverridden, true);
  assert.equal(feb.directCostOverridden, false);
  assert.equal(feb.monthlyRevenue, 2963.51);
  assert.deepEqual(feb.realInvoiceRefs, ["T305879550"]);
  assert.equal(formatInvoiceRefForDisplay(feb.realInvoiceRefs[0], "Right4"), "9550");

  assert.equal(mar.isManualOverride, true);
  assert.equal(mar.revenueOverridden, true);
  assert.equal(mar.directCostOverridden, false);
  assert.equal(mar.monthlyRevenue, 5100);
  assert.equal(mar.externalLinks?.revenue?.cellRef, "C4");

  assert.deepEqual(apr.realInvoiceRefs, [], "Placeholder invoice refs must be excluded from Billing column");
  assert.equal(apr.expectsInvoice, true);
});

test("Cat263.2: parseOptionalSplitDirectCosts handles omitted, zero, valid, and negative values safely", () => {
  assert.deepEqual(parseOptionalSplitDirectCosts(undefined), { hasValue: false, value: null, error: null });
  assert.deepEqual(parseOptionalSplitDirectCosts(""), { hasValue: false, value: null, error: null });
  assert.deepEqual(parseOptionalSplitDirectCosts("0"), { hasValue: true, value: 0, error: null });
  assert.deepEqual(parseOptionalSplitDirectCosts("1250.456"), { hasValue: true, value: 1250.46, error: null });
  assert.equal(parseOptionalSplitDirectCosts("-10").error, "Monthly direct costs must be a valid non-negative number.");
});

test("Cat263.3: Unified retainer modal UX, zero legacy controls, and compact single-line invoice/cost cards", () => {
  const modalSrc = readRel("components/portal/PortalJobEditModal.jsx");
  const lifecycleSrc = readRel("components/portal/jobs/RetainerLifecycleSection.jsx");
  const itemsSrc = readRel("components/portal/PortalJobModalItemsSection.jsx");

  // Modal header no longer renders top-right external sheet button
  assert.equal(modalSrc.includes("<ExternalSheetModalToggle"), false);
  // Conversion checkbox & panel removed
  assert.equal(modalSrc.includes("Convert to a variable-rate retainer"), false);
  assert.equal(modalSrc.includes("Converting to variable-rate retainer"), false);
  // Old Row 3 Override/Split buttons removed
  assert.equal(modalSrc.includes("Override month fee"), false);
  assert.equal(modalSrc.includes("Split retainer from month"), false);
  // Invoicing frequency sits inside Row 2 grid
  const row2Start = modalSrc.indexOf('className="modal-form-row modal-form-row-2"');
  const row2End = modalSrc.indexOf("Row 3: Revenue");
  assert.ok(row2Start > 0 && row2End > row2Start);
  assert.ok(modalSrc.slice(row2Start, row2End).includes("Invoicing frequency"));
  // Recharged expenses toggle sits inside Row 3 (across all 3 Row 3 branches) and before Row 4, with subgrid + uniform 36px input alignment
  const row3Idx = modalSrc.indexOf("Row 3: Revenue");
  const rechIdx = modalSrc.indexOf("showRechargedToggle");
  const row4Idx = modalSrc.indexOf("Row 4: Start date");
  assert.ok(rechIdx > row3Idx && row4Idx > rechIdx, "Recharged expenses toggle must sit inside Row 3 and above Row 4");
  assert.ok(modalSrc.includes("modal-row3-label-wrap"));
  assert.ok(modalSrc.includes("grid-template-rows: subgrid"));
  assert.ok(modalSrc.includes("height: 36px"));
  // Top-level external sheet triggers are hidden for retainers
  assert.ok(modalSrc.includes("isPersistedEditingJob && !isRetainerRow3 && !editingJob.isVariableRetainerSeries"));

  // RetainerLifecycleSection defaults expanded=true, activeTab="schedule", Monthly schedule first, sticky header, prev-month scroll
  assert.ok(lifecycleSrc.includes("useState(true)"));
  assert.ok(lifecycleSrc.includes('useState("schedule")'));
  const schedIdx = lifecycleSrc.indexOf('Monthly schedule');
  const tiersIdx = lifecycleSrc.indexOf('Rate history &amp; renewals');
  assert.ok(schedIdx > 0 && tiersIdx > schedIdx, "Monthly schedule tab button must appear before Rate history & renewals");
  assert.ok(lifecycleSrc.includes('position: "sticky"'));
  assert.ok(lifecycleSrc.includes("data-period-ym={p.periodYm}"));
  assert.ok(lifecycleSrc.includes("prevCalendarYm"));
  assert.ok(lifecycleSrc.includes("New monthly {directCostsLabel.toLowerCase()} (excl. VAT)"));
  assert.ok(lifecycleSrc.includes("ExternalSheetFieldTrigger"));
  assert.ok(lifecycleSrc.includes("formatInvoiceRefForDisplay"));

  // Duplicate custom period boxes removed & "Paid in X days" replaced with actual Paid date
  assert.equal(itemsSrc.includes("Custom period retainer fees"), false);
  assert.equal(itemsSrc.includes("Custom period direct cost budgets"), false);
  assert.equal(/Paid in\s+\{/.test(itemsSrc), false);
  assert.ok(itemsSrc.includes("Paid in full ("));
  assert.ok(itemsSrc.includes("resolvePaidDateLabel"));
  assert.ok(itemsSrc.includes('String(daysVal).trim() !== ""'), "Zero days must still resolve same-day payment date");
});

test("Cat263.4: unifiedRetainerService upserts pulse_retainer_periods by primary key id (avoiding partial-index ON CONFLICT 42P10)", () => {
  const ursSrc = readRel("services/unifiedRetainerService.js");
  assert.equal(
    ursSrc.includes('onConflict: "job_id,period_ym"'),
    false,
    "uq_pulse_retainer_periods_job_ym is a partial unique index and cannot be used as a PostgREST ON CONFLICT target"
  );
  assert.ok(
    ursSrc.includes("id: prev?.id || crypto.randomUUID(),"),
    "periodPayloads must include explicit id so existing UUIDs and FKs are preserved"
  );
  assert.ok(
    ursSrc.includes('.upsert(chunk, { onConflict: "id" })'),
    "pulse_retainer_periods upsert must target primary key id"
  );
  assert.ok(
    ursSrc.includes("if (needsCollisionClear)"),
    "period_index pre-shift must be gated behind needsCollisionClear"
  );
});

test("Cat263.5: compileRetainerContractTimeline treats retainer_period_id as authoritative over shifted row_offset", () => {
  const compiled = compileRetainerContractTimeline({
    series: {
      id: "ser-yondr",
      series_type: "unified",
      base_revenue: 4170,
      base_direct_costs: 2250,
      start_date: "1-Sep-26",
      end_date: "31-Jan-27",
      no_end_date: false,
      billing_interval_months: 1,
      invoice_send_day: 26,
    },
    job: {
      id: "job-yondr",
      revenue: 4170,
      direct_costs: 2250,
      start_date: "1-Sep-26",
      end_date: "31-Jan-27",
      no_end_date: false,
    },
    existingPeriods: [
      { id: "p-sep", period_index: 7, period_ym: "2026-09", revenue: 3647.51, direct_costs: 1930, metadata: { sourceRowOffset: 8 } },
      { id: "p-oct", period_index: 8, period_ym: "2026-10", revenue: 2539, direct_costs: 1085, metadata: { sourceRowOffset: 9 } },
      { id: "p-nov", period_index: 9, period_ym: "2026-11", revenue: 3246, direct_costs: 1590, metadata: { sourceRowOffset: 10 } },
      { id: "p-dec", period_index: 10, period_ym: "2026-12", revenue: 4195.88, direct_costs: 2212.5, metadata: { sourceRowOffset: 11 } },
      { id: "p-jan", period_index: 11, period_ym: "2027-01", revenue: 4170, direct_costs: 2250, metadata: { sourceRowOffset: 12 } },
    ],
    invoices: [
      { id: "i-sep", retainer_period_id: "p-sep", row_offset: 11, invoice_ref: "T305879577", status: "Paid", is_placeholder: false },
      { id: "i-oct", retainer_period_id: "p-oct", row_offset: 12, invoice_ref: "T305879583", status: "Paid", is_placeholder: false },
      { id: "i-nov", retainer_period_id: "p-nov", row_offset: 13, invoice_ref: "T305879586", status: "Paid", is_placeholder: false },
      { id: "i-dec", retainer_period_id: "p-dec", row_offset: 14, invoice_ref: "T305879590", status: "Sent", is_placeholder: false },
      { id: "i-jan", retainer_period_id: "p-jan", row_offset: 12, invoice_ref: "PLACE-INV-Jan-27-1632", status: "", is_placeholder: true },
    ],
    todayYm: "2026-12",
  });

  const sep = compiled.periods.find((p) => p.periodYm === "2026-09");
  const dec = compiled.periods.find((p) => p.periodYm === "2026-12");
  const jan = compiled.periods.find((p) => p.periodYm === "2027-01");

  assert.deepEqual(sep.realInvoiceRefs, ["T305879577"]);
  assert.deepEqual(dec.realInvoiceRefs, ["T305879590"]);
  assert.equal(jan.hasRealInvoice, false);
  assert.deepEqual(jan.realInvoiceRefs, []);
});

test("Cat263.6: retainer items 3-month window/grouping and cache-safe retainerLifecycle preload redaction", () => {
  const lookups = {
    periodYmById: new Map([["p-dec", "2026-12"]]),
    periodYmByRowOffset: new Map([[11, "2026-12"]]),
  };
  assert.equal(
    resolveRetainerDisplayItemYm(
      { retainerPeriodYm: "2026-11", recDate: "05-Dec-26" },
      { isInvoice: false, lookups }
    ),
    "2026-11",
    "retainerPeriodYm must take precedence over cross-month bill date"
  );
  const part = partitionRetainerDisplayItems(
    [
      { originalIndex: 0, retainerPeriodYm: "2026-09", sendDate: "28-Sep-26" },
      { originalIndex: 1, retainerPeriodYm: "2026-11", sendDate: "28-Nov-26" },
      { originalIndex: 2, retainerPeriodYm: "2026-12", sendDate: "28-Dec-26" },
      { originalIndex: 3, retainerPeriodYm: "2027-01", sendDate: "28-Jan-27" },
      { originalIndex: 4, retainerPeriodYm: "2027-04", sendDate: "28-Apr-27" },
      { originalIndex: 5, sendDate: "" },
    ],
    { isInvoice: true, todayYmd: "2026-12-31", showAll: false, lookups }
  );
  assert.equal(part.prevYm, "2026-11");
  assert.equal(part.nextYm, "2027-01");
  assert.equal(part.earlierCount, 1);
  assert.equal(part.laterCount, 1);
  assert.equal(part.hiddenCount, 2);
  assert.equal(part.hiddenSuffix, "(1 earlier, 1 later)");
  assert.deepEqual(
    part.monthGroups.map((g) => g.monthLabel),
    ["Nov 26", "Dec 26", "Jan 27", "Unscheduled"]
  );
  const partAll = partitionRetainerDisplayItems(
    [
      { originalIndex: 0, retainerPeriodYm: "2026-09", sendDate: "28-Sep-26" },
      { originalIndex: 1, retainerPeriodYm: "2027-04", sendDate: "28-Apr-27" },
    ],
    { isInvoice: true, todayYmd: "2026-12-31", showAll: true, lookups }
  );
  assert.deepEqual(partAll.monthGroups.map((g) => g.monthLabel), ["Sep 26", "Apr 27"]);

  const relBundle = {
    tenantKeyInfo: { no_end_date_retainer_months: 12 },
    reconciledThroughYm: "2026-11",
    signedOffMonths: ["2026-11"],
    relLookup: {
      jobsByUuid: new Map([["j-1", { id: "j-1", retainer_series_id: "s-1", job_type: "Retainer", revenue: 1000, direct_costs: 500, start_date: "1-Dec-26", end_date: "31-Dec-26", no_end_date: false }]]),
      seriesById: new Map([["s-1", { id: "s-1", series_type: "unified", base_revenue: 1000, base_direct_costs: 500, start_date: "1-Dec-26", end_date: "31-Dec-26", no_end_date: false }]]),
    },
    retainerPeriodsByJobId: new Map([["j-1", [{ id: "p-1", period_index: 0, period_ym: "2026-12", revenue: 1000, direct_costs: 600, metadata: { _externalLinks: { directCosts: { spreadsheetId: "sheet-secret-123", sheetName: "TabA", cellRef: "B2", lastSyncedAt: "2026-12-31T10:00:00Z", lastStatus: "ok" } } } }]]]),
    invoicesByJobId: new Map([["j-1", [{ id: "i-1", retainer_period_id: "p-1" }]]]),
    expensesByJobId: new Map([["j-1", [{ id: "e-1", retainer_period_id: "p-1" }]]]),
    retainerRateTiersBySeriesId: new Map(),
  };
  const enriched = enrichPortalJobsWithRetainerLifecycle(
    [{ jobUuid: "j-1", projectRetainer: "Retainer", invoices: [{ invoiceUuid: "i-1" }], directExpenses: [{ expenseUuid: "e-1" }] }],
    relBundle
  );
  assert.equal(enriched[0].invoices[0].retainerPeriodYm, "2026-12");
  assert.equal(enriched[0].directExpenses[0].retainerPeriodYm, "2026-12");
  assert.equal(enriched[0].retainerLifecycle.compiled.periods[0].externalLinks.directCosts.spreadsheetId, undefined);
  assert.equal(enriched[0].retainerLifecycle.compiled.periods[0].externalLinks.directCosts.linked, true);
  assert.equal(enriched[0]._staffRetainerPeriodExternalLinks["2026-12"].directCosts.spreadsheetId, "sheet-secret-123");

  const forNonAdmin = hydrateJobsRetainerLifecycleForSession(enriched, false);
  assert.equal(forNonAdmin[0]._staffRetainerPeriodExternalLinks, undefined);
  assert.equal(forNonAdmin[0].retainerLifecycle.compiled.periods[0].externalLinks.directCosts.spreadsheetId, undefined);

  const forAdmin = hydrateJobsRetainerLifecycleForSession(enriched, true);
  assert.equal(forAdmin[0]._staffRetainerPeriodExternalLinks, undefined);
  assert.equal(forAdmin[0].retainerLifecycle.compiled.periods[0].externalLinks.directCosts.spreadsheetId, "sheet-secret-123");
});

test("Cat263.7: per-month actualInvoicedNet, actualDirectCosts, Match pills, and balancing auto-placeholder reconciliation", () => {
  const compiled = compileRetainerContractTimeline({
    series: { id: "s-m", series_type: "unified", base_revenue: 4170, base_direct_costs: 2250, start_date: "1-Dec-26", end_date: "31-Dec-26", no_end_date: false },
    job: { id: "j-m", revenue: 4170, direct_costs: 2250, start_date: "1-Dec-26", end_date: "31-Dec-26", no_end_date: false },
    existingPeriods: [{ id: "p-dec", period_index: 0, period_ym: "2026-12", revenue: 4170, direct_costs: 2250 }],
    invoices: [
      { id: "i-real", retainer_period_id: "p-dec", invoice_ref: "T9590", amount: 3500, of_which_recharged: 250, status: "Sent", is_placeholder: false },
      { id: "i-draft", retainer_period_id: "p-dec", invoice_ref: "T9591", amount: 900, status: "Draft", is_placeholder: false },
      { id: "i-ph", retainer_period_id: "p-dec", invoice_ref: "PLACE-INV-Dec-26-1111", amount: 4170, status: "", is_placeholder: true },
    ],
    expenses: [
      { id: "e-real1", retainer_period_id: "p-dec", external_app_id: "qb-1", description: "Supplier A", amount: 612.97, status: "Received", is_placeholder: false },
      { id: "e-real2", retainer_period_id: "p-dec", external_app_id: "qb-2", description: "Supplier B", amount: 187.03, status: "Paid", is_placeholder: false },
      { id: "e-draft", retainer_period_id: "p-dec", external_app_id: "qb-3", description: "Draft bill", amount: 500, status: "Draft", is_placeholder: false },
      { id: "e-ph1", retainer_period_id: "p-dec", external_app_id: "", description: "Placeholder Entry - Project Direct Cost", amount: 1450, status: "", is_placeholder: false },
      { id: "e-ph2", retainer_period_id: "p-dec", external_app_id: "PLACE-EXP-Dec-26-1234", description: "Placeholder - auto", amount: 100, status: "", is_placeholder: true },
    ],
    todayYm: "2026-12",
  });
  const dec = compiled.periods[0];
  assert.equal(dec.actualInvoicedNet, 3250);
  assert.equal(dec.hasRealDirectCosts, true);
  assert.equal(dec.actualDirectCosts, 800);

  const lifecycleSrc = readRel("components/portal/jobs/RetainerLifecycleSection.jsx");
  assert.ok(lifecycleSrc.includes("Match invoiced ("));
  assert.ok(lifecycleSrc.includes("Match billed ("));
  const ursSrc = readRel("services/unifiedRetainerService.js");
  assert.ok(ursSrc.includes("classifyExpenseEntityTier"));
});

test("Cat263.8: retainer contract timeline yields vertical wheel scroll to main modal body until hovered (~1s) or clicked", () => {
  const lifecycleSrc = readRel("components/portal/jobs/RetainerLifecycleSection.jsx");
  assert.ok(lifecycleSrc.includes("const HOVER_SCROLL_UNLOCK_MS = 1000;"));
  assert.ok(lifecycleSrc.includes('container.addEventListener("wheel", onScheduleWheel, { passive: false });'));
  assert.ok(lifecycleSrc.includes('container.closest(".portal-job-modal-body")'));
  assert.ok(lifecycleSrc.includes("outerScroller.scrollTop += pixelDeltaY;"));
  assert.ok(lifecycleSrc.includes("e.preventDefault();"));
  assert.ok(lifecycleSrc.includes("onMouseEnter={handleSectionMouseEnter}"));
  assert.ok(lifecycleSrc.includes("onMouseMove={handleSectionMouseMove}"));
  assert.ok(lifecycleSrc.includes("onMouseDown={unlockInnerScrollNow}"));
  assert.ok(lifecycleSrc.includes("onMouseLeave={lockInnerScroll}"));
});
