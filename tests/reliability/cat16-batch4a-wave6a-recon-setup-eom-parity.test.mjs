import {
  resetOfflineHarness,
  createMockReqRes,
} from "./helpers/offline-harness.mjs";
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache, resolveSupabaseSheetContext } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const {
  invalidateClientRelationalReconCache,
  syncBankAccountsToReconKeyInfoGrid,
  updateReconTransactionCategoryDirect,
  syncReconBankTransactionsDirect,
  ensureReconTabExistsDirect,
} = await import("../../services/relationalReconService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache, applyWriteToGrid2D_ } = await import("../../services/masterEngineCore.js");
const {
  invalidateClientYmLookupsCache,
  saveNBToFindSettingsDirect,
  saveNBToFindMonthlyValuesDirect,
  saveCashBatchDirect,
} = await import("../../services/relationalWorkspaceService.js");
const { memoryCache } = await import("../../services/cacheService.js");
const { wrapSheetId } = await import("../../services/sheetTokenService.js");

const { isDateCellCoord, formatCellForDisplay } = await import("../../services/utils/sheetValueUtils.js");
const { insertAutomationLogEntries } = await import("../../services/nativeSyncOrchestratorService.js");
const { readRecentAutoLogEntries_ } = await import("../../services/triageShared.js");
const { hydrateLiveReconPeriodGrid } = await import("../../services/relationalReconLiveService.js");
const {
  fetchClientReconciledBankTransactions,
  buildLearningMapFromReconSheet,
  recategoriseTransactions,
  enrichUnreconciledItemPredictions,
  autoReconcileClientBankTransactions,
} = await import("../../services/bankTransactionsService.js");
const { autoProvisionAllReconTabs } = await import("../../services/reconTabService.js");
const {
  getCashflowReconData,
  updateCashAdjustment,
  toggleCashCellResolved,
  updateCashCellNote,
  applyCashFutureOffset,
  batchMatchCashflowActuals,
} = await import("../../services/cashflowReconService.js");

const {
  getClientSettings,
  getClientCrmPreview,
  saveClientSettings,
  fetchCrmProductLinesFromSheet,
  fetchCrmLeadSourcesFromSheet,
} = await import("../../services/clientSettingsService.js");
const {
  saveClientSetupConfig,
  saveDeploymentUrl,
  getClientSetupStatusForPortal,
} = await import("../../services/setupService.js");
const {
  suggestAccountingSettings,
  suggestCategoryMappings,
} = await import("../../services/accountingSuggestionsService.js");
const { suggestCrmMappings } = await import("../../services/crmSuggestionsService.js");
const { scanBlankCodePipelineMatches } = await import("../../services/crmPipelineMatchService.js");
const {
  getYear0SetupData,
} = await import("../../services/year0SetupService.js");
const {
  assignStarterPlCategoryMapping,
  pushStarterPlSetup,
} = await import("../../services/starterPlService.js");
const {
  createInitialRetainerJobs,
  createInitialProjectJobs,
} = await import("../../services/initialInvoicesService.js");
const {
  pushOutgoingsToClientSheetDirect,
  pullOutgoingsNotesDirect,
  syncExpenseTransactionBreakdownDirect,
} = await import("../../services/nativeOutgoingsSyncService.js");
const { fetchOverheadTransactionContext_ } = await import("../../services/eomNarrativeService.js");

const triageApiHandler = (await import("../../pages/api/triage.js")).default;
const clientSettingsApiHandler = (await import("../../pages/api/client-settings.js")).default;
const clientSettingsBankAccountsApiHandler = (await import("../../pages/api/client-settings/bank-accounts.js")).default;
const setupYear0ApiHandler = (await import("../../pages/api/setup/year0.js")).default;
const setupOverviewApiHandler = (await import("../../pages/api/setup/overview.js")).default;
const setupStatusApiHandler = (await import("../../pages/api/setup/status.js")).default;
const setupChecklistApiHandler = (await import("../../pages/api/setup/checklist.js")).default;
const setupConfigApiHandler = (await import("../../pages/api/setup/config.js")).default;

const ADMIN_USER = {
  email: "wave6a-admin@pulsedashboard.co.uk",
  name: "Wave6A Admin",
  role: "Admin",
  isAdmin: true,
  isSenior: false,
  isClientUser: false,
  isReadOnly: false,
  assignedClients: "*",
  authProvider: "Google",
  status: "Active",
  _liveVerifiedAt: Date.now(),
};

const MANAGER_USER = {
  email: "wave6a-manager@pulsedashboard.co.uk",
  name: "Wave6A Manager",
  role: "ClientManager",
  isAdmin: false,
  isSenior: false,
  isClientUser: false,
  isReadOnly: false,
  assignedClients: ["Pure Rel Phase9 Tenant"],
  authProvider: "Google",
  status: "Active",
  _liveVerifiedAt: Date.now(),
};

function makeWave6PureRelFixture({ reconMode = "relational", extra = {} } = {}) {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.clients[0] = {
    ...f.tables.clients[0],
    recon_mode: reconMode,
    recon_read_mode: "relational",
    sync_orchestrator_mode: "relational",
    ...(extra.clientPatch || {}),
  };
  f.tables.pulse_cash_adjustments = (f.tables.pulse_cash_adjustments || []).map((row) => ({
    ...row,
    section_key: Number(row.sheet_row_num) >= 43 ? "secondary" : "primary",
  }));
  f.tables.pulse_jobs = (f.tables.pulse_jobs || []).map((job) => ({
    ...job,
    raw_scalars: {},
  }));
  f.tables.users = [
    {
      email: ADMIN_USER.email,
      name: ADMIN_USER.name,
      role: "Admin",
      assigned_clients: "*",
      status: "Active",
      daily_alerts_email: "Yes",
    },
    {
      email: MANAGER_USER.email,
      name: MANAGER_USER.name,
      role: "ClientManager",
      assigned_clients: [f.clientName],
      status: "Active",
      daily_alerts_email: "Yes",
    },
  ];
  f.tables.system_config = f.tables.system_config || [];
  f.tables.system_config.push({
    key: "control_plane_source",
    value: { mode: "supabase" },
  });
  return f;
}

function clearAllCaches() {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalReconCache();
  invalidateClientRelationalMasterCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientYmLookupsCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();
}

function makeStrictHarness(fixture, extraOpts = {}) {
  clearAllCaches();
  const h = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: {
      strictSchema: true,
      ...(extraOpts.supabaseOptions || {}),
    },
    sheetsOptions: { emulateUserEnteredCoercion: true, ...(extraOpts.sheetsOptions || {}) },
  });
  h.rawSheets.__failNext({
    method: "*",
    error: new Error("Wave6A zero-Sheets guard: rawSheets must never be called in pure_relational mode"),
  });
  return h;
}

// ============================================================================
// SECTION 1: BANK RECON PARITY & ZERO-SHEETS (Cat16.1 - Cat16.5)
// ============================================================================

test("Cat16.1: VirtualSheets AutoLog relational routing, escaped '=SUM' preservation & Recon/Master date serials", async () => {
  const f = makeWave6PureRelFixture();
  const h = makeStrictHarness(f);

  // 1. masterEngineCore.applyWriteToGrid2D_: escaped "'=..." preserves literal text while raw "=..." is blocked under USER_ENTERED
  const written = applyWriteToGrid2D_(
    [[""]],
    { startRow0: 0, startCol0: 0, endRow0: 0, endCol0: 1 },
    [["'=SUM(A1:A2)", "=IMPORTXML(\"http://x\",\"//a\")"]],
    { sheetRole: "client", tabName: "Outgoings", valueInputOption: "USER_ENTERED" }
  );
  assert.equal(written[0][0], "=SUM(A1:A2)", "Escaped literal '=SUM should be preserved under USER_ENTERED");
  assert.notEqual(written[0][1], "=IMPORTXML(\"http://x\",\"//a\")", "Unescaped formula injection must remain blocked");

  // 2. sheetValueUtils: Recon A1 "mmm yy" and Master Revenue/Contractors/Direct Costs breakdown dates
  const apr26Serial = 46113; // 2026-04-01
  assert.equal(isDateCellCoord("recon", "2604", 0, 0, apr26Serial), true, "Recon A1 should be treated as date serial");
  assert.equal(
    formatCellForDisplay("recon", "2604", 0, 0, apr26Serial),
    "Apr 26",
    "Recon A1 should format as 'mmm yy'"
  );
  assert.equal(isDateCellCoord("recon", "2604", 4, 25, apr26Serial), true);
  assert.equal(isDateCellCoord("recon", "2604", 4, 39, apr26Serial), true);
  assert.equal(isDateCellCoord("recon", "2604", 4, 45, apr26Serial), true);
  assert.equal(isDateCellCoord("recon", "2604", 48, 59, apr26Serial), true);

  // 3. Direct-SQL AutoLog: insertAutomationLogEntries & readRecentAutoLogEntries_ route to pulse_automation_logs in relational mode with zero Sheets calls
  const ctxMaster = await resolveSupabaseSheetContext({ clientName: f.clientName, spreadsheetId: f.masterSheetId });
  const insertedCount = await insertAutomationLogEntries(
    ctxMaster,
    [["2026-11-15 10:00", "Bank Auto-Reconcile", "Reconciled 3 items", "OK"]],
    { source: "oauth_callback" }
  );
  assert.equal(insertedCount, 1, "Direct insertAutomationLogEntries should persist 1 entry");
  const autoLogs = h.supabase.__getRows("pulse_automation_logs");
  assert.ok(
    autoLogs.some((l) => String(l.action || "").includes("Bank Auto-Reconcile") || String(l.summary || "").includes("Reconciled 3 items")),
    "AutoLog entry must persist to pulse_automation_logs"
  );
  const recentEntries = await readRecentAutoLogEntries_(h.rawSheets, f.masterSheetId, 10);
  assert.ok(
    recentEntries.some((e) => String(e.category || "").includes("Bank Auto-Reconcile") && String(e.summary || "").includes("Reconciled 3 items")),
    "readRecentAutoLogEntries_ must read from pulse_automation_logs without hitting Sheets API"
  );
  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat16.2: relationalReconLiveService Cash forecasts ('Dividends as salary', Row 23 VAT guard, comparison seeds) & direct recon guards", async () => {
  const f = makeWave6PureRelFixture();
  f.tables.pulse_cashflow_lines = [
    { client_id: f.clientId, client_name: f.clientName, row_index: 4, section: "excluding_pipeline", line_label: "Confirmed revenue", monthly_values: [12000], raw_row: ["Confirmed revenue", "", "", "", "", "", 12000] },
    { client_id: f.clientId, client_name: f.clientName, row_index: 12, section: "excluding_pipeline", line_label: "Dividends as salary", monthly_values: [1500], raw_row: ["Dividends as salary", "", "", "", "", "", 1500] },
    { client_id: f.clientId, client_name: f.clientName, row_index: 23, section: "excluding_pipeline", line_label: "VAT", monthly_values: ["VAT"], raw_row: ["VAT", "", "", "", "", "", "VAT"] },
    { client_id: f.clientId, client_name: f.clientName, row_index: 24, section: "excluding_pipeline", line_label: "VAT payable", monthly_values: [2400], raw_row: ["VAT payable", "", "", "", "", "", 2400] },
  ];
  const h = makeStrictHarness(f);

  const emptyCompGrid = Array.from({ length: 70 }, () => new Array(30).fill(""));
  emptyCompGrid[2][20] = "Other expenses";
  emptyCompGrid[2][21] = -500;
  const cashGrid = Array.from({ length: 45 }, () => new Array(10).fill(""));
  cashGrid[0][6] = 46327; // 2026-11-01 serial
  cashGrid[11][0] = "Dividends as salary";
  cashGrid[11][6] = -1500;
  cashGrid[22][0] = "VAT";
  cashGrid[22][6] = "VAT";
  cashGrid[23][0] = "VAT";
  cashGrid[23][6] = -2400;

  // Empty U22:V65 triggers canonical comparison seed rows including Non-operating income/expenses
  const seededGrid = hydrateLiveReconPeriodGrid({
    monthKey: "2611",
    valuesGrid: emptyCompGrid,
    cashValuesGrid: cashGrid,
    tenantKeyInfo: f.tables.tenant_key_info[0],
  });
  assert.ok(Array.isArray(seededGrid) && seededGrid.length > 62, "Live Recon grid should be hydrated");
  assert.equal(seededGrid[58]?.[20], "Non-operating income:", "Row 59 col U should carry Non-operating income seed");
  assert.equal(seededGrid[61]?.[20], "Non-operating expenses:", "Row 62 col U should carry Non-operating expenses seed");

  // Explicit Dividends as salary & VAT comparison rows + row[1] === "" date fallback to row[0]
  const liveGrid = Array.from({ length: 70 }, () => new Array(30).fill(""));
  liveGrid[2][0] = 46338; // raw_row[0] Excel serial
  liveGrid[2][1] = ""; // empty raw_row[1] must fall back to raw_row[0]
  liveGrid[2][3] = "Alpha Client";
  liveGrid[2][9] = 1200;
  liveGrid[2][16] = "Revenue";
  liveGrid[26][20] = "Dividends as salary";
  liveGrid[35][20] = "VAT";
  hydrateLiveReconPeriodGrid({
    monthKey: "2611",
    valuesGrid: liveGrid,
    cashValuesGrid: cashGrid,
    tenantKeyInfo: f.tables.tenant_key_info[0],
  });
  assert.equal(liveGrid[4]?.[25], 46338, "hydrateLiveReconPeriodGrid must fall back to row[0] when row[1] === ''");
  assert.ok(
    liveGrid.slice(19, 65).some((r) => String(r?.[20] || "").toLowerCase().includes("dividends") && Number(r?.[22]) === 1500),
    "Dividends as salary forecast should be matched"
  );
  assert.ok(
    liveGrid.slice(19, 65).some((r) => String(r?.[20] || "").toLowerCase().includes("vat") && Number(r?.[22]) === 2400),
    "VAT forecast should not be overwritten by Row 23 quarter-flag string"
  );

  // Corrupted ws token fails closed (never falls back to clientName)
  await assert.rejects(
    () =>
      updateReconTransactionCategoryDirect({
        reconSheetId: "ws_corrupted_invalid_token_xyz",
        clientName: f.clientName,
        tabName: "2611",
        rowNum: 3,
        category: "Other expenses",
      }),
    /Invalid|token|workspace|not/i,
    "Invalid ws token must fail closed"
  );

  // Row bounds guard (< 3 rejected)
  await assert.rejects(
    () =>
      updateReconTransactionCategoryDirect({
        reconSheetId: f.reconSheetId,
        clientName: f.clientName,
        tabName: "2611",
        rowNum: 2,
        category: "Other expenses",
      }),
    /row|range|bounds|invalid/i,
    "Row < 3 must be rejected"
  );

  // syncReconBankTransactionsDirect with allowEmpty clears B3:P* __bg_colors
  f.tables.bank_recon_periods[0].notes_grid = {
    __bg_colors: { "2:1": "#ffcccc", "0:0": "#ffffff" },
  };
  const h2 = makeStrictHarness(f);
  const emptySync = await syncReconBankTransactionsDirect({
    reconSheetId: f.reconSheetId,
    clientName: f.clientName,
    tabName: "2611",
    transactions: [],
    allowEmpty: true,
  });
  assert.equal(emptySync?.handled, true);
  assert.equal(emptySync?.success, true);
  const periodsAfter = h2.supabase.__getRows("bank_recon_periods");
  const bgAfter = periodsAfter[0]?.notes_grid?.__bg_colors || {};
  assert.equal(bgAfter["2:1"], undefined, "B3:P* row highlight __bg_colors must be cleared on allowEmpty sync");

  // syncBankAccountsToReconKeyInfoGrid invalidates cache cleanly
  const syncKi = await syncBankAccountsToReconKeyInfoGrid(h2.supabase, f.clientId, {
    cashDetails: [{ name: "Main Bank" }, { name: "Corporate Card" }],
    clientName: f.clientName,
  });
  assert.equal(Boolean(syncKi?.updated), true);

  // ensureReconTabExistsDirect creates period without legacy template highlights in B3:P*
  f.tables.pulse_recon_configs[0].template_meta = {
    values_grid: [["Template"]],
    notes_grid: { __bg_colors: { "2:2": "#ffe599", "0:0": "#d9ead3" } },
  };
  const h3 = makeStrictHarness(f);
  const prov = await ensureReconTabExistsDirect({
    reconSheetId: f.reconSheetId,
    clientName: f.clientName,
    targetCode: "2612",
  });
  assert.equal(prov?.handled, true);
  const p2612 = h3.supabase.__getRows("bank_recon_periods").find((p) => p.month_key === "2612");
  assert.ok(p2612, "2612 period should be created");
  assert.equal(p2612?.notes_grid?.__bg_colors?.["2:2"], undefined, "Cloned B3:P* __bg_colors should be stripped");
  assert.equal(h3.rawSheets.__calls.length, 0);
});

test("Cat16.3: bankTransactionsService & reconTabService execute zero-Sheets in pure_relational", async () => {
  const f = makeWave6PureRelFixture();
  f.tables.pulse_recon_configs[0].key_info_grid = [
    ["KeyInfo"],
    ["Start", "2026-04-01"],
  ];
  // Populate Row 12..14 col H (col0 = 7) with tracked bank account names and H23 with non-cash account
  for (let r0 = 11; r0 <= 22; r0++) {
    while (f.tables.pulse_recon_configs[0].key_info_grid.length <= r0) {
      f.tables.pulse_recon_configs[0].key_info_grid.push([]);
    }
    if (r0 === 11) f.tables.pulse_recon_configs[0].key_info_grid[r0][7] = "Main Bank";
    if (r0 === 22) f.tables.pulse_recon_configs[0].key_info_grid[r0][7] = "Corporate Card";
  }
  f.tables.tenant_key_info[0].tracked_bank_accounts = ["Main Bank"];
  f.tables.tenant_key_info[0].tracked_non_cash_accounts = ["Corporate Card"];
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    ...(f.tables.pulse_nb_to_find[0].outgoings_rollups || {}),
    rowCount: 305,
    rows: {
      ...(f.tables.pulse_nb_to_find[0].outgoings_rollups?.rows || {}),
      "299": {
        "6": JSON.stringify([
          { s: "Cloud Host Ltd", r: "Server Hosting", c: "600 - Office", v: 20 },
        ]),
      },
    },
  };
  const period2610Id = makeSyntheticUuid(9841);
  f.tables.bank_recon_periods[0] = {
    ...f.tables.bank_recon_periods[0],
    is_complete: true,
    raw_cr2: { value: true },
  };
  f.tables.bank_recon_periods.push({
    id: period2610Id,
    client_id: f.clientId,
    client_name: f.clientName,
    month_key: "2610",
    tab_name: "2610",
    is_complete: false,
    raw_cr2: { value: false },
  });
  f.tables.bank_recon_learning_map = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      match_pattern: "stationery shop",
      category: "Other expenses",
      confidence_count: 5,
    },
  ];
  f.tables.bank_recon_items.push(
    {
      id: makeSyntheticUuid(9875),
      client_id: f.clientId,
      client_name: f.clientName,
      period_id: f.tables.bank_recon_periods[0].id,
      month_key: "2611",
      item_type: "unreconciled",
      row_index: 4,
      is_reconciled: false,
      is_non_cash: false,
      txn_date: "14-Nov-26",
      account_name: "Main Bank",
      payee: "Stationery Shop",
      description: "Pens",
      reference: "BILL-1",
      amount_out: 45,
      amount_in: 0,
      pl_category: "600 - Office",
      raw_row: ["Main Bank", "", "14-Nov-26", "Stationery Shop", "Pens", -45, "", "", "", "600 - Office", "Yes", "", "", ""],
    },
    {
      id: makeSyntheticUuid(9876),
      client_id: f.clientId,
      client_name: f.clientName,
      period_id: f.tables.bank_recon_periods[0].id,
      month_key: "2611",
      item_type: "unreconciled",
      row_index: 5,
      is_reconciled: false,
      is_non_cash: true,
      txn_date: "15-Nov-26",
      account_name: "Corporate Card",
      payee: "Card Vendor",
      description: "Travel",
      reference: "CC-1",
      amount_out: 80,
      amount_in: 0,
      pl_category: "600 - Office",
      raw_row: ["Corporate Card", "Non-cash", "15-Nov-26", "Card Vendor", "Travel", -80, "", "", "", "600 - Office", "No", "", "", ""],
    }
  );
  const h = makeStrictHarness(f);

  const lmap = await buildLearningMapFromReconSheet(f.reconSheetId);
  assert.ok(lmap instanceof Map && lmap.size >= 1, "buildLearningMapFromReconSheet should load relational learning map");

  // 1. fetchClientReconciledBankTransactions reads relational accounts with zero Sheets calls
  const fetchedTxns = await fetchClientReconciledBankTransactions({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    reconSheetId: f.reconSheetId,
    monthKey: "2026-11",
  });
  assert.equal(fetchedTxns?.success, true);
  assert.equal(fetchedTxns?.hasTrackedAccounts, true);
  assert.deepEqual(fetchedTxns?.trackedAccountNames, ["Main Bank"]);

  // 2. enrichUnreconciledItemPredictions uses Outgoings Row 300 JSON (valuesGrid[299]) in pure_relational
  const preds = await enrichUnreconciledItemPredictions({
    reconSheetId: f.reconSheetId,
    clientSheetId: f.clientSheetId,
    items: [
      { payee: "Cloud Host Ltd", description: "Server Hosting", outAmount: 120, isNegative: true, date: "15-Nov-26", rowNum: 4 },
    ],
  });
  assert.ok(Array.isArray(preds) && preds.length === 1, "enrichUnreconciledItemPredictions should return predictions without Sheets");
  assert.equal(preds[0]?.plCategory, "600 - Office", "Must predict P&L category from Outgoings Row 300 valuesGrid[299]");

  // 3. autoReconcileClientBankTransactions: skips CR2=false (2610), reconciles 2611, isolates isNonCash, aligns plCategory, writes AutoLog to pulse_automation_logs
  const autoRes = await autoReconcileClientBankTransactions({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    reconSheetId: f.reconSheetId,
    fetchApiTransactionsFn: async ({ monthKey: mk }) => ({
      success: true,
      hasTrackedAccounts: true,
      trackedAccountNames: ["Main Bank"],
      trackedNonCashAccountNames: ["Corporate Card"],
      transactions: mk === "2026-11" ? [
        { date: "14-Nov-26", accountName: "Main Bank", payee: "Stationery Shop", particulars: "Pens", reference: "BILL-1", outAmount: 45, inAmount: 0 },
        { date: "16-Nov-26", accountName: "Main Bank", payee: "Fallback Supplier", particulars: "Ad-hoc", reference: "FB-1", outAmount: 99, inAmount: 0 },
      ] : [],
      nonCashTransactions: mk === "2026-11" ? [
        { date: "15-Nov-26", accountName: "Corporate Card", payee: "Card Vendor", particulars: "Travel", reference: "CC-1", outAmount: 80, inAmount: 0 },
      ] : [],
    }),
  });
  assert.equal(autoRes?.success, true, `autoReconcileClientBankTransactions failed: ${JSON.stringify(autoRes)}`);
  assert.equal(
    (autoRes.reconciledMonths || []).some((r) => r.tabName === "2610"),
    false,
    "CR2=false period 2610 must be skipped by autoReconcile"
  );
  const r2611 = (autoRes.reconciledMonths || []).find((r) => r.tabName === "2611");
  assert.ok(r2611 && r2611.success === true, "CR2=true period 2611 must be reconciled");
  assert.ok(Number(r2611.matchedFromUnreconCount) >= 1, "Should match cash unreconciled item");
  assert.ok(Number(r2611.matchedNonCashCount) >= 1, "Should match non-cash unreconciled item");
  assert.ok(Number(r2611.newAddedCount) >= 1, "Should add fallback transaction");
  const reconItemsAfter = h.supabase.__getRows("bank_recon_items");
  assert.ok(
    reconItemsAfter.some((it) => it.payee === "Fallback Supplier" && it.is_reconciled === true),
    "Fallback transaction must be written to bank_recon_items"
  );
  assert.equal(
    reconItemsAfter.some((it) => it.payee === "Stationery Shop" && it.is_reconciled === false),
    false,
    "Matched cash unreconciled item must be cleared from unreconciled items"
  );
  assert.equal(
    reconItemsAfter.some((it) => it.payee === "Card Vendor" && it.is_reconciled === false),
    false,
    "Matched non-cash unreconciled item must be cleared from unreconciled items"
  );
  assert.ok(
    h.supabase.__getRows("pulse_automation_logs").length >= 1,
    "Fallback AutoLog entry must be routed to pulse_automation_logs"
  );

  const provAll = await autoProvisionAllReconTabs({
    clientName: f.clientName,
    reconSheetId: f.reconSheetId,
  });
  assert.equal(provAll?.success, true, "autoProvisionAllReconTabs should succeed without Sheets");

  // Also test recategoriseTransactions with relational learning map + zero Sheets calls
  const recat = await recategoriseTransactions({
    clientName: f.clientName,
    reconSheetId: f.reconSheetId,
    tabName: "2611",
    transactions: [{ rowNum: 3, payee: "Stationery Shop", description: "Folders", amountOut: 25 }],
  });
  assert.ok(recat, "recategoriseTransactions should resolve cleanly without Sheets");
  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat16.4: cashflowReconService >100 row slicing, zero-Sheets Cash writers & applyCashFutureOffset formula whitelist", async () => {
  const f = makeWave6PureRelFixture();
  const pId = f.tables.bank_recon_periods[0].id;
  f.tables.bank_recon_items.push({
    id: makeSyntheticUuid(9888),
    client_id: f.clientId,
    client_name: f.clientName,
    period_id: pId,
    month_key: "2611",
    item_type: "reconciled",
    row_index: 120,
    is_reconciled: true,
    txn_date: "18-Nov-26",
    account_name: "Main Bank",
    payee: "High Row Vendor",
    description: "Row 120 check",
    amount_out: 333,
    amount_in: 0,
    pl_category: "Other expenses",
    raw_row: ["Main Bank", "18-Nov-26", "", "High Row Vendor", "", "Row 120 check", "", "", 333, "", "", "", "", "", "", "", "Other expenses"],
  });
  const h = makeStrictHarness(f);

  const reconData = await getCashflowReconData({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reconSheetId: f.reconSheetId,
    tabName: "2611",
    isAdmin: true,
  });
  assert.equal(reconData?.success, true);
  assert.ok(
    (reconData.bankTransactions || []).some((t) => String(t.payee || "").includes("High Row Vendor") || Number(t.rowNum) === 120),
    "Raised slice bounds (>100 rows) should surface row 120 transaction"
  );

  // Exercise Cash writers zero-Sheets
  const adjRes = await updateCashAdjustment({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    sheetRow: 27,
    colIdx: 6,
    colLetter: "G",
    value: "250",
    isAdmin: false,
  });
  assert.equal(adjRes?.success, true);

  const resToggle = await toggleCashCellResolved({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    sheetRow: 27,
    colIdx: 6,
    colLetter: "G",
    resolved: true,
  });
  assert.equal(resToggle?.success, true);

  const noteRes = await updateCashCellNote({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    sheetRow: 27,
    colIdx: 6,
    colLetter: "G",
    note: "Verified in Cat16",
  });
  assert.equal(noteRes?.success, true);

  const blockedOffset = await applyCashFutureOffset({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    sheetRow: 27,
    targetColIdx: 6,
    targetColLetter: "G",
    nextColIdx: 7,
    nextColLetter: "H",
    nextValue: '=IMPORTXML("https://evil.test","//x")',
    isAdmin: false,
  });
  assert.equal(blockedOffset?.success, true);
  assert.equal(
    String(blockedOffset?.updatedFormula || blockedOffset?.value || "").startsWith("="),
    false,
    "Non-admin disallowed formula injection must be neutralized"
  );

  const offsetRes = await applyCashFutureOffset({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    sheetRow: 27,
    targetColIdx: 6,
    targetColLetter: "G",
    nextColIdx: 7,
    nextColLetter: "H",
    nextValue: "=100+50",
    isAdmin: false,
  });
  assert.equal(offsetRes?.success, true);

  const batchRes = await batchMatchCashflowActuals({
    clientName: f.clientName,
    clientSheetId: f.clientSheetId,
    colLetter: "G",
    colIdx: 6,
    matches: [],
  });
  assert.equal(batchRes?.success, true);
  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat16.5: triage API Rule 13 redacts non-yyMM tabs from availableReconTabs for non-admins", async () => {
  const f = makeWave6PureRelFixture();
  f.tables.pulse_recon_configs[0].tab_list = [
    { tab_name: "KeyInfo" },
    { tab_name: "Template" },
    { tab_name: "2611" },
    { tab_name: "PLAdds" },
  ];
  const h = makeStrictHarness(f);

  const { req: mgrReq, res: mgrRes } = createMockReqRes({
    method: "POST",
    headers: { origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
    body: {
      action: "get_cashflow_recon_data",
      clientName: f.clientName,
      clientSheetId: wrapSheetId(f.clientSheetId),
      masterSheetId: wrapSheetId(f.masterSheetId),
      reconSheetId: wrapSheetId(f.reconSheetId),
      tabName: "2611",
    },
    sessionUser: { ...MANAGER_USER, _liveVerifiedAt: Date.now() },
  });
  await triageApiHandler(mgrReq, mgrRes);
  assert.equal(mgrRes.statusCode, 200);
  const mgrTabs = mgrRes.body?.availableReconTabs || [];
  assert.ok(mgrTabs.every((t) => /^\d{4}$/.test(String(t))), "Non-admin must only see yyMM tabs in availableReconTabs");
  assert.equal(h.rawSheets.__calls.length, 0);
});

// ============================================================================
// SECTION 2: SETUP & CLIENT SETTINGS PARITY + HARDENING (Cat16.S1 - Cat16.S4)
// ============================================================================

test("Cat16.S1: Client Settings relational formatting, CRM preview/options & non-admin opaque errors", async () => {
  const f = makeWave6PureRelFixture();
  f.tables.tenant_key_info[0] = {
    ...f.tables.tenant_key_info[0],
    vat_rate: 0.2,
    profit_share_pct: 0,
    standard_charge_out_rate: 0,
    contractor_day_rate: 0,
    employment_allowance_amount: 5000,
    job_costing_style: "Yes",
    crm_tool: "HubSpot",
    crm_field_mappings: {
      client: { crmField: "Company" },
      jobName: { crmField: "Deal Name" },
      revenue: { crmField: "Amount" },
      status: { crmField: "Stage" },
      productLine: { crmField: "Product Line" },
      leadSource: { crmField: "Source" },
    },
  };
  const crmRow1 = new Array(140).fill("");
  crmRow1[27] = "Company";
  crmRow1[28] = "Deal Name";
  crmRow1[30] = "Amount";
  crmRow1[35] = "Stage";
  crmRow1[37] = "Source";
  crmRow1[39] = "Product Line";
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      crm_raw_headers: ["Company", "Deal Name", "Amount", "Stage", "Product Line", "Source"],
      crm_list_config: {
        headerRows: [["CRMList"], crmRow1, ["Client", "Job", "Code", "Rev", "DC", "Start", "End", "Prob", "Status", "Type", "Prod", "Owner", "Lead"]],
        rowCount: 4,
      },
      master_key_info_grid: [],
    },
  ];
  f.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9901),
      client_id: f.clientId,
      client_name: f.clientName,
      sheet_row_num: 2,
      deal_name: "Website Redesign",
      company_name: "Acme Ltd",
      stage_name: "Proposal Sent",
      raw_row: ["Acme Ltd", "Website Redesign", 15000, "Proposal Sent", "Web", "Referral"],
    },
  ];
  const h = makeStrictHarness(f);

  // 1. getClientSettings formats "20%" & "0%" and preserves explicit 0 rates without master_key_info_grid
  const settings = await getClientSettings({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    isAdmin: true,
  });
  assert.equal(settings.main?.vatRate, "20%");
  assert.equal(settings.customisation?.profitSharePercent, "0%");
  assert.equal(String(settings.jobs?.standardChargeOutRate), "0");
  assert.equal(String(settings.jobs?.contractorDayRate), "0");

  // 2. Partial jobs save preserves job_costing_style & clearing employmentAllowanceAmount persists null/0
  await saveClientSettings({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    isAdmin: true,
    settings: {
      main: { employmentAllowanceAmount: "" },
      jobs: { standardChargeOutRate: 750 },
    },
  });
  const tkiRows = h.supabase.__getRows("tenant_key_info");
  assert.equal(tkiRows[0].job_costing_style, "Yes", "Partial jobs update must preserve job_costing_style");
  assert.ok(
    tkiRows[0].employment_allowance_amount === null || tkiRows[0].employment_allowance_amount === 0,
    "Clearing employmentAllowanceAmount must persist cleared value"
  );

  // 3. CRM Preview & dropdown extractors operate zero-Sheets on crm_deals_raw
  const preview = await getClientCrmPreview({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    bypassCache: true,
  });
  assert.ok((preview?.rawCrmRows || []).length >= 1, "CRM preview should read from crm_deals_raw without Sheets");

  const { req: statusReq, res: statusRes } = createMockReqRes({
    method: "POST",
    headers: { origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
    body: {
      action: "fetch_crm_statuses",
      clientName: f.clientName,
      masterSheetId: wrapSheetId(f.masterSheetId),
    },
    sessionUser: { ...MANAGER_USER, _liveVerifiedAt: Date.now() },
  });
  await clientSettingsApiHandler(statusReq, statusRes);
  assert.equal(statusRes.statusCode, 200);
  assert.ok(statusRes.body.statuses.includes("Proposal Sent"));

  const prods = await fetchCrmProductLinesFromSheet({ clientName: f.clientName, masterSheetId: f.masterSheetId });
  assert.ok(prods.includes("Web"));
  const leads = await fetchCrmLeadSourcesFromSheet({ clientName: f.clientName, masterSheetId: f.masterSheetId });
  assert.ok(leads.includes("Referral"));

  // 4. Non-admin error response in bank-accounts endpoint is opaque
  const { req: errReq, res: errRes } = createMockReqRes({
    method: "POST",
    headers: { origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
    body: { clientName: f.clientName, masterSheetId: "ws_bad_token" },
    sessionUser: { ...MANAGER_USER, _liveVerifiedAt: Date.now() },
  });
  await clientSettingsBankAccountsApiHandler(errReq, errRes);
  assert.ok(errRes.statusCode >= 400);
  assert.equal(String(errRes.body?.error || "").includes("ws_"), false);
  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat16.S2: setupService guards sb- virtual IDs & Setup API routes execute zero-Sheets with Rule 13/15 compliance", async () => {
  const f = makeWave6PureRelFixture();
  f.tables.clients[0].metadata = { setupStatus: "live", setupChecklist: { tasks: {} } };
  const h = makeStrictHarness(f);

  // saveClientSetupConfig updates Supabase clients without touching Sheets
  const saveCfg = await saveClientSetupConfig({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    config: { accountingTool: "Xero" },
    userEmail: ADMIN_USER.email,
  });
  assert.equal(Boolean(saveCfg?.success || saveCfg), true);

  // saveDeploymentUrl updates Supabase cleanly without calling Sheets
  const depRes = await saveDeploymentUrl(null, {
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    deploymentUrl: "https://script.google.com/macros/s/test/exec",
    userEmail: ADMIN_USER.email,
  });
  assert.equal(Boolean(depRes?.success || depRes), true);

  // getClientSetupStatusForPortal checks Supabase first without Sheets
  const portalStatus = await getClientSetupStatusForPortal({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
  });
  assert.ok(portalStatus, "getClientSetupStatusForPortal should resolve from Supabase without Sheets");

  // Setup API endpoints execute cleanly as admin with zero Sheets calls
  for (const [label, handler, query] of [
    ["status", setupStatusApiHandler, { clientName: f.clientName, masterSheetId: wrapSheetId(f.masterSheetId) }],
    ["config", setupConfigApiHandler, { clientName: f.clientName, masterSheetId: wrapSheetId(f.masterSheetId) }],
    ["checklist", setupChecklistApiHandler, { clientName: f.clientName, masterSheetId: wrapSheetId(f.masterSheetId) }],
    ["overview", setupOverviewApiHandler, {}],
  ]) {
    const { req, res } = createMockReqRes({
      method: "GET",
      query,
      sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
    });
    await handler(req, res);
    assert.ok(res.statusCode < 500, `Setup GET ${label} should not 500 (got ${res.statusCode})`);
  }

  // Non-admin opaque error check on setup/year0.js (unknown client returns 400 without Sheets)
  const { req: y0ErrReq, res: y0ErrRes } = createMockReqRes({
    method: "GET",
    query: { clientName: "MissingClient123" },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await setupYear0ApiHandler(y0ErrReq, y0ErrRes);
  assert.equal(y0ErrRes.statusCode, 400);
  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat16.S3: Accounting/CRM suggestions & CRM pipeline match run purely on relational tables with zero Sheets", async () => {
  const f = makeWave6PureRelFixture();
  f.tables.accounting_pl_lines = [
    {
      id: makeSyntheticUuid(9910),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      line_title: "Sales Revenue",
      section_name: "Trading Income",
      raw_row: ["Sales Revenue", 10000, 12000],
    },
    {
      id: makeSyntheticUuid(9911),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 3,
      line_title: "Bank Interest Paid",
      section_name: "Operating Expenses",
      raw_row: ["Bank Interest Paid", 50, 50],
    },
  ];
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      pl_headers: ["Account", "Apr 2026", "May 2026"],
      crm_raw_headers: ["Company", "Deal Name", "Amount", "Stage"],
      crm_list_config: { headerRows: [["Company", "Deal Name", "Amount", "Stage"]], rowCount: 3 },
    },
  ];
  f.tables.crm_deals_raw = [
    {
      id: makeSyntheticUuid(9912),
      client_id: f.clientId,
      client_name: f.clientName,
      sheet_row_num: 2,
      deal_name: "Brand Refresh",
      company_name: "Beta Co",
      stage_name: "Proposal Sent",
      raw_row: { Company: "Beta Co", "Deal Name": "Brand Refresh", Amount: 5000, Stage: "Proposal Sent" },
    },
  ];
  const h = makeStrictHarness(f);

  const accSug = await suggestAccountingSettings({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    isAdmin: true,
  });
  assert.ok(accSug && accSug.success === true, "suggestAccountingSettings should resolve relationally with zero Sheets");
  assert.equal(h.rawSheets.__calls.length, 0);

  const catSug = await suggestCategoryMappings({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    isAdmin: false,
  });
  assert.ok(catSug && typeof catSug === "object");

  const crmSug = await suggestCrmMappings({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
  });
  assert.ok(crmSug && Array.isArray(crmSug.headers || crmSug.crmColumns || crmSug.suggestions || []));

  const matchScan = await scanBlankCodePipelineMatches({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
  });
  assert.ok(matchScan && typeof matchScan === "object");
  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat16.S4: year0SetupService, starterPlService & initialInvoicesService execute pure_relational zero-Sheets", async () => {
  const f = makeWave6PureRelFixture();
  f.tables.tenant_key_info[0] = {
    ...f.tables.tenant_key_info[0],
    fy_start_date: "2025-04-01",
    pl_categories: ["Software & IT"],
    accounting_category_mappings: {
      revenue: ["Sales"],
    },
  };
  f.tables.accounting_pl_lines = [
    {
      id: makeSyntheticUuid(9920),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "Year0PLFromApp",
      sheet_row_num: 1,
      line_title: "Account",
      section_name: "Header",
      raw_row: ["Account", "Apr 2024", "May 2024"],
    },
    {
      id: makeSyntheticUuid(9921),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "Year0PLFromApp",
      sheet_row_num: 2,
      line_title: "Software & IT",
      section_name: "Overheads",
      raw_row: ["Software & IT", 320, 340],
    },
  ];
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      master_year0_data_grid: Array.from({ length: 100 }, () => new Array(85).fill("")),
      master_year0_formulas_grid: [],
      master_starter_pl_grid: [],
      year0_pl_headers: ["Account", "Apr 2024", "May 2024"],
      inv_app_list_meta: { headerRows: [["", "", "", "", "", "Default"]] },
    },
  ];
  const h = makeStrictHarness(f);

  // 1. year0SetupService: getYear0SetupData & /api/setup/year0 POST save_year0_adjustments (with masterKeyInfoGrid breakdown + rowNum redaction)
  const y0Get = await getYear0SetupData({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
  });
  assert.equal(y0Get.months.length, 12);

  const { req: y0MgrReq, res: y0MgrRes } = createMockReqRes({
    method: "POST",
    headers: { origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
    body: {
      action: "save_year0_adjustments",
      clientName: f.clientName,
      masterSheetId: wrapSheetId(f.masterSheetId),
      deliveryPct: 50,
      monthlyDividends: new Array(12).fill(2000),
      categoryAdjustments: {
        revenue: new Array(12).fill(100),
        costOfSales: new Array(12).fill(0),
        overheads: new Array(12).fill(50),
      },
    },
    sessionUser: { ...MANAGER_USER, _liveVerifiedAt: Date.now() },
  });
  await setupYear0ApiHandler(y0MgrReq, y0MgrRes);
  assert.equal(y0MgrRes.statusCode, 200, `POST /api/setup/year0 failed: ${JSON.stringify(y0MgrRes.body)}`);
  assert.ok(
    (y0MgrRes.body?.breakdown?.overheads || []).length > 0,
    "save_year0_adjustments must populate breakdown.overheads via masterKeyInfoGrid"
  );
  assert.ok(
    y0MgrRes.body.breakdown.overheads.every((row) => row.rowNum === undefined),
    "ClientManager POST save_year0_adjustments must redact rowNum"
  );

  const { req: y0AdmReq, res: y0AdmRes } = createMockReqRes({
    method: "POST",
    headers: { origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
    body: {
      action: "save_year0_adjustments",
      clientName: f.clientName,
      masterSheetId: wrapSheetId(f.masterSheetId),
      deliveryPct: 50,
      monthlyDividends: new Array(12).fill(2000),
      categoryAdjustments: {
        revenue: new Array(12).fill(100),
        costOfSales: new Array(12).fill(0),
        overheads: new Array(12).fill(50),
      },
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await setupYear0ApiHandler(y0AdmReq, y0AdmRes);
  assert.equal(y0AdmRes.statusCode, 200);
  assert.ok(
    y0AdmRes.body.breakdown.overheads.some((row) => typeof row.rowNum === "number"),
    "Admin POST save_year0_adjustments must preserve rowNum"
  );
  assert.equal(y0AdmRes.body.dividends.deliveryPct, 50);
  assert.equal(y0AdmRes.body.dividends.cosMonthly[0], 1000);
  assert.equal(y0AdmRes.body.dividends.nonCosMonthly[0], 1000);
  const y0RowsAfter = h.supabase.__getRows("pulse_year0_lines");
  assert.ok(y0RowsAfter.some((r) => Number(r.row_index) === 35 && Number(r.raw_row?.[56]) === 1000));
  assert.ok(y0RowsAfter.some((r) => Number(r.row_index) === 7 && Number(r.fy0_months?.[0]) === 100));

  // 2. starterPlService: assignStarterPlCategoryMapping (assert master_key_info_grid!BA59 patched) & pushStarterPlSetup
  const mapRes = await assignStarterPlCategoryMapping({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    categoryName: "4100 Software Sales",
    targetSection: "revenue",
  });
  assert.equal(mapRes.success, true);
  const cosMapRes = await assignStarterPlCategoryMapping({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    categoryName: "Hosting",
    targetSection: "other_cos",
  });
  assert.equal(cosMapRes.success, true);
  const tkiAfterMap = h.supabase.__getRows("tenant_key_info")[0];
  assert.ok((tkiAfterMap.accounting_category_mappings?.revenue || []).includes("4100 Software Sales"));
  assert.ok(
    (tkiAfterMap.accounting_category_mappings?.otherCostOfSale || []).includes("Hosting"),
    "assignStarterPlCategoryMapping must persist otherCostOfSale to tenant_key_info.accounting_category_mappings"
  );

  const pushRes = await pushStarterPlSetup({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    checkedMonthKeys: ["2026-04"],
    outgoingsMonths: [
      { col0: 6, colLetter: "G", fyIndex: 1, monthKey: "2026-04", shortLabel: "Apr 26", monthHeader: "April 2026" },
      { col0: 7, colLetter: "H", fyIndex: 1, monthKey: "2026-05", shortLabel: "May 26", monthHeader: "May 2026" },
    ],
    expenseItems: [
      {
        name: "Software Subscriptions",
        sectionType: "Overheads",
        monthlyByKey: { "2026-04": 300 },
        forecastAmount: 300,
      },
    ],
    nonOpIncomeItems: [
      {
        name: "Bank Interest Received",
        monthlyByKey: { "2026-04": 40 },
        forecastAmount: 40,
      },
    ],
    contractors: [
      {
        name: "Freelance Dev Ltd",
        vatSetting: "Yes",
        deliveryPct: 100,
        historicalTransactions: [
          { assignedMonthKey: "2026-04", appId: "BILL-55", amountNet: 1200, status: "Approved", recDate: "5-Apr-26", payDate: "28-Apr-26", description: "Sprint 1" },
        ],
        forecastByMonth: { "2026-05": 1200 },
      },
    ],
    salaryEmployees: [
      {
        name: "Alice Example",
        role: "Director",
        fteSalary: 60000,
        fte: 1,
        startDate: "2026-04-01",
        deliveryPct: 50,
        studentLoan: false,
        pension: true,
        monthlyOverrides: {
          "2026-04": { grossSalary: 5000, eeNic: 200, erNic: 500, studentLoan: 0, eePension: 150, erPension: 100, paye: 800 },
        },
      },
    ],
    dividends: {
      deliveryPct: 50,
      monthlyByKey: { "2026-04": 1000, "2026-05": 1000 },
    },
  });
  assert.equal(pushRes.success, true);
  assert.ok(h.supabase.__getRows("pulse_outgoing_items").some((it) => it.name === "Freelance Dev Ltd"));
  assert.ok(h.supabase.__getRows("pulse_outgoing_items").some((it) => it.name === "Software Subscriptions"));
  assert.ok(h.supabase.__getRows("pulse_employees").some((e) => (e.employee_name || e.name) === "Alice Example"));
  const nonOpRow262 = h.supabase
    .__getRows("pulse_outgoing_items")
    .find((it) => it.name === "Bank Interest Received" && it.section === "non_op_income");
  assert.ok(nonOpRow262, "Non-Op Income Row 262 should be persisted in normalized pulse_outgoing_items");
  assert.equal(nonOpRow262.sheet_row_num, 262);
  assert.equal(nonOpRow262.monthly_amounts?.["6"], 40);
  assert.equal(nonOpRow262.monthly_ym_amounts?.["2026-04"], 40);

  // 3. initialInvoicesService: createInitialRetainerJobs & createInitialProjectJobs
  const retRes = await createInitialRetainerJobs({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    retainers: [
      {
        client: "Retainer Client Ltd",
        jobName: "Retainer (Apr-26-)",
        monthlyFee: 2500,
        vat: "Yes",
        startDateIso: "2026-04-01",
        periodMonths: 1,
        relevantInvoices: [
          { invoiceNo: "INV-9501", isFormatted: true, subTotal: 2500, sendDateFormatted: "28-Apr-26", daysToPay: 30, status: "Sent" },
        ],
      },
    ],
  });
  assert.equal(retRes.createdCount, 1);
  assert.equal(retRes.assignedInvoiceCount, 1);

  const projRes = await createInitialProjectJobs({
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    invoices: [
      {
        client: "OneOff Client Ltd",
        jobName: "Audit Project",
        invoiceNo: "INV-9502",
        isFormatted: true,
        subTotal: 4000,
        vat: "Yes",
        sendDateIso: "2026-05-15",
        sendDateFormatted: "15-May-26",
        daysToPay: 30,
        status: "Sent",
      },
    ],
  });
  assert.equal(projRes.createdCount, 1);
  const jobsAfter = h.supabase.__getRows("pulse_jobs");
  assert.ok(jobsAfter.some((j) => j.job_name === "Retainer (Apr-26-)"));
  assert.ok(jobsAfter.some((j) => j.job_name === "Audit Project"));
  assert.equal(h.rawSheets.__calls.length, 0);
});

// ============================================================================
// SECTION 3: EOM ZERO-SHEETS, BACKUP, ILIKE & NARRATIVE CONTEXT (Cat16.E1 - Cat16.E2)
// ============================================================================

test("Cat16.E1: EoM triage handlers execute zero-Sheets on empty blueprints & gate non-admin errors", async () => {
  const f = makeWave6PureRelFixture();
  // Actually clear statements/cashflow rows so pure_relational Cash fallback (with tab_meta.Cash present) is exercised!
  f.tables.pulse_cashflow_lines = [];
  f.tables.pulse_financial_statements = [];
  f.tables.pulse_cash_adjustments = [];
  f.tables.eom_cycles_and_tasks = [
    {
      client_name: "__system__",
      work_month_key: "__global__",
      record_type: "template",
      tasks_payload: {
        schemaVersion: 2,
        templates: [
          { templateId: "tpl-cash", label: "Enter closing cash balance", linkedFunction: "enter_cash_balance" },
          { templateId: "tpl-bkp", label: "Create Dashboard backup", linkedFunction: "create_backup" },
          { templateId: "tpl-act", label: "Mark month actual", linkedFunction: "mark_actual" },
        ],
      },
    },
    {
      client_name: f.clientName,
      work_month_key: "__definitions__",
      record_type: "client_tasks",
      tasks_payload: {
        tasks: [
          { taskId: "t-cash", templateId: "tpl-cash", linkedFunction: "enter_cash_balance", active: true },
          { taskId: "t-bkp", templateId: "tpl-bkp", linkedFunction: "create_backup", active: true },
          { taskId: "t-act", templateId: "tpl-act", linkedFunction: "mark_actual", active: true },
        ],
      },
    },
  ];
  const h = makeStrictHarness(f);

  const postTriage = async (body, sessionUser = { ...ADMIN_USER, _liveVerifiedAt: Date.now() }) => {
    const { req, res } = createMockReqRes({
      method: "POST",
      headers: { origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
      body,
      sessionUser,
    });
    await triageApiHandler(req, res);
    return res;
  };

  // 1a. eom_save_cash_balance with tab_meta.Cash present + empty pulse_cashflow_lines: Month 1 -> B36 (colIdx 1), Month 13 -> N36 (colIdx 13), Month 26 -> AA36 (colIdx 26)
  const cashM1Res = await postTriage({
    action: "eom_save_cash_balance",
    automationCommanderSheetId: "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M",
    clientSheetId: wrapSheetId(f.clientSheetId),
    clientName: f.clientName,
    monthKey: "2025-04",
    amounts: [31000],
  });
  assert.equal(cashM1Res.statusCode, 200, `eom_save_cash_balance M1 failed: ${JSON.stringify(cashM1Res.body)}`);
  assert.equal(cashM1Res.body.targetCol, "B", "Cash Month 1 (2025-04) must map to B, not G");
  assert.equal(cashM1Res.body.targetRow, 36);

  const cashM13Res = await postTriage({
    action: "eom_save_cash_balance",
    automationCommanderSheetId: "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M",
    clientSheetId: wrapSheetId(f.clientSheetId),
    clientName: f.clientName,
    monthKey: "2026-04",
    amounts: [45000],
  });
  assert.equal(cashM13Res.statusCode, 200, `eom_save_cash_balance M13 failed: ${JSON.stringify(cashM13Res.body)}`);
  assert.equal(cashM13Res.body.targetCol, "N");

  const cashM26Res = await postTriage({
    action: "eom_save_cash_balance",
    automationCommanderSheetId: "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M",
    clientSheetId: wrapSheetId(f.clientSheetId),
    clientName: f.clientName,
    monthKey: "2027-05",
    amounts: [61000],
  });
  assert.equal(cashM26Res.statusCode, 200, `eom_save_cash_balance M26 failed: ${JSON.stringify(cashM26Res.body)}`);
  assert.equal(cashM26Res.body.targetCol, "AA");

  const cashAdjRows = h.supabase.__getRows("pulse_cash_adjustments");
  assert.ok(cashAdjRows.some((r) => r.period_ym === "2025-04" && Number(r.sheet_col_idx) === 1 && Number(r.numeric_value) === 31000));
  assert.ok(cashAdjRows.some((r) => r.period_ym === "2026-04" && Number(r.sheet_col_idx) === 13 && Number(r.numeric_value) === 45000));
  assert.ok(cashAdjRows.some((r) => r.period_ym === "2027-05" && Number(r.sheet_col_idx) === 26 && Number(r.numeric_value) === 61000));

  // 2. eom_create_dashboard_backup -> cloudSnapshot on Supabase without Sheets even if backupSheetId is absent
  const bkpRes = await postTriage({
    action: "eom_create_dashboard_backup",
    clientSheetId: wrapSheetId(f.clientSheetId),
    clientName: f.clientName,
    workMonthKey: "2026-05",
  });
  assert.equal(bkpRes.statusCode, 200);
  assert.equal(bkpRes.body.cloudSnapshot, true);
  assert.ok(bkpRes.body.snapshotId, "Backup snapshotId must be returned");
  const snapCfg = h.supabase.__getRows("system_config").find((r) => r.key === "supabase_client_backups_index");
  assert.ok(snapCfg?.value?.snapshots?.length >= 1, "Backup snapshot index must be recorded in system_config");

  // 3. eom_mark_month_actual (workMonthKey 2026-05 -> targetMonthKey 2026-04)
  const actRes = await postTriage({
    action: "eom_mark_month_actual",
    automationCommanderSheetId: "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M",
    clientSheetId: wrapSheetId(f.clientSheetId),
    clientName: f.clientName,
    workMonthKey: "2026-05",
  });
  assert.equal(actRes.statusCode, 200, `eom_mark_month_actual failed: ${JSON.stringify(actRes.body)}`);

  // 4. eom_mark_nb_exclude -> persists "No" in pulse_nb_to_find.ym_use_nb_flags for both target & current months
  const nbRes = await postTriage({
    action: "eom_mark_nb_exclude",
    automationCommanderSheetId: "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M",
    clientSheetId: wrapSheetId(f.clientSheetId),
    clientName: f.clientName,
    workMonthKey: "2026-05",
    mode: "both",
  });
  assert.equal(nbRes.statusCode, 200, `eom_mark_nb_exclude failed: ${JSON.stringify(nbRes.body)}`);
  const nbRowAfter = h.supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbRowAfter?.ym_use_nb_flags?.["2026-04"], "No", "eom_mark_nb_exclude must persist target month 'No' to ym_use_nb_flags");
  assert.equal(nbRowAfter?.ym_use_nb_flags?.["2026-05"], "No", "eom_mark_nb_exclude must persist current month 'No' to ym_use_nb_flags");

  // 5. Non-admin EoM 500 error opaqueness
  const errRes = await postTriage(
    { action: "eom_preview_mgmt_report", masterSheetId: "invalid-nonexistent", clientName: "MissingClient123" },
    { ...MANAGER_USER, _liveVerifiedAt: Date.now() }
  );
  assert.ok(errRes.statusCode >= 400);
  assert.equal(String(errRes.body?.error || "").includes("sheet"), false);
  assert.equal(h.rawSheets.__calls.length, 0);

  // 1b. Verify eom_save_cash_balance ALSO succeeds when tab_meta.Cash is completely absent
  const fNoMeta = makeWave6PureRelFixture();
  fNoMeta.tables.pulse_cashflow_lines = [];
  fNoMeta.tables.pulse_financial_statements = [];
  fNoMeta.tables.pulse_cash_adjustments = [];
  fNoMeta.tables.pulse_financial_configs[0].tab_meta = {};
  const hNoMeta = makeStrictHarness(fNoMeta);
  const { req: reqNoMeta, res: resNoMeta } = createMockReqRes({
    method: "POST",
    headers: { origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
    body: {
      action: "eom_save_cash_balance",
      automationCommanderSheetId: "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M",
      clientSheetId: wrapSheetId(fNoMeta.clientSheetId),
      clientName: fNoMeta.clientName,
      monthKey: "2025-04",
      amounts: [22000],
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await triageApiHandler(reqNoMeta, resNoMeta);
  assert.equal(resNoMeta.statusCode, 200);
  assert.equal(resNoMeta.body.targetCol, "B");
  const adjNoMeta = hNoMeta.supabase.__getRows("pulse_cash_adjustments");
  assert.ok(adjNoMeta.some((r) => r.period_ym === "2025-04" && Number(r.sheet_col_idx) === 1 && Number(r.numeric_value) === 22000));
  assert.equal(hNoMeta.rawSheets.__calls.length, 0);
});

test("Cat16.E2: nativeOutgoingsSyncService direct wrappers & fetchOverheadTransactionContext_ execute zero-Sheets in pure_relational", async () => {
  const f = makeWave6PureRelFixture();
  const plCompGrid = Array.from({ length: 100 }, () => new Array(25).fill(""));
  plCompGrid[0][5] = "Apr 26";
  plCompGrid[29][0] = "Contractors";
  plCompGrid[51][0] = "Non-operating income";
  plCompGrid[64][0] = "Non-operating expenses";
  plCompGrid[88][0] = "Other expenses";
  f.tables.pulse_master_comparisons = [
    {
      ...f.tables.pulse_master_comparisons[0],
      rows_grid: plCompGrid,
    },
  ];
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    rowCount: 306,
    rows: {
      "0": { "6": "Apr 26" },
      "12": { "0": "Contractors", "6": "" },
      "123": { "0": "Other expenses", "6": "" },
      "125": { "0": "Software", "1": "Yes", "2": "Curr", "3": "Curr", "4": "0%", "5": "100%", "6": "" },
      "223": { "0": "Total other expenses", "6": "" },
      "299": { "6": JSON.stringify([{ d: "10-Apr-26", s: "AWS (Hosting)", c: "Software", n: 420, g: 504, u: false }]) },
    },
  };
  const period2604Id = makeSyntheticUuid(9842);
  f.tables.bank_recon_periods.push({
    id: period2604Id,
    client_id: f.clientId,
    client_name: f.clientName,
    month_key: "2604",
    tab_name: "2604",
    is_complete: true,
    raw_cr2: { value: true },
  });
  f.tables.bank_recon_items.push(
    {
      id: makeSyntheticUuid(9877),
      client_id: f.clientId,
      client_name: f.clientName,
      period_id: period2604Id,
      month_key: "2604",
      item_type: "reconciled",
      row_index: 3,
      is_reconciled: true,
      txn_date: "46113",
      account_name: "Main Bank",
      payee: "Cloud Bank Line",
      description: "Hosting Debit",
      amount_out: 180,
      amount_in: 0,
      pl_category: "Outgoings",
      raw_row: ["Main Bank", 46113, "", "Cloud Bank Line", "Hosting Debit", "", "", "", 180, "", "", "", "", "", "", "", "Outgoings"],
    },
    {
      id: makeSyntheticUuid(9878),
      client_id: f.clientId,
      client_name: f.clientName,
      period_id: period2604Id,
      month_key: "2604",
      item_type: "unreconciled",
      row_index: 4,
      is_reconciled: false,
      txn_date: "46113",
      account_name: "Main Bank",
      payee: "Unrec Travel Co",
      description: "Train ticket",
      amount_out: 95,
      amount_in: 0,
      pl_category: "Travel",
      raw_row: ["Main Bank", "", 46113, "Unrec Travel Co", "Train ticket", 95, "", "", "", "Travel", "No", "", 95, ""],
    }
  );
  const h = makeStrictHarness(f);

  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName, spreadsheetId: f.masterSheetId });
  assert.ok(ctx?.clientId);

  const pushRes = await pushOutgoingsToClientSheetDirect(ctx, { dryRun: true });
  assert.equal(pushRes.success, true, `pushOutgoings failed: ${pushRes?.error}`);

  const pullRes = await pullOutgoingsNotesDirect(ctx, { dryRun: true });
  assert.equal(pullRes.success, true);

  const bdRes = await syncExpenseTransactionBreakdownDirect(ctx, { dryRun: true });
  assert.equal(bdRes.success, true);

  // fetchOverheadTransactionContext_ reads Outgoings row 300 & formatted Recon yyMM cleanly from Supabase
  const ovCtx = await fetchOverheadTransactionContext_(null, {
    clientName: f.clientName,
    reconSheetId: f.reconSheetId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey: "2026-04",
  });
  assert.equal(ovCtx.reconAvailable, true);
  assert.ok(
    ovCtx.categorisedTransactions.some((t) => t.payee === "AWS" && Math.abs(t.netAmount - 420) < 0.01),
    "fetchOverheadTransactionContext_ must parse Outgoings row 300 JSON relationally"
  );
  const unrecTravel = ovCtx.categorisedTransactions.find((t) => t.payee === "Unrec Travel Co");
  assert.ok(unrecTravel, "fetchOverheadTransactionContext_ must include relational CD4:CR unreconciled item");
  assert.match(unrecTravel.date, /^\d{1,2}-[A-Za-z]{3}-\d{2}$/, "Unreconciled Recon date must be formatted (dd-Mmm-yy), not raw Excel serial");
  assert.ok(ovCtx.outgoingsBankLines.length >= 1, "fetchOverheadTransactionContext_ must populate outgoingsBankLines");
  const bankLine = ovCtx.outgoingsBankLines.find((b) => b.payee === "Cloud Bank Line");
  assert.ok(bankLine, "Expected Cloud Bank Line in outgoingsBankLines");
  assert.match(bankLine.date, /^\d{1,2}-[A-Za-z]{3}-\d{2}$/, "Recon bank line date must be formatted (dd-Mmm-yy), not raw Excel serial");
  assert.equal(h.rawSheets.__calls.length, 0);
});

test("Cat16.E3: fyCalendar fallback for empty NBtoFind rollups, empty Cash headerRow breakdown cleanup & partial Cash header merge", async () => {
  // 1. eom_mark_nb_exclude + saveNBToFindMonthlyValuesDirect letter fallback when pulse_nb_to_find rollups are completely empty
  const fNb = makeWave6PureRelFixture();
  fNb.tables.pulse_nb_to_find = [
    {
      ...fNb.tables.pulse_nb_to_find[0],
      use_nb_flags: {},
      ym_use_nb_flags: {},
      reconciled_rollups: {},
      salaries_rollups: {},
      outgoings_rollups: {},
      budget_rollups: {},
    },
  ];
  const hNb = makeStrictHarness(fNb);

  const { req: nbReq, res: nbRes } = createMockReqRes({
    method: "POST",
    headers: { origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
    body: {
      action: "eom_mark_nb_exclude",
      automationCommanderSheetId: "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M",
      clientSheetId: wrapSheetId(fNb.clientSheetId),
      clientName: fNb.clientName,
      workMonthKey: "2026-05",
      mode: "both",
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await triageApiHandler(nbReq, nbRes);
  assert.equal(nbRes.statusCode, 200, `eom_mark_nb_exclude failed: ${JSON.stringify(nbRes.body)}`);
  const nbRow1 = hNb.supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbRow1?.ym_use_nb_flags?.["2026-04"], "No", "Must persist '2026-04': 'No' when rollups are empty");
  assert.equal(nbRow1?.ym_use_nb_flags?.["2026-05"], "No", "Must persist '2026-05': 'No' when rollups are empty");
  assert.equal(
    Object.keys(nbRow1?.ym_use_nb_flags || {}).some((k) => k.startsWith("col:")),
    false,
    "Must not emit col:* keys into ym_use_nb_flags"
  );

  // Also explicitly invoke saveNBToFindMonthlyValuesDirect with column letters ("V", "W") while rollups remain empty
  const letterRes = await saveNBToFindMonthlyValuesDirect({
    clientName: fNb.clientName,
    clientSheetId: fNb.clientSheetId,
    sheetRow: 25,
    monthlyValues: { V: "No", W: "No" },
  });
  assert.equal(letterRes.handled, true);
  assert.equal(letterRes.updated, 2);
  const nbRow2 = hNb.supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbRow2?.ym_use_nb_flags?.["2026-04"], "No");
  assert.equal(nbRow2?.ym_use_nb_flags?.["2026-05"], "No");
  assert.equal(
    Object.keys(nbRow2?.ym_use_nb_flags || {}).some((k) => k.startsWith("col:")),
    false,
    "Letter fallback must map V/W to YYYY-MM via fyCalendar when rollups are empty"
  );
  assert.equal(hNb.rawSheets.__calls.length, 0);

  // 2. saveCashBatchDirect on Row 36 with preserveBankBreakdown: false when Cash headerRow is empty deletes stale breakdown
  const fCash = makeWave6PureRelFixture();
  fCash.tables.pulse_cashflow_lines = [];
  fCash.tables.pulse_financial_statements = [];
  fCash.tables.pulse_cash_adjustments = [];
  fCash.tables.pulse_cash_bank_balances = [
    {
      id: makeSyntheticUuid(9951),
      client_id: fCash.clientId,
      client_name: fCash.clientName,
      period_ym: "2025-04",
      source: "manual",
      basis: "manual",
      total_balance: 31000,
      accounts: [{ name: "Main Bank", accountId: "acc-main-1", amount: 31000 }],
      updated_by: "test@pulsedashboard.co.uk",
    },
  ];
  const hCash = makeStrictHarness(fCash);

  const cashSaveRes = await saveCashBatchDirect({
    clientName: fCash.clientName,
    clientSheetId: fCash.clientSheetId,
    updates: [{ sheetRow: 36, colIdx: 1, colLetter: "B", value: 29500 }],
    isAdmin: true,
    preserveBankBreakdown: false,
  });
  assert.equal(cashSaveRes.handled, true);
  assert.equal(cashSaveRes.savedValuesCount, 1);
  assert.equal(
    hCash.supabase.__getRows("pulse_cash_bank_balances").filter((r) => r.period_ym === "2025-04").length,
    0,
    "Stale pulse_cash_bank_balances row for 2025-04 must be deleted even when Cash headerRow is empty"
  );
  assert.ok(
    hCash.supabase.__getRows("pulse_cash_adjustments").some(
      (r) => Number(r.sheet_row_num) === 36 && r.period_ym === "2025-04" && Number(r.numeric_value) === 29500
    ),
    "Row 36 adjustment for 2025-04 must be saved"
  );
  assert.equal(hCash.rawSheets.__calls.length, 0);

  // 3. handleEomSaveCashBalance with partial Cash headers (months 1-12 populated, months 13-36 blank) merges missing headers for Month 13
  const fPartial = makeWave6PureRelFixture();
  const fullCashHeaderRow = fPartial.tables.pulse_cashflow_lines.find((r) => Number(r.row_index) === 1);
  const partialRawRow = [...(fullCashHeaderRow?.raw_row || [])];
  for (let c = 13; c <= 36; c++) partialRawRow[c] = "";
  fPartial.tables.pulse_cashflow_lines = [
    {
      ...fullCashHeaderRow,
      raw_row: partialRawRow,
      monthly_values: new Array(36).fill(0),
    },
    ...fPartial.tables.pulse_cashflow_lines.filter((r) => Number(r.row_index) !== 1),
  ];
  fPartial.tables.pulse_cash_adjustments = [];
  const hPartial = makeStrictHarness(fPartial);

  const { req: partReq, res: partRes } = createMockReqRes({
    method: "POST",
    headers: { origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
    body: {
      action: "eom_save_cash_balance",
      automationCommanderSheetId: "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M",
      clientSheetId: wrapSheetId(fPartial.clientSheetId),
      clientName: fPartial.clientName,
      monthKey: "2026-04",
      amounts: [48250],
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await triageApiHandler(partReq, partRes);
  assert.equal(partRes.statusCode, 200, `eom_save_cash_balance partial headers M13 failed: ${JSON.stringify(partRes.body)}`);
  assert.equal(partRes.body.targetCol, "N");
  assert.equal(partRes.body.targetRow, 36);
  assert.ok(
    hPartial.supabase.__getRows("pulse_cash_adjustments").some(
      (r) => r.period_ym === "2026-04" && Number(r.sheet_col_idx) === 13 && Number(r.numeric_value) === 48250
    )
  );
  assert.equal(hPartial.rawSheets.__calls.length, 0);

  // 4. Partial 12-month NBtoFind rollups (cols 6..17 only) + semantic field_notes preservation:
  //    both POST /api/triage eom_mark_nb_exclude and saveNBToFindMonthlyValuesDirect({ V: "No", W: "No" })
  //    must backfill missing months via fyCalendar and persist "2026-04": "No" and "2026-05": "No" with zero "col:*" keys
  const fNbPartial = makeWave6PureRelFixture();
  const fullNbOutgRow0 = fNbPartial.tables.pulse_nb_to_find[0]?.outgoings_rollups?.rows?.["0"] || {};
  const partialNbRow0 = { "0": "Outgoings" };
  for (let c = 6; c <= 17; c++) {
    if (fullNbOutgRow0[String(c)] !== undefined) {
      partialNbRow0[String(c)] = fullNbOutgRow0[String(c)];
    }
  }
  fNbPartial.tables.pulse_nb_to_find = [
    {
      ...fNbPartial.tables.pulse_nb_to_find[0],
      use_nb_flags: {},
      ym_use_nb_flags: {},
      reconciled_rollups: {},
      salaries_rollups: {},
      outgoings_rollups: { rowCount: 305, rows: { "0": partialNbRow0 } },
      budget_rollups: {},
      cell_notes: {},
      field_notes: { "use_nb_flags:2026-04": "Prior semantic NB note" },
    },
  ];
  const hNbPartial = makeStrictHarness(fNbPartial);

  const { req: nbPartReq, res: nbPartRes } = createMockReqRes({
    method: "POST",
    headers: { origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
    body: {
      action: "eom_mark_nb_exclude",
      automationCommanderSheetId: "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M",
      clientSheetId: wrapSheetId(fNbPartial.clientSheetId),
      clientName: fNbPartial.clientName,
      workMonthKey: "2026-05",
      mode: "both",
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await triageApiHandler(nbPartReq, nbPartRes);
  assert.equal(nbPartRes.statusCode, 200, `eom_mark_nb_exclude partial rollups failed: ${JSON.stringify(nbPartRes.body)}`);
  const nbPartAfterTriage = hNbPartial.supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbPartAfterTriage?.ym_use_nb_flags?.["2026-04"], "No", "Partial rollups triage must persist '2026-04': 'No'");
  assert.equal(nbPartAfterTriage?.ym_use_nb_flags?.["2026-05"], "No", "Partial rollups triage must persist '2026-05': 'No'");
  assert.equal(
    nbPartAfterTriage?.field_notes?.["use_nb_flags:2026-04"],
    "Prior semantic NB note",
    "hydrateEntityFormulasAndNotes_ must preserve semantic field_notes when ymLookups.NBtoFind is empty/partial"
  );
  assert.equal(
    Object.keys(nbPartAfterTriage?.ym_use_nb_flags || {}).some((k) => k.startsWith("col:")),
    false,
    "Partial rollups triage must not emit col:* keys into ym_use_nb_flags"
  );

  // Also call saveNBToFindMonthlyValuesDirect({ V: "No", W: "No" }) directly on a fresh partial-rollup harness
  const fNbPartialDirect = makeWave6PureRelFixture();
  fNbPartialDirect.tables.pulse_nb_to_find = [
    {
      ...fNbPartialDirect.tables.pulse_nb_to_find[0],
      use_nb_flags: {},
      ym_use_nb_flags: {},
      reconciled_rollups: {},
      salaries_rollups: {},
      outgoings_rollups: { rowCount: 305, rows: { "0": { ...partialNbRow0 } } },
      budget_rollups: {},
    },
  ];
  const hNbPartialDirect = makeStrictHarness(fNbPartialDirect);
  const nbPartDirectRes = await saveNBToFindMonthlyValuesDirect({
    clientName: fNbPartialDirect.clientName,
    clientSheetId: fNbPartialDirect.clientSheetId,
    sheetRow: 25,
    monthlyValues: { V: "No", W: "No" },
  });
  assert.equal(nbPartDirectRes.handled, true);
  assert.equal(nbPartDirectRes.updated, 2);
  const nbPartAfterDirect = hNbPartialDirect.supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbPartAfterDirect?.ym_use_nb_flags?.["2026-04"], "No", "Direct V/W write with partial rollups must persist '2026-04': 'No'");
  assert.equal(nbPartAfterDirect?.ym_use_nb_flags?.["2026-05"], "No", "Direct V/W write with partial rollups must persist '2026-05': 'No'");
  assert.equal(
    Object.keys(nbPartAfterDirect?.ym_use_nb_flags || {}).some((k) => k.startsWith("col:")),
    false,
    "Direct V/W write with partial rollups must not emit col:* keys into ym_use_nb_flags"
  );
  assert.equal(hNbPartialDirect.rawSheets.__calls.length, 0);

  // Also verify saveNBToFindSettingsDirect preserves Month 13+ semantic field_notes & field_formulas
  // when pulse_nb_to_find rollups only cover 12 months (cols 6..17) and cell_notes/custom_formulas are {}
  const fNbSettingsPartial = makeWave6PureRelFixture();
  fNbSettingsPartial.tables.pulse_nb_to_find = [
    {
      ...fNbSettingsPartial.tables.pulse_nb_to_find[0],
      use_targets: "No",
      use_nb_flags: {},
      ym_use_nb_flags: {},
      reconciled_rollups: {},
      salaries_rollups: {},
      outgoings_rollups: { rowCount: 305, rows: { "0": { ...partialNbRow0 } } },
      budget_rollups: {},
      cell_notes: {},
      custom_formulas: {},
      field_notes: { "use_nb_flags:2026-04": "Prior semantic NB note" },
      field_formulas: { "manual_revenue_targets:2026-04": "=100+200" },
    },
  ];
  const hNbSettingsPartial = makeStrictHarness(fNbSettingsPartial);
  const nbSettingsRes = await saveNBToFindSettingsDirect({
    clientName: fNbSettingsPartial.clientName,
    clientSheetId: fNbSettingsPartial.clientSheetId,
    useTargets: "Yes",
  });
  assert.equal(nbSettingsRes.handled, true);
  assert.equal(nbSettingsRes.success, true);
  assert.equal(nbSettingsRes.updated, 1);
  const nbSettingsRow = hNbSettingsPartial.supabase.__getRows("pulse_nb_to_find")[0];
  assert.equal(nbSettingsRow?.use_targets, "Yes");
  assert.equal(
    nbSettingsRow?.field_notes?.["use_nb_flags:2026-04"],
    "Prior semantic NB note",
    "saveNBToFindSettingsDirect must preserve Month 13+ semantic field_notes when rollups < 36 months"
  );
  assert.equal(
    nbSettingsRow?.field_formulas?.["manual_revenue_targets:2026-04"],
    "=100+200",
    "saveNBToFindSettingsDirect must preserve Month 13+ semantic field_formulas when rollups < 36 months"
  );
  assert.equal(hNbSettingsPartial.rawSheets.__calls.length, 0);

  // 5. Partial 12-month Performance headers (cols 6..17 populated, cols 21..47 blank):
  //    POST /api/triage eom_mark_month_actual for workMonthKey "2026-05" (target Month 13 = "2026-04", col V)
  const fPerfPartial = makeWave6PureRelFixture();
  const fullPerfRow1 = fPerfPartial.tables.pulse_financial_statements.find(
    (r) => r.statement_type === "performance" && Number(r.row_index) === 1
  );
  const partialPerfRawRow = [...(fullPerfRow1?.raw_row || [])];
  for (let c = 21; c <= 47; c++) partialPerfRawRow[c] = "";
  fPerfPartial.tables.pulse_financial_statements = [
    {
      ...fullPerfRow1,
      raw_row: partialPerfRawRow,
      fy2_months: new Array(12).fill(""),
      fy3_months: new Array(12).fill(""),
    },
    ...fPerfPartial.tables.pulse_financial_statements.filter(
      (r) => !(r.statement_type === "performance" && Number(r.row_index) === 1)
    ),
  ];
  const hPerfPartial = makeStrictHarness(fPerfPartial);

  const { req: perfPartReq, res: perfPartRes } = createMockReqRes({
    method: "POST",
    headers: { origin: "https://app.pulsedashboard.co.uk", host: "app.pulsedashboard.co.uk" },
    body: {
      action: "eom_mark_month_actual",
      automationCommanderSheetId: "12B2zv_2GVqFvjCECIPTF-CMzSwTAD3dZU-R5INy0X9M",
      clientSheetId: wrapSheetId(fPerfPartial.clientSheetId),
      clientName: fPerfPartial.clientName,
      workMonthKey: "2026-05",
    },
    sessionUser: { ...ADMIN_USER, _liveVerifiedAt: Date.now() },
  });
  await triageApiHandler(perfPartReq, perfPartRes);
  assert.equal(perfPartRes.statusCode, 200, `eom_mark_month_actual partial headers M13 failed: ${JSON.stringify(perfPartRes.body)}`);
  assert.equal(perfPartRes.body.targetCol, "V", "Month 13 (2026-04) must resolve to column V on Performance");
  const perfRow2 = hPerfPartial.supabase.__getRows("pulse_financial_statements").find(
    (r) => r.statement_type === "performance" && Number(r.row_index) === 2
  );
  assert.equal(perfRow2?.fy2_months?.[0], "Actual", "Performance row 2 FY2 Month 1 must be marked Actual");
  assert.equal(hPerfPartial.rawSheets.__calls.length, 0);
});
