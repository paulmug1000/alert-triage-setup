import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { compileRetainerContractTimeline } from "../../utils/retainerLifecycleEngine.js";
import { formatInvoiceRefForDisplay } from "../../utils/helpers.js";
import { parseOptionalSplitDirectCosts } from "../../services/retainerSplitDirectCostsHelper.js";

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
  // Recharged expenses toggle sits below Row 3 and above Row 4, with subgrid + uniform 36px input alignment
  const rechIdx = modalSrc.indexOf("Recharged expenses toggle");
  const row4Idx = modalSrc.indexOf("Row 4: Start date");
  assert.ok(rechIdx > row2End && row4Idx > rechIdx, "Recharged expenses toggle must sit below Row 3 and above Row 4");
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
  assert.ok(lifecycleSrc.includes("New monthly direct costs (excl. VAT)"));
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
