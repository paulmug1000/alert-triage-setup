import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { resolveZeroSafeDaysToPay, resolveZeroSafeDaysString } from "../../utils/daysToPayHelpers.js";
import {
  isStoredDbColumnAlreadyHomeCurrency,
  toHomeCurrencyFromFreeAgentRawApi,
  toHomeCurrencyFromProviderRaw,
  toHomeCurrencyFromStoredDbColumn,
} from "../../utils/accountingFx.js";
import { buildInvFromAppMetaMap, findInvoiceDetailInInvFromApp } from "../../services/sharedHelpers.js";
import { resolvePortalInvoiceCanonicalStatus } from "../../utils/portalInvoicesHelpers.js";
import { healPoisonedSalaryRuleCellsForRow_ } from "../../services/budgetPmaService.js";
import { redactPortalDirectCostsForUser } from "../../services/utils/restrictedDirectCostsRedactor.js";
import { repointJobTransitionForeignKeys } from "../../services/utils/jobTransitionFkHelpers.js";
import { computeBudgetCommissionSuggestionsByFy } from "../../utils/budgetCalcHelper.js";
import { isClientActiveFromRow } from "../../scripts/lib/cliSafetyHarness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "../..");

test("cat263.1 resolveZeroSafeDaysToPay preserves 0 and handles blank/invalid fallbacks", () => {
  assert.equal(resolveZeroSafeDaysToPay(0, 30), 0);
  assert.equal(resolveZeroSafeDaysToPay("0", 30), 0);
  assert.equal(resolveZeroSafeDaysToPay("0 days", 30), 0);
  assert.equal(resolveZeroSafeDaysToPay("", 30), 30);
  assert.equal(resolveZeroSafeDaysToPay(null, 15), 15);
  assert.equal(resolveZeroSafeDaysToPay(undefined, 15), 15);
  assert.equal(resolveZeroSafeDaysToPay(-5, 30), 30);
  assert.equal(resolveZeroSafeDaysToPay(999, 30), 30);
  assert.equal(resolveZeroSafeDaysString(0, "30"), "0");
  assert.equal(resolveZeroSafeDaysString("", "30"), "30");
});

test("cat263.2 accountingFx tracks amount_due/amount_paid as home-stored for Xero/FreeAgent/Sage and raw FreeAgent helper", () => {
  assert.equal(isStoredDbColumnAlreadyHomeCurrency("accounting_direct_costs", "amount_due", "xero"), true);
  assert.equal(isStoredDbColumnAlreadyHomeCurrency("accounting_direct_costs", "amount_paid", "freeagent"), true);
  assert.equal(isStoredDbColumnAlreadyHomeCurrency("accounting_direct_costs", "amount_due", "sage"), true);
  assert.equal(isStoredDbColumnAlreadyHomeCurrency("accounting_direct_costs", "amount_due", "quickbooks"), false);
  // Xero already-home amount_due MUST NOT be double-divided
  assert.equal(
    toHomeCurrencyFromStoredDbColumn(100, { table: "accounting_direct_costs", column: "amount_due", tool: "xero", rate: 1.25 }),
    100
  );
  // QuickBooks native foreign amount_due MUST multiply by rate
  assert.equal(
    toHomeCurrencyFromStoredDbColumn(100, { table: "accounting_direct_costs", column: "amount_due", tool: "quickbooks", rate: 0.8 }),
    80
  );
  // Raw FreeAgent API rate (home-per-foreign) multiplies; normalized DB rate divides
  assert.equal(toHomeCurrencyFromFreeAgentRawApi(100, 0.8), 80);
  assert.equal(toHomeCurrencyFromProviderRaw(100, 1.25, "freeagent"), 80);
});

test("cat263.3 buildInvFromAppMetaMap and findInvoiceDetailInInvFromApp multiply for QuickBooks and divide for Xero", () => {
  const header = [
    "InvoiceID", "ContactName", "InvoiceNumber", "Reference", "Type",
    "Date", "DueDate", "Status", "AmountDue", "AmountPaid",
    "Total", "FullyPaidOnDate", "SentToContact", "SubTotal", "TotalTax",
    "CurrencyCode", "CurrencyRate", "RechargedAmount", "LineBreakdown", "CreditNoteMeta",
  ];
  const qbRow = [
    "101", "Acme", "QB-101", "", "INVOICE",
    "2026-01-10", "2026-02-10", "AUTHORISED", "120", "0",
    "120", "", "Yes", "100", "20",
    "USD", "0.8", "10", JSON.stringify([{ d: "Fee", a: 100, r: false }]), "",
  ];
  const xeroRow = [
    "202", "Beta", "INV-202", "", "ACCREC",
    "2026-01-10", "2026-02-10", "AUTHORISED", "150", "0",
    "150", "", "Yes", "125", "25",
    "USD", "1.25", "12.5", JSON.stringify([{ d: "Fee", a: 125, r: false }]), "",
  ];

  const meta = buildInvFromAppMetaMap([header, qbRow, xeroRow], "Full");
  assert.equal(meta.exact.get("qb-101").rechargedAmountGbp, 8);
  assert.equal(meta.exact.get("qb-101").lineItems[0].amountGbp, 80);
  assert.equal(meta.exact.get("inv-202").rechargedAmountGbp, 10);
  assert.equal(meta.exact.get("inv-202").lineItems[0].amountGbp, 100);

  const qbDet = findInvoiceDetailInInvFromApp([header, qbRow, xeroRow], "Full", "QB-101");
  const xeroDet = findInvoiceDetailInInvFromApp([header, qbRow, xeroRow], "Full", "INV-202");
  assert.equal(qbDet.subTotalGbp, 80);
  assert.equal(xeroDet.subTotalGbp, 100);
});

test("cat263.4 partial credit notes with fullyPaidDate and non-zero amountDue do not falsely resolve as Paid", () => {
  const status = resolvePortalInvoiceCanonicalStatus({
    accountingStatus: "AUTHORISED",
    slotStatuses: [],
    isCreditNote: true,
    amountPaid: -400,
    amountDue: -600,
    fullyPaidDate: "2026-02-15",
  });
  assert.notEqual(status, "Paid");
});

test("cat263.5 multi-FY: FY4+ salary healing modifies monthly_ym_values without touching MONTHLY_36_COLS, and commission suggestions support >6 FYs", () => {
  const colToYm = new Map();
  const ymToCol = new Map();
  for (let i = 0; i < 12; i++) {
    const ym1 = `2024-${String(i + 1).padStart(2, "0")}`;
    const ym2 = `2025-${String(i + 1).padStart(2, "0")}`;
    const ym3 = `2026-${String(i + 1).padStart(2, "0")}`;
    colToYm.set(6 + i, ym1); ymToCol.set(ym1, 6 + i);
    colToYm.set(21 + i, ym2); ymToCol.set(ym2, 21 + i);
    colToYm.set(36 + i, ym3); ymToCol.set(ym3, 36 + i);
  }
  const fy4Row = {
    id: "bud-fy4-emp",
    sheet_row_num: 60,
    name: "Alice FY4",
    fy_start_ym: "2027-01",
    equiv_salary: 60000,
    monthly_values: { "6": 9999 },
    monthly_ym_values: { "2027-01": 5000, "2027-02": 1234.56 },
    custom_formulas: {},
    field_formulas: {},
    cell_notes: {},
    field_notes: {},
  };
  const res = healPoisonedSalaryRuleCellsForRow_({
    row: fy4Row,
    prevRules: [],
    cleanedRules: [],
    prevRuleCells: {},
    taxTable: { erNicRate: 0, erNicThresholdAnnual: 0, pensionErRate: 0 },
    ymLookup: { colToYm, ymToCol },
  });
  assert.ok(res && res.patch && res.patch.monthly_ym_values);
  assert.equal(res.patch.monthly_values, undefined);
  assert.equal("2027-01" in res.patch.monthly_ym_values, false);
  assert.equal(res.patch.monthly_ym_values["2027-02"], 1234.56);

  const comm = computeBudgetCommissionSuggestionsByFy({
    fyStartYms: ["2024-01", "2025-01", "2026-01", "2027-01", "2028-01", "2029-01", "2030-01"],
    fyLabels: ["FY24", "FY25", "FY26", "FY27", "FY28", "FY29", "FY30"],
  });
  assert.ok(Object.keys(comm).length >= 7);
});

test("cat263.6 redactPortalDirectCostsForUser clones without mutating cached payload and strips restricted rows", async () => {
  const cachedPayload = {
    monthlyContractors: [
      { name: "Jane Freelancer", categoryName: "Designers" },
      { name: "Director Salary", categoryName: "Directors" },
    ],
    items: [
      { supplierName: "Studio X", accountName: "Subcontractors" },
      { supplierName: "HMRC", accountName: "PAYE & NI" },
    ],
    ignoredItems: [{ supplierName: "Ignored Co" }],
  };
  const redacted = await redactPortalDirectCostsForUser(
    cachedPayload,
    { role: "Senior (Restricted)", isSenior: true, isAdmin: false },
    { supabase: null, clientId: "" }
  );
  assert.equal(cachedPayload.monthlyContractors.length, 2);
  assert.equal(redacted.monthlyContractors.length, 1);
  assert.equal(redacted.items.length, 1);
  assert.deepEqual(redacted.ignoredItems, []);
});

test("cat263.7 repointJobTransitionForeignKeys, isClientActiveFromRow, and useAuth/onboarding/backfill static invariants", async () => {
  const updated = [];
  const fakeSb = {
    from(table) {
      return {
        update(payload) {
          return {
            eq() {
              return {
                async eq() {
                  updated.push({ table, payload });
                  return { error: null };
                },
              };
            },
          };
        },
      };
    },
  };
  await repointJobTransitionForeignKeys({
    supabase: fakeSb,
    clientId: "cid-1",
    fromJobId: "old-id",
    toJobId: "new-id",
    migrateBookings: true,
    migrateRecognitionSchedules: true,
  });
  assert.deepEqual(
    updated.map((u) => u.table),
    ["crm_deals_raw", "pulse_crm_overrides", "pulse_booking_adjustments", "pulse_job_recognition_schedules"]
  );

  assert.equal(isClientActiveFromRow({ status: "live", metadata: { statusOverride: "archived" } }), false);
  assert.equal(isClientActiveFromRow({ status: "paused", metadata: { statusOverride: "live" } }), true);

  const authHook = fs.readFileSync(path.join(APP_ROOT, "hooks/useAuth.js"), "utf8");
  assert.ok(authHook.includes("delete window.__PULSE_PORTAL_HANDOFF__"));
  assert.ok(authHook.includes("sessionStorage.removeItem(k)"));

  const backfill = fs.readFileSync(path.join(APP_ROOT, "scripts/backfill-cash-adjustment-items.mjs"), "utf8");
  assert.ok(backfill.includes("parityVerified && clientDiffs === 0"));
  assert.ok(backfill.includes("compareCalcResultsZeroDrift"));
});
