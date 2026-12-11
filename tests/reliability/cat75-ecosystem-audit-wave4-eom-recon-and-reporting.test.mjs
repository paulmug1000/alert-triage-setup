import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

function stubRedisBeforeDynamicImports() {
  if (!global._redisClient) {
    global._redisClient = {
      isOpen: false,
      on() {},
      connect: async () => {},
      get: async () => null,
      set: async () => "OK",
      del: async () => 0,
    };
  }
}

test("Cat75 Wave4: eomToolsCore & eomTasksService prefer bridgeFyCalendar and pass periodYm", async () => {
  stubRedisBeforeDynamicImports();
  const { buildCanonicalCashFyHeaderRow_, mergeCanonicalFyHeaderRow_ } = await import("../../services/eomToolsCore.js");

  const tki = {
    fyCalendar: {
      months: [
        { ym: "2023-01", label: "Jan 2023" },
        { ym: "2023-02", label: "Feb 2023" },
      ],
    },
    bridgeFyCalendar: {
      months: [
        { ym: "2026-01", label: "Jan 2026" },
        { ym: "2026-02", label: "Feb 2026" },
      ],
    },
  };

  const cashHdr = buildCanonicalCashFyHeaderRow_(tki);
  assert.equal(cashHdr[1], "Jan 2026");
  assert.equal(cashHdr[2], "Feb 2026");

  const perfHdr = mergeCanonicalFyHeaderRow_([], tki);
  assert.equal(perfHdr[6], "Jan 2026");
  assert.equal(perfHdr[7], "Feb 2026");

  const eomTasksSrc = fs.readFileSync(path.join(REPO_ROOT, "services/eomTasksService.js"), "utf8");
  assert.match(eomTasksSrc, /periodYm:\s*String\(cashTargetMonthKey\s*\|\|\s*""\)\.trim\(\)/);
  assert.match(eomTasksSrc, /periodYm:\s*String\(targetMonthKey\s*\|\|\s*""\)\.trim\(\)/);
  assert.match(eomTasksSrc, /const idsToBind = \[clientSheetId, masterSheetId\]\.filter\(Boolean\)/);
});

test("Cat75 Wave4: projectCashAdjustmentsToGrid materializes IMPORTRANGE only on outbound Sheet Bridge projection", async () => {
  stubRedisBeforeDynamicImports();
  const { projectCashAdjustmentsToGrid } = await import("../../services/relationalInputsService.js");

  const baseValuesGrid = [];
  for (let r = 0; r < 76; r++) baseValuesGrid.push(new Array(37).fill(""));
  baseValuesGrid[0][1] = "Oct 2026";
  baseValuesGrid[6][0] = "Customer receipts / timing";
  baseValuesGrid[15][1] = 500; // H16 equivalent at col 1 row 16 -> B16
  baseValuesGrid[29][0] = "Other cash adjustments";

  const adjustments = [
    {
      sheet_row_num: 7,
      sheet_col_idx: 1,
      period_ym: "2026-10",
      section_key: "primary",
      semantic_line_key: "Customer receipts / timing",
      raw_value: 1000,
      numeric_value: 1000,
      formula: '=IMPORTRANGE(KeyInfo!$G$1, "\'2610\'!X4")-B16',
      cell_note: "Reconciled item",
    },
    {
      sheet_row_num: 30,
      sheet_col_idx: 1,
      period_ym: "2026-10",
      section_key: "primary",
      semantic_line_key: "Other cash adjustments",
      raw_value: -250.5,
      numeric_value: -250.5,
      formula: '=IMPORTRANGE(KeyInfo!$G$1, "\'2610\'!X8")',
    },
  ];

  // App projection keeps canonical IMPORTRANGE formula untouched
  const appProjected = projectCashAdjustmentsToGrid({
    adjustments,
    baseValuesGrid,
    materializeImportrangeForBridge: false,
  });
  assert.equal(appProjected.formulasGrid[6][1], '=IMPORTRANGE(KeyInfo!$G$1, "\'2610\'!X4")-B16');
  assert.equal(appProjected.formulasGrid[29][1], '=IMPORTRANGE(KeyInfo!$G$1, "\'2610\'!X8")');

  // Outbound Sheet Bridge materializes IMPORTRANGE to self-contained formula / static value
  const bridgeProjected = projectCashAdjustmentsToGrid({
    adjustments,
    baseValuesGrid,
    materializeImportrangeForBridge: true,
  });
  assert.equal(bridgeProjected.formulasGrid[6][1], "=1500-B16");
  assert.equal(bridgeProjected.valuesGrid[29][1], -250.5);
  assert.equal(bridgeProjected.formulasGrid[29][1], -250.5);

  const projectorSrc = fs.readFileSync(
    path.join(REPO_ROOT, "services/sheetBridge/sheetBridgeProjector.js"),
    "utf8"
  );
  assert.match(projectorSrc, /materializeImportrangeForBridge:\s*true/);
});

test("Cat75 Wave4: Google Backup Spreadsheets retired cleanly; sheetTokenService keeps redaction keys", () => {
  const eomTasksSrc = fs.readFileSync(path.join(REPO_ROOT, "services/eomTasksService.js"), "utf8");
  const backupFnMatch = eomTasksSrc.match(/export async function handleEomCreateDashboardBackup[\s\S]*?\n\}/);
  assert.ok(backupFnMatch, "handleEomCreateDashboardBackup must exist");
  assert.match(backupFnMatch[0], /createClientSnapshot/);
  assert.doesNotMatch(backupFnMatch[0], /backupSheetId|destinationSpreadsheetId/);

  const eomToolsSrc = fs.readFileSync(path.join(REPO_ROOT, "services/eomToolsCore.js"), "utf8");
  assert.doesNotMatch(eomToolsSrc, /backupSheetId/);

  const setupSrc = fs.readFileSync(path.join(REPO_ROOT, "services/setupService.js"), "utf8");
  assert.doesNotMatch(setupSrc, /backupSheetUrl|backupUrl/);

  const tokenSrc = fs.readFileSync(path.join(REPO_ROOT, "services/sheetTokenService.js"), "utf8");
  assert.match(tokenSrc, /"backup_sheet_url"/);
  assert.match(tokenSrc, /"backupSheetUrl"/);
});

test("Cat75 Wave4: Balance Sheet pull excludes tracked_non_cash_accounts by ID & name and chunks contiguously", async () => {
  stubRedisBeforeDynamicImports();
  const { parseAccountConfigMatcher_, chunkContiguousMonths_ } = await import(
    "../../services/accountingBalanceSheetPullService.js"
  );

  const isIncluded = parseAccountConfigMatcher_({
    tracked_non_cash_accounts: [
      { id: "acc-amex-1", name: "Corporate Amex" },
      "Pleo Wallet",
    ],
  });
  assert.equal(isIncluded("acc-amex-1", "Renamed Card"), false);
  assert.equal(isIncluded("other-id", "Pleo Wallet"), false);
  assert.equal(isIncluded("acc-main", "Operating Current Account"), true);

  const chunks = chunkContiguousMonths_(["2025-01", "2025-02", "2025-03", "2026-01", "2026-02"], 12);
  assert.deepEqual(chunks, [
    ["2025-01", "2025-02", "2025-03"],
    ["2026-01", "2026-02"],
  ]);
});

test("Cat75 Wave4: MgmtRep, RevenueCheck, Narrative, Recon UI, Reporting & Triage Rule 13/15 fixes", () => {
  const mgmtSrc = fs.readFileSync(path.join(REPO_ROOT, "services/mgmtRepEngine.js"), "utf8");
  assert.match(mgmtSrc, /_outgoingsRollups:\s*nbData\?\.outgoings_rollups/);
  assert.match(mgmtSrc, /resolveSheetFyStartDate\(tki\)/);
  assert.match(mgmtSrc, /fyCount:\s*Math\.max\(3,\s*Number\(relTki\?\.fy_count\)\s*\|\|\s*3\)/);

  const revSrc = fs.readFileSync(path.join(REPO_ROOT, "services/eomRevenueCheckService.js"), "utf8");
  assert.match(revSrc, /fyCount:\s*Math\.max\(3,\s*Number\(tki\?\.fy_count\)\s*\|\|\s*3\)/);

  const narSrc = fs.readFileSync(path.join(REPO_ROOT, "services/eomNarrativeService.js"), "utf8");
  assert.match(narSrc, /dual\?\.bridgeFyCalendar\?\.months\s*\|\|\s*dual\?\.pulseFyCalendar\?\.months/);

  const bankSrc = fs.readFileSync(path.join(REPO_ROOT, "services/bankTransactionsService.js"), "utf8");
  assert.doesNotMatch(bankSrc, /CR2 \/ is_complete/);

  const reconUiSrc = fs.readFileSync(path.join(REPO_ROOT, "components/CashflowReconTab.jsx"), "utf8");
  assert.doesNotMatch(reconUiSrc, /noteChanged && reconData\?\.cashTabSheetId/);
  assert.doesNotMatch(reconUiSrc, /note !== undefined && reconData\?\.cashTabSheetId/);

  const relViewsSrc = fs.readFileSync(path.join(REPO_ROOT, "services/relationalViewsService.js"), "utf8");
  assert.match(relViewsSrc, /loadRelationalFinancialGrids\(sbCtx,\s*\["Cash"\],\s*\{\s*includeFormulas:\s*false\s*\}\)/);

  const triageSrc = fs.readFileSync(path.join(REPO_ROOT, "pages/api/triage.js"), "utf8");
  assert.match(triageSrc, /copy\.formattedValue\.trim\(\)\.startsWith\("="\)/);
  assert.match(triageSrc, /copy\.nextValue\.trim\(\)\.startsWith\("="\)/);
  assert.match(triageSrc, /const result = callerIsAdmin \? rawResult : redactNonAdminReconPayload_\(rawResult\);/);

  const reconTabSrc = fs.readFileSync(path.join(REPO_ROOT, "services/reconTabService.js"), "utf8");
  assert.match(reconTabSrc, /category:\s*"CASH_RECON"/);
  assert.match(reconTabSrc, /summary:\s*`Provisioned monthly reconciliation period/);

  const eomRepSrc = fs.readFileSync(path.join(REPO_ROOT, "services/eomReportingControlService.js"), "utf8");
  assert.match(eomRepSrc, /mergedByCode\.set\(tbl\.code/);
  assert.match(eomRepSrc, /invalidatePmaClientCache\(\s*targetBudgetSheetId/);
});
