import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { stripCurrency, parseLocaleNumberInput } from "../../utils/helpers.js";
import { computeConfirmedBookingEditDelta } from "../../utils/bookingAdjustmentsEngine.js";
import { compileJobRecognitionSchedule } from "../../utils/jobRecognitionScheduleEngine.js";
import { addMonthsToIsoDate } from "../../utils/salaryAdjustmentCore.js";
import { normalizePaymentDateYmd } from "../../utils/invoicePaymentDateEngine.js";
import { sanitizeSpreadsheetTerms } from "../../utils/sanitizeSpreadsheetTerms.js";
import { hydratePortalDirectCostsPayload } from "../../utils/portalPayloadCompact.js";
import { parseBonusAmountNumber } from "../../utils/salaryBonusImport.js";
import { assertSeniorOutgoingsMutationAllowed } from "../../services/outgoingFyVisibilityService.js";
import { computeDirectorshipProRataFactor } from "../../utils/employeeTermsEngine.js";

const APP_ROOT = process.cwd();

test("cat250.1 European number parsing in stripCurrency, parseLocaleNumberInput, and parseBonusAmountNumber", () => {
  assert.equal(stripCurrency("1.234,56", "."), "1234.56");
  assert.equal(stripCurrency("1.234", "."), "1234");
  assert.equal(stripCurrency(42.5, "."), "42.5");
  assert.equal(parseLocaleNumberInput("2.500,75", "."), 2500.75);
  assert.equal(parseLocaleNumberInput("2,500.75", ","), 2500.75);
  assert.equal(parseBonusAmountNumber("1.500,25"), 1500.25);
});

test("cat250.2 Rolling -> Finite booking edit conserves cumulativeBooked", () => {
  const delta = computeConfirmedBookingEditDelta({
    beforeSnapshot: {
      isRetainer: true,
      isNoEnd: true,
      hasBaseline: true,
      baselineRevenue: 12000,
      baselineIncome: 9000,
      baselineMonths: 12,
      revenue: 1000,
      income: 750,
      months: 12,
      dateConfirmed: "2025-01-10",
      excludeFromBookings: false,
    },
    afterSnapshot: {
      isRetainer: true,
      isNoEnd: false,
      revenue: 6000,
      income: 4500,
      months: 6,
      dateConfirmed: "2025-01-10",
      excludeFromBookings: false,
    },
    cumulativeBooked: { revenue: 15000, income: 11250, months: 15 },
    tenantKeyInfo: { revenue_or_income_mode: "Revenue", no_end_date_retainer_months: 12 },
    todayYmd: "2026-03-10",
  });
  assert.equal(delta.mode, "record_adjustment");
  assert.equal(delta.revenueDelta, -9000);
  assert.equal(delta.monthsDelta, -9);
});

test("cat250.3 jobRecognitionScheduleEngine handles per-row follow_revenue direct cost weights", () => {
  const compiled = compileJobRecognitionSchedule({
    months: [
      { periodYm: "2026-01" },
      { periodYm: "2026-02" },
      { periodYm: "2026-03" },
    ],
    totalRevenue: 10000,
    totalDirectCosts: 2000,
    recognitionMode: "custom_schedule",
    directCostPhasingMode: "auto_even",
    scheduleRows: [
      { periodYm: "2026-01", revenueMode: "locked_amount", revenueAmount: 6000, directCostMode: "follow_revenue" },
      { periodYm: "2026-02", revenueMode: "locked_amount", revenueAmount: 2000, directCostMode: "follow_revenue" },
      { periodYm: "2026-03", revenueMode: "locked_amount", revenueAmount: 2000, directCostMode: "auto_even" },
    ],
  });
  assert.ok(Array.isArray(compiled?.months) && compiled.months.length === 3);
  const dcTotal = compiled.months.reduce((s, m) => s + (Number(m.directCostAmount) || 0), 0);
  assert.ok(Math.abs(dcTotal - 2000) < 0.02, `Expected DC total ~2000, got ${dcTotal}`);
  assert.ok(
    compiled.months[0].directCostAmount > compiled.months[1].directCostAmount,
    "Higher-revenue follow_revenue month should receive larger DC share"
  );
});

test("cat250.4 addMonthsToIsoDate clamps month-end inclusive dates and normalizePaymentDateYmd rejects calendar rollovers", () => {
  assert.equal(addMonthsToIsoDate("2026-01-31", 1), "2026-02-27");
  assert.equal(addMonthsToIsoDate("2024-01-31", 1), "2024-02-28");
  assert.equal(addMonthsToIsoDate("2026-03-31", 1), "2026-04-29");
  assert.equal(addMonthsToIsoDate("2026-01-01", 1), "2026-01-31");

  assert.equal(normalizePaymentDateYmd("2026-02-31"), "");
  assert.equal(normalizePaymentDateYmd("2026-04-31"), "");
  assert.equal(normalizePaymentDateYmd("2026-02-28"), "2026-02-28");
  assert.equal(normalizePaymentDateYmd("2024-02-29"), "2024-02-29");
});

test("cat250.5 sanitizeSpreadsheetTerms scrubs Outgoings Cell references and hydratePortalDirectCostsPayload preserves non-bill search text", () => {
  const scrubbed = sanitizeSpreadsheetTerms("Adjusted bill (Outgoings Cell G14) in workspace");
  assert.ok(!/Outgoings Cell G14/i.test(scrubbed), `Expected Outgoings Cell scrubbed: ${scrubbed}`);

  const hydrated = hydratePortalDirectCostsPayload({
    _wireCompactV: 1,
    items: [
      {
        id: "dc-1",
        supplier: "Acme Ltd",
        sourceType: "spend_money",
        amount: 100,
      },
    ],
  });
  const searchTxt = String(hydrated?.items?.[0]?._searchText || "").toLowerCase();
  assert.ok(searchTxt.includes("spend money"), `Expected 'spend money' in search text: ${searchTxt}`);
});

test("cat250.6 migration 0092 contains hardened RPC definitions and opening_cash_balance", () => {
  const sqlPath = path.join(APP_ROOT, "supabase/migrations/0092_audit_2week_rpc_and_schema_hardening.sql");
  const sql = fs.readFileSync(sqlPath, "utf8");
  assert.match(sql, /opening_cash_balance/);
  assert.match(sql, /save_job_with_children_tx/);
  assert.match(sql, /apply_tax_bill_and_cash_sync_tx/);
  assert.match(sql, /:cash_adj_compile/);
  assert.match(sql, /replace_client_domain_discrepancies_tx/);
  assert.match(sql, /replace_payment_tranches_tx/);
  assert.match(sql, /replace_payment_tranches_and_parent_tx/);
  assert.match(sql, /allocate_supplier_bill_tx/);
});

test("cat250.7 service worker, offline fallback, and source-level safety contracts", () => {
  const sw = fs.readFileSync(path.join(APP_ROOT, "public/sw.js"), "utf8");
  assert.match(sw, /503/);
  const offline = fs.readFileSync(path.join(APP_ROOT, "public/offline.html"), "utf8");
  assert.match(offline, /location\.reload/);
  assert.equal(typeof assertSeniorOutgoingsMutationAllowed, "function");
  const proRata = computeDirectorshipProRataFactor("2026/27", "2026-04-06");
  assert.equal(proRata.factor, 1);
  assert.equal(proRata.weeks, 52);
});
