import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";
import { CLIENT_SETTINGS_SEARCH_INDEX } from "../../config/clientSettingsSearchIndex.js";
import { PMA_SETTING_HELP } from "../../config/pmaHelpContent.js";

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { getClientSettings, saveClientSettings } = await import("../../services/clientSettingsService.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function makeFixtureAndHarness(tkiOverrides = {}) {
  const fixture = buildPureRelationalPhase9TenantFixture({
    clientName: "TaxReserveSettingsCo",
  });
  Object.assign(fixture.tables.tenant_key_info[0], {
    tax_payment_method: "Transfers",
    tracked_bank_accounts: ["Operating Main", "Business Saver", "Tax Pot"],
    bank_account_details: [
      { name: "Operating Main", id: "acc-op-1", accountRole: "operating" },
      { name: "Business Saver", id: "acc-sav-1", accountRole: "savings" },
      { name: "Tax Pot", id: "acc-tax-1", accountRole: "operating" },
    ],
    tracked_non_cash_accounts: [{ name: "Corporate Card", id: "acc-cc-1" }],
    key_info_extra: {
      trackedTaxReserveAccounts: [],
    },
    ...tkiOverrides,
  });

  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();

  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  harness.rawSheets.__failNext({
    method: "*",
    error: new Error("FATAL: Google Sheets must not be called for pure_relational client settings"),
  });
  return { fixture, ...harness };
}

test("Cat160.1: saveClientSettings persists taxReserveBankAccounts with mutual exclusion and max-6 cap (0 Sheets calls)", async () => {
  const { fixture, supabase } = makeFixtureAndHarness();

  const saveRes = await saveClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    deferMasterRecompute: true,
    settings: {
      accounting: {
        taxReserveBankAccounts: [
          "Tax Pot",
          "VAT Reserve 1",
          "Corp Tax Reserve 2",
          "=HYPERLINK(\"bad\")",
          "Reserve 5",
          "Reserve 6",
          "Overflow 7",
        ],
        taxReserveBankAccountIds: [
          "acc-tax-1",
          "acc-vat-1",
          "acc-ct-2",
          "acc-f-4",
          "acc-5",
          "acc-6",
          "acc-7",
        ],
        taxReserveBankAccountDetails: [
          { name: "Tax Pot", id: "acc-tax-1", accountRole: "tax_reserve" },
          { name: "VAT Reserve 1", id: "acc-vat-1", accountRole: "tax_reserve" },
          { name: "Corp Tax Reserve 2", id: "acc-ct-2", accountRole: "tax_reserve" },
          { name: "=HYPERLINK(\"bad\")", id: "acc-f-4", accountRole: "tax_reserve" },
          { name: "Reserve 5", id: "acc-5", accountRole: "tax_reserve" },
          { name: "Reserve 6", id: "acc-6", accountRole: "tax_reserve" },
          { name: "Overflow 7", id: "acc-7", accountRole: "tax_reserve" },
        ],
      },
    },
  });
  assert.equal(saveRes.success, true);

  const { data: savedTki } = await supabase
    .from("tenant_key_info")
    .select("tracked_bank_accounts, bank_account_details, key_info_extra")
    .eq("client_id", fixture.clientId)
    .single();

  const taxList = savedTki.key_info_extra?.trackedTaxReserveAccounts || [];
  assert.equal(taxList.length, 6, "Must enforce max 6 tax reserve accounts");
  assert.deepEqual(taxList[0], { name: "Tax Pot", id: "acc-tax-1", accountRole: "tax_reserve" });
  assert.equal(taxList.every((a) => a.accountRole === "tax_reserve"), true);
  assert.ok(
    taxList[3].name.startsWith("'="),
    "Formula-like account name must be sanitized with leading apostrophe"
  );
  assert.equal(taxList.some((a) => a.name === "Overflow 7"), false);

  // Mutual exclusion: "Tax Pot" (acc-tax-1) removed from operating/savings cash accounts
  assert.deepEqual(savedTki.tracked_bank_accounts, ["Operating Main", "Business Saver"]);
  assert.equal(savedTki.bank_account_details.length, 2);
  assert.equal(
    savedTki.bank_account_details.find((a) => a.name === "Business Saver")?.accountRole,
    "savings",
    "Must preserve savings role on remaining cash bank accounts"
  );

  // Read back via getClientSettings
  const readBack = await getClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    bypassCache: true,
  });
  assert.equal(readBack.accounting.taxReserveBankAccounts.length, 6);
  assert.equal(readBack.accounting.taxReserveBankAccounts[0], "Tax Pot");
  assert.equal(readBack.accounting.taxReserveBankAccountIds[0], "acc-tax-1");
  assert.equal(readBack.accounting.taxReserveBankAccountDetails[0].accountRole, "tax_reserve");
  assert.deepEqual(readBack.accounting.bankAccounts, ["Operating Main", "Business Saver"]);
  assert.equal(
    readBack.accounting.bankAccountDetails.find((a) => a.name === "Business Saver")?.accountRole,
    "savings"
  );
});

test("Cat160.2: saving other accounting settings preserves trackedTaxReserveAccounts and savings role", async () => {
  const { fixture, supabase } = makeFixtureAndHarness({
    key_info_extra: {
      trackedTaxReserveAccounts: [
        { name: "HMRC Tax Saver", id: "acc-hmrc-1", accountRole: "tax_reserve" },
      ],
    },
  });

  const saveRes = await saveClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    deferMasterRecompute: true,
    settings: {
      accounting: {
        toolInUse: "Xero",
        bankAccounts: ["Operating Main", "Business Saver", "HMRC Tax Saver"],
        bankAccountIds: ["acc-op-1", "acc-sav-1", "acc-hmrc-1"],
        bankAccountDetails: [
          { name: "Operating Main", id: "acc-op-1" },
          { name: "Business Saver", id: "acc-sav-1" },
          { name: "HMRC Tax Saver", id: "acc-hmrc-1" },
        ],
      },
    },
  });
  assert.equal(saveRes.success, true);

  const { data: savedTki } = await supabase
    .from("tenant_key_info")
    .select("tracked_bank_accounts, bank_account_details, key_info_extra")
    .eq("client_id", fixture.clientId)
    .single();

  // Existing tax reserve account preserved AND prevented from re-entering cash list
  assert.deepEqual(savedTki.key_info_extra?.trackedTaxReserveAccounts, [
    { name: "HMRC Tax Saver", id: "acc-hmrc-1", accountRole: "tax_reserve" },
  ]);
  assert.deepEqual(savedTki.tracked_bank_accounts, ["Operating Main", "Business Saver"]);
  assert.equal(
    savedTki.bank_account_details.find((a) => a.name === "Business Saver")?.accountRole,
    "savings"
  );
});

test("Cat160.3: Search index, help registry, and ClientSettingsView expose Tax reserve bank accounts cleanly", () => {
  const idxEntry = CLIENT_SETTINGS_SEARCH_INDEX.find(
    (item) => item.id === "setting-accounting-taxReserveBankAccounts"
  );
  assert.ok(idxEntry, "Search index must include setting-accounting-taxReserveBankAccounts");
  assert.equal(idxEntry.section, "accounting");
  assert.equal(idxEntry.adminOnly, false);

  const helpEntry = PMA_SETTING_HELP["accounting.taxReserveBankAccounts"];
  assert.ok(helpEntry, "PMA_SETTING_HELP must include accounting.taxReserveBankAccounts");
  assert.equal(helpEntry.settingId, "setting-accounting-taxReserveBankAccounts");
  assert.equal(helpEntry.adminOnly, false);

  const viewSrc = readModuleFamilySource(ROOT, "components/ClientSettingsView.jsx");
  assert.ok(
    viewSrc.includes('data-setting-id="setting-accounting-taxReserveBankAccounts"'),
    "ClientSettingsView must render tax reserve section with matching setting id"
  );
  assert.ok(
    viewSrc.includes('handleFetchBankAccounts("tax-reserve")'),
    "ClientSettingsView must support fetching accounting accounts for tax-reserve target"
  );
  assert.ok(
    viewSrc.includes("Tax reserve bank accounts"),
    "ClientSettingsView must use sentence-case heading 'Tax reserve bank accounts'"
  );
  assert.equal(
    viewSrc.includes("Tax Reserve Bank Accounts"),
    false,
    "ClientSettingsView must not use Title Case for tax reserve heading"
  );
});
