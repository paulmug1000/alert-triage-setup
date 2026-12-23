import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";
import {
  PROACTIVE_TYPE_LABELS,
  KNOWN_PROACTIVE_ALERT_TYPES,
  getAlertPriorityTier,
  getProactiveCardTitle,
} from "../../utils/helpers.js";
import { computeTaxPotAdequacySummary } from "../../services/taxBillsService.js";
import { evaluateTaxPotShortfallAlert } from "../../services/proactiveChecks.js";
import { setControlPlaneSource } from "../../services/supabaseClient.js";

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const {
  handleEomGetBankAccounts,
  handleEomSaveCashBalance,
  invalidateEomMemoryCache_,
} = await import("../../services/eomTools.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function makeMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test("Cat162.1: handleEomGetBankAccounts includes tax_reserve accounts and isTransfersModeByClient while preserving operating shape (0 Sheets calls)", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ clientName: "TaxPotEomCo" });
  Object.assign(fixture.tables.tenant_key_info[0], {
    tax_payment_method: "Transfers",
    currency_symbol: "£",
    tracked_bank_accounts: ["Operating Main", "Business Saver"],
    bank_account_details: [
      { name: "Operating Main", id: "op-1" },
      { name: "Business Saver", id: "sav-1", accountRole: "savings" },
    ],
    key_info_extra: {
      trackedTaxReserveAccounts: [
        { name: "HMRC Tax Pot", id: "tax-1", accountRole: "tax_reserve" },
      ],
    },
  });

  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateEomMemoryCache_();

  const { rawSheets } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  await setControlPlaneSource("supabase");
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets must not be called in Supabase mode"),
  });

  const res = makeMockRes();
  await handleEomGetBankAccounts(
    { body: { automationCommanderSheetId: "ac-sheet-id" }, isSystemAuthorized: true },
    res,
    rawSheets
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.isTransfersModeByClient?.TaxPotEomCo, true);
  assert.deepEqual(res.body?.accountsByClient?.TaxPotEomCo, [
    "Operating Main",
    "Business Saver",
    "HMRC Tax Pot",
  ]);
  assert.deepEqual(res.body?.accountDetailsByClient?.TaxPotEomCo, [
    { name: "Operating Main", id: "op-1" },
    { name: "Business Saver", id: "sav-1", accountRole: "savings" },
    { name: "HMRC Tax Pot", id: "tax-1", accountRole: "tax_reserve" },
  ]);
  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat162.2: handleEomSaveCashBalance excludes tax_reserve from Row 36 in Transfers mode and stores full split in pulse_cash_bank_balances", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ clientName: "TaxPotSaveCo" });
  Object.assign(fixture.tables.tenant_key_info[0], {
    fy_start_date: "1-Jan-2026",
    tax_payment_method: "Transfers",
    currency_symbol: "£",
    tracked_bank_accounts: ["Operating Main"],
    bank_account_details: [{ name: "Operating Main", id: "op-1" }],
    key_info_extra: {
      trackedTaxReserveAccounts: [{ name: "Tax Reserve Pot", id: "tax-1", accountRole: "tax_reserve" }],
    },
  });

  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateEomMemoryCache_();

  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  await setControlPlaneSource("supabase");
  rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets must not be called in pure_relational mode"),
  });

  const res = makeMockRes();
  await handleEomSaveCashBalance(
    {
      body: {
        automationCommanderSheetId: "ac-sheet-id",
        clientSheetId: fixture.clientSheetId,
        clientName: "TaxPotSaveCo",
        monthKey: "2026-06",
        amounts: [50000, 18000],
        bankBreakdown: [
          { name: "Operating Main", accountId: "op-1", amount: 50000 },
          { name: "Tax Reserve Pot", accountId: "tax-1", accountRole: "tax_reserve", amount: 18000 },
        ],
      },
      isSystemAuthorized: true,
      _liveSessionUser: { email: "admin@example.com", isAdmin: true, role: "Admin" },
    },
    res,
    rawSheets
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.success, true);
  assert.equal(res.body?.formula, 50000, "Row 36 formula must exclude tax_reserve in Transfers mode");

  const { data: balRow } = await supabase
    .from("pulse_cash_bank_balances")
    .select("period_ym, total_balance, accounts")
    .eq("client_id", fixture.clientId)
    .eq("period_ym", "2026-06")
    .single();
  assert.equal(Number(balRow.total_balance), 50000, "Saved operating total must exclude tax_reserve");
  assert.equal(balRow.accounts.length, 2, "Both operating and tax_reserve accounts must be preserved");
  assert.equal(
    balRow.accounts.find((a) => a.name === "Tax Reserve Pot")?.accountRole,
    "tax_reserve"
  );
  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat162.3: computeTaxPotAdequacySummary returns itemized accruedItems and excludes paid bills", () => {
  const taxSchedule = {
    vatBills: [
      {
        periodKey: "2026-09_2026-11",
        periodLabel: "Sep–Nov 26",
        periodStartYm: "2026-09",
        periodEndYm: "2026-11",
        defaultDueYm: "2027-01",
        defaultDueLabel: "Jan 27",
        modelledAmount: 18000,
        isPlaceholder: false,
        existingBill: null,
      },
      {
        periodKey: "2026-06_2026-08",
        periodLabel: "Jun–Aug 26",
        periodStartYm: "2026-06",
        periodEndYm: "2026-08",
        defaultDueYm: "2026-10",
        defaultDueLabel: "Oct 26",
        modelledAmount: 12000,
        isPlaceholder: false,
        existingBill: { status: "paid", actualAmount: 12000, defaultDueYm: "2026-10", paymentSchedule: [] },
      },
    ],
    corpTaxBills: [
      {
        periodKey: "fy1",
        periodLabel: "FY 2026/27",
        periodStartYm: "2026-09",
        periodEndYm: "2027-08",
        defaultDueYm: "2028-05",
        defaultDueLabel: "May 28",
        modelledAmount: 48000,
        isPlaceholder: false,
        monthlyAccrualsByYm: { "2026-09": 4000, "2026-10": 4500, "2026-11": 3500 },
        existingBill: null,
      },
      {
        periodKey: "fy0",
        periodLabel: "FY 2025/26",
        periodStartYm: "2025-09",
        periodEndYm: "2026-08",
        defaultDueYm: "2027-05",
        defaultDueLabel: "May 27",
        modelledAmount: 20000,
        isPlaceholder: false,
        existingBill: {
          status: "confirmed",
          actualAmount: 22000,
          defaultDueYm: "2027-05",
          paymentSchedule: [{ payment_ym: "2027-05", amount: 22000 }],
        },
      },
    ],
  };

  const res = computeTaxPotAdequacySummary({
    taxSchedule,
    asOfYm: "2026-11",
    taxReserveCash: 40000,
    hasTaxReserveAccount: true,
  });
  assert.equal(res.accruedUnpaidVat, 18000);
  assert.equal(res.accruedUnpaidCorpTax, 34000);
  assert.equal(res.accruedUnpaidTotal, 52000);
  assert.equal(res.surplusOrShortfall, -12000);
  assert.equal(res.status, "shortfall");
  assert.equal(res.accruedItems.length, 3);
  assert.deepEqual(
    res.accruedItems.map((it) => it.status),
    ["completed_unpaid", "actual_unpaid", "accruing"]
  );
  assert.deepEqual(
    res.accruedItems.map((it) => it.accruedAmount),
    [18000, 22000, 12000]
  );
});

test("Cat162.4: tax_pot_shortfall alert registry, evaluator guards, and canonical /pma link", () => {
  assert.equal(PROACTIVE_TYPE_LABELS.tax_pot_shortfall, "Tax savings pot shortfall");
  assert.equal(KNOWN_PROACTIVE_ALERT_TYPES.has("tax_pot_shortfall"), true);
  assert.equal(getAlertPriorityTier("tax_pot_shortfall"), "action_required");

  const shortfallAdequacy = {
    asOfYm: "2026-11",
    taxReserveCash: 22000,
    hasTaxReserveAccount: true,
    accruedUnpaidVat: 18000,
    accruedUnpaidCorpTax: 12000,
    accruedUnpaidTotal: 30000,
    surplusOrShortfall: -8000,
    coverRatioPct: 73,
    status: "shortfall",
  };

  // Skipped when not Transfers mode, no saved entry, or funded
  assert.deepEqual(
    evaluateTaxPotShortfallAlert({ clientId: "c1", clientName: "Acme", taxPotAdequacy: shortfallAdequacy, isTransfersMode: false, hasSavedTaxReserveEntry: true }),
    []
  );
  assert.deepEqual(
    evaluateTaxPotShortfallAlert({ clientId: "c1", clientName: "Acme", taxPotAdequacy: shortfallAdequacy, isTransfersMode: true, hasSavedTaxReserveEntry: false }),
    []
  );
  assert.deepEqual(
    evaluateTaxPotShortfallAlert({ clientId: "c1", clientName: "Acme", taxPotAdequacy: { ...shortfallAdequacy, status: "funded", surplusOrShortfall: 500 }, isTransfersMode: true, hasSavedTaxReserveEntry: true }),
    []
  );
  // Coverage >= 80% does not raise an alert; < 80% does
  assert.deepEqual(
    evaluateTaxPotShortfallAlert({ clientId: "c1", clientName: "Acme", taxPotAdequacy: { ...shortfallAdequacy, taxReserveCash: 24000, surplusOrShortfall: -6000, coverRatioPct: 80 }, isTransfersMode: true, hasSavedTaxReserveEntry: true }),
    []
  );
  assert.deepEqual(
    evaluateTaxPotShortfallAlert({ clientId: "c1", clientName: "Acme", taxPotAdequacy: { ...shortfallAdequacy, taxReserveCash: 25500, surplusOrShortfall: -4500, coverRatioPct: 85 }, isTransfersMode: true, hasSavedTaxReserveEntry: true }),
    []
  );
  assert.equal(
    evaluateTaxPotShortfallAlert({ clientId: "c1", clientName: "Acme", taxPotAdequacy: { ...shortfallAdequacy, taxReserveCash: 23700, surplusOrShortfall: -6300, coverRatioPct: 79 }, isTransfersMode: true, hasSavedTaxReserveEntry: true }).length,
    1
  );

  const alerts = evaluateTaxPotShortfallAlert({
    clientId: "c1",
    clientName: "Acme Ltd",
    taxPotAdequacy: shortfallAdequacy,
    isTransfersMode: true,
    hasSavedTaxReserveEntry: true,
    currencySymbol: "£",
  });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].alertType, "tax_pot_shortfall");
  assert.equal(alerts[0].taxesUrl, "/pma?nav=taxes&client=Acme%20Ltd");
  assert.equal(
    getProactiveCardTitle(alerts[0], false),
    "Tax savings pot shortfall (£8,000 short as of Nov 26)"
  );
});

test("Cat162.5: CashflowView KPI card cleaned, VATView renders bottom tax savings summary, and Alert views handle tax_pot_shortfall", () => {
  const cashSrc = readModuleFamilySource(ROOT, "components/portal/CashflowView.jsx");
  assert.equal(cashSrc.includes("taxPotAdequacy"), false, "CashflowView KPI card must not reference taxPotAdequacy");
  assert.equal(cashSrc.includes("shortfall"), false, "CashflowView must not show shortfall inside KPI card");

  const vatSrc = readModuleFamilySource(ROOT, "components/VATView.jsx");
  assert.ok(vatSrc.includes("Tax transfers overview"), "VATView must render tax transfers overview heading");
  assert.ok(vatSrc.includes("Accrued unpaid tax breakdown"), "VATView must render accrued unpaid tax breakdown table");
  assert.ok(vatSrc.includes("Set aside in tax accounts"), "VATView must render set aside KPI card");
  assert.ok(vatSrc.includes("Funding status"), "VATView must render funding status KPI card");

  const adminAlerts = readModuleFamilySource(ROOT, "components/AlertSelectionView.jsx");
  const mgrAlerts = fs.readFileSync(path.join(ROOT, "components/NonAdminAlertListView.jsx"), "utf8");
  assert.ok(adminAlerts.includes('alert.alertType === "tax_pot_shortfall"'));
  assert.ok(mgrAlerts.includes('alert.alertType === "tax_pot_shortfall"'));
});
