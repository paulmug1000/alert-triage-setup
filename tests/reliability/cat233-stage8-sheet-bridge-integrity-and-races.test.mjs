import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { SYSTEM_VERSION } from "../../config/version.js";
import {
  BRIDGE_SPREADSHEET_ERROR_RE,
  isBridgeSpreadsheetErrorToken,
  isCellAllowedForOutboundBridgeWrite,
  computeThreeWayTabMerge,
  recordAndAlertQuarantinedBridgeFormulaErrors_,
} from "../../services/clientSheetBridgeService.js";
import { computeClientBridgeBandOverflowSummary } from "../../services/masterEngineAdminService.js";
import { getProactiveCardTitle } from "../../utils/helpers.js";
import { resetPulseAlertsSchemaStatusCache } from "../../services/pulseAlertsSchemaStatus.js";

const ROOT = process.cwd();
const CLIENT_ID = "88888888-8888-4888-8888-888888888888";

test("cat233: SYSTEM_VERSION >= 3.128 and BRIDGE_SPREADSHEET_ERROR_RE matches all 11 tokens without matching #104/#INV-99", () => {
  assert.ok(parseFloat(SYSTEM_VERSION) >= 3.128, `Expected SYSTEM_VERSION >= 3.128, got ${SYSTEM_VERSION}`);

  const errorTokens = [
    "#REF!",
    "#VALUE!",
    "#NAME?",
    "#ERROR!",
    "#N/A",
    "#NUM!",
    "#DIV/0!",
    "#NULL!",
    "#CALC!",
    "#SPILL!",
    "#GETTING_DATA",
  ];
  for (const tok of errorTokens) {
    assert.equal(BRIDGE_SPREADSHEET_ERROR_RE.test(tok), true, `Expected regex to match ${tok}`);
    assert.equal(isBridgeSpreadsheetErrorToken(tok), true, `Expected helper to match ${tok}`);
    assert.equal(isBridgeSpreadsheetErrorToken(`  ${tok.toLowerCase()}  `), true, `Expected case-insensitive trim match for ${tok}`);
  }

  for (const validText of ["#104", "#INV-99", "#0001", "PO #42", ""]) {
    assert.equal(isBridgeSpreadsheetErrorToken(validText), false, `Must not treat "${validText}" as a formula error`);
  }

  assert.equal(
    getProactiveCardTitle({ alertType: "sheet_bridge_retainer_edit" }, true),
    "Direct sheet edit on retainer invoice"
  );
  assert.equal(
    getProactiveCardTitle({ alertType: "sheet_bridge_retainer_edit" }, false),
    "Direct edit on retainer invoice"
  );
});

test("cat233: computeThreeWayTabMerge quarantines broken user formulas inbound while keeping valid # text edits", () => {
  const baseVals = [
    ["Client", "Job", "Code", "Date", "Lead"],
    ["Acme", "Website", "P-100", "", ""],
  ];
  const supaVals = [
    ["Client", "Job", "Code", "Date", "Lead"],
    ["Acme", "Website", "P-100", "", ""],
  ];
  const sheetVals = [
    ["Client", "Job", "Code", "Date", "Lead"],
    ["Acme", "Website", "#INV-99", "", ""],
  ];
  const sheetForms = [
    ["Client", "Job", "Code", "Date", "Lead"],
    ["Acme", "Website", "#INV-99", "", ""],
  ];

  // Expand to editable numeric cell (col 32 = AG = Revenue) with broken formula =1/0 -> #DIV/0!
  while (baseVals[1].length <= 32) baseVals[1].push("");
  while (supaVals[1].length <= 32) supaVals[1].push("");
  while (sheetVals[1].length <= 32) sheetVals[1].push("");
  while (sheetForms[1].length <= 32) sheetForms[1].push("");
  baseVals[1][32] = 5000;
  supaVals[1][32] = 5000;
  sheetVals[1][32] = "#DIV/0!";
  sheetForms[1][32] = "=1/0";

  // Also test #CALC! on col 41 (AP = invoice 1 amount) and #SPILL! on col 48 (AW)
  while (baseVals[1].length <= 55) baseVals[1].push("");
  while (supaVals[1].length <= 55) supaVals[1].push("");
  while (sheetVals[1].length <= 55) sheetVals[1].push("");
  while (sheetForms[1].length <= 55) sheetForms[1].push("");
  baseVals[1][41] = 1200;
  supaVals[1][41] = 1200;
  sheetVals[1][41] = "#CALC!";
  sheetForms[1][41] = "=LET(x,1,UNKNOWN())";
  baseVals[1][48] = 800;
  supaVals[1][48] = 800;
  sheetVals[1][48] = "#SPILL!";
  sheetForms[1][48] = "={1;2}";
  baseVals[1][55] = 400;
  supaVals[1][55] = 400;
  sheetVals[1][55] = "#NULL!";
  sheetForms[1][55] = "=A1 B1";

  const merge = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: baseVals,
    sheetValues: sheetVals,
    sheetFormulas: sheetForms,
    supaValues: supaVals,
    supaFormulas: supaVals,
    allowInbound: true,
    directRelationalProjection: true,
  });

  // Legitimate #INV-99 on text-only col C must pull inbound normally
  assert.equal(merge.mergedValues[1][2], "#INV-99");
  assert.ok(
    merge.inboundCellChanges.some((ch) => ch.cellA1 === "C2" && ch.to === "#INV-99"),
    "Expected #INV-99 text cell to pull inbound"
  );

  // Broken formula cells must be quarantined, NOT pulled inbound, and preserve Supabase + baseline values
  assert.equal(merge.mergedValues[1][32], 5000);
  assert.equal(merge.mergedValues[1][41], 1200);
  assert.equal(merge.mergedValues[1][48], 800);
  assert.equal(merge.mergedValues[1][55], 400);
  assert.equal(merge.nextBaselineValues[1][32], 5000);
  assert.equal(merge.nextBaselineValues[1][41], 1200);

  const qCells = new Set(merge.quarantinedErrorCells.map((q) => `${q.cellA1}:${q.sheetVal}`));
  assert.deepEqual(
    [...qCells].sort(),
    ["AG2:#DIV/0!", "AP2:#CALC!", "AW2:#SPILL!", "BD2:#NULL!"]
  );
  assert.equal(
    merge.inboundCellChanges.some((ch) => ["AG2", "AP2", "AW2", "BD2"].includes(ch.cellA1)),
    false,
    "Quarantined error cells must never appear in inboundCellChanges"
  );
  assert.equal(
    merge.outboundCellChanges.some((ch) => ["AG2", "AP2", "AW2", "BD2"].includes(ch.cellA1)),
    false,
    "Quarantined user formulas must stay on the Sheet so user can fix them"
  );
});

test("cat233: recordAndAlertQuarantinedBridgeFormulaErrors_ upserts active autolog_error and auto-resolves when fixed", async () => {
  const { supabase } = resetOfflineHarness();
  resetPulseAlertsSchemaStatusCache();
  supabase.__setRows("pulse_alerts", []);
  supabase.__setRows("pulse_automation_logs", []);

  const ctx = { clientId: CLIENT_ID, clientName: "Stage8 Co" };

  // Pass 1: Quarantine Confirmed!AG2 (#DIV/0!)
  const res1 = await recordAndAlertQuarantinedBridgeFormulaErrors_(
    supabase,
    ctx,
    [
      {
        tabName: "Confirmed",
        cellA1: "AG2",
        row0: 1,
        col0: 32,
        sheetVal: "#DIV/0!",
        sheetForm: "=1/0",
        preservedVal: 5000,
      },
    ],
    { checkedBidirectionalTabs: ["Confirmed"] }
  );
  assert.equal(res1.activeCount, 1);
  assert.equal(res1.resolvedCount, 0);

  const rowsAfter1 = supabase.__getRows("pulse_alerts");
  assert.equal(rowsAfter1.length, 1);
  assert.equal(rowsAfter1[0].alert_type, "autolog_error");
  assert.equal(rowsAfter1[0].status, "active");
  assert.equal(rowsAfter1[0].payload?.metadata?.bridgeFormulaQuarantine, true);
  assert.match(rowsAfter1[0].alert_summary, /Confirmed!AG2/);
  const logsAfter1 = supabase.__getRows("pulse_automation_logs");
  assert.equal(logsAfter1.length, 1, "Newly quarantined cell should emit 1 automation log entry");

  // Pass 2: Same error persists -> must NOT emit duplicate automation log
  await recordAndAlertQuarantinedBridgeFormulaErrors_(
    supabase,
    ctx,
    [
      {
        tabName: "Confirmed",
        cellA1: "AG2",
        row0: 1,
        col0: 32,
        sheetVal: "#DIV/0!",
        sheetForm: "=1/0",
        preservedVal: 5000,
      },
    ],
    { checkedBidirectionalTabs: ["Confirmed"] }
  );
  assert.equal(supabase.__getRows("pulse_automation_logs").length, 1, "Repeated active quarantine must not spam logs");

  // Pass 3: Formula fixed -> Confirmed checked with zero quarantined errors -> auto-resolves
  const res3 = await recordAndAlertQuarantinedBridgeFormulaErrors_(supabase, ctx, [], {
    checkedBidirectionalTabs: ["Confirmed"],
  });
  assert.equal(res3.activeCount, 0);
  assert.equal(res3.resolvedCount, 1);
  const rowsAfter3 = supabase.__getRows("pulse_alerts");
  assert.equal(rowsAfter3[0].status, "auto_resolved");
  assert.match(rowsAfter3[0].auto_resolved_reason, /Formula error cleared/);
});

test("cat233: non-editable canonical formulas heal when wiped or #REF!-broken while intact formulas and stubs stay untouched", () => {
  // Verify boundary guard explicitly permits allowNonEditableFormulaRestore ONLY for missing or #REF!
  assert.equal(
    isCellAllowedForOutboundBridgeWrite("Confirmed", 1, 74, "", "=IF(A2=\"\",\"\",1)", {
      allowNonEditableFormulaRestore: true,
    }),
    true
  );
  assert.equal(
    isCellAllowedForOutboundBridgeWrite("Confirmed", 1, 74, "=#REF!+1", "=IF(A2=\"\",\"\",1)", {
      allowNonEditableFormulaRestore: true,
    }),
    true
  );
  assert.equal(
    isCellAllowedForOutboundBridgeWrite("Confirmed", 1, 74, "=SUM(A2:B2)", "=IF(A2=\"\",\"\",1)", {
      allowNonEditableFormulaRestore: true,
    }),
    false,
    "Must NEVER overwrite an intact non-editable Google Sheet formula"
  );
  assert.equal(
    isCellAllowedForOutboundBridgeWrite("Confirmed", 1, 74, "", "=IF(A2=\"\",\"\",1)", {}),
    false,
    "Must remain blocked without explicit allowNonEditableFormulaRestore flag"
  );

  // Build Confirmed grid with Row 2 (intact canonical formulas) and Row 3 (wiped AO/BW/DC)
  const makeRow = (len = 108) => new Array(len).fill("");
  const hdr = makeRow();
  hdr[0] = "Client";
  hdr[1] = "Job";
  const r2 = makeRow();
  r2[0] = "Acme";
  r2[1] = "Site A";
  const r2f = [...r2];
  r2f[40] = '=if(AL2>AM2,"Err","")';
  r2f[74] = "=IF(OR(A2=\"\",B2=\"\"),\"-\",N(AG2))";
  r2f[106] = "=IF(OR(A2=\"\",B2=\"\"),\"-\",N(AH2))";

  const r3 = makeRow();
  r3[0] = "Beta";
  r3[1] = "Site B";
  const r3f = [...r3];
  r3[40] = "static-wipe";
  r3f[40] = "static-wipe";
  r3[74] = "";
  r3f[74] = "";
  r3[106] = "#REF!";
  r3f[106] = "=SUM(#REF!)";

  const mergeConf = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: [hdr, r2, r3],
    sheetValues: [hdr, r2, r3],
    sheetFormulas: [hdr, r2f, r3f],
    supaValues: [hdr, r2, r3],
    supaFormulas: [hdr, r2, r3],
    directRelationalProjection: true,
    allowInbound: true,
  });

  const healedCoords = new Set(mergeConf.healedFormulaCells.map((h) => h.cellA1));
  assert.deepEqual([...healedCoords].sort(), ["AO3", "BW3", "DC3"]);
  assert.equal(mergeConf.healedFormulaCells.find((h) => h.cellA1 === "AO3")?.to, '=if(AL3>AM3,"Err","")');
  assert.equal(mergeConf.healedFormulaCells.find((h) => h.cellA1 === "BW3")?.to, "=IF(OR(A3=\"\",B3=\"\"),\"-\",N(AG3))");
  assert.equal(mergeConf.healedFormulaCells.find((h) => h.cellA1 === "DC3")?.to, "=IF(OR(A3=\"\",B3=\"\"),\"-\",N(AH3))");

  // Outgoings FY total col T (19) wiped on occupied row 13 (idx 12) when col T template exists on row 14 (idx 13)
  const outgRows = Array.from({ length: 15 }, () => new Array(50).fill(""));
  const outgForms = Array.from({ length: 15 }, () => new Array(50).fill(""));
  outgRows[12][0] = "Freelancer A";
  outgRows[12][19] = 999; // static overwrite
  outgForms[12][19] = 999;
  outgRows[13][0] = "Freelancer B";
  outgForms[13][19] = "=SUM(G14:R14)";
  const mergeOutg = computeThreeWayTabMerge({
    tabName: "Outgoings",
    baselineValues: outgRows,
    sheetValues: outgRows,
    sheetFormulas: outgForms,
    supaValues: outgRows,
    supaFormulas: outgRows,
    directRelationalProjection: true,
    allowInbound: true,
  });
  assert.equal(mergeOutg.healedFormulaCells.length, 1);
  assert.equal(mergeOutg.healedFormulaCells[0].cellA1, "T13");
  assert.equal(mergeOutg.healedFormulaCells[0].to, "=SUM(G13:R13)");

  // Minimal synthetic stub grid (no col T/AO/BW/DC formula anywhere) must NOT trigger spurious heals
  const stub = [
    ["Client", "Job"],
    ["Acme", "Stub"],
  ];
  const mergeStub = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: stub,
    sheetValues: stub,
    sheetFormulas: stub,
    supaValues: stub,
    supaFormulas: stub,
    directRelationalProjection: true,
    allowInbound: true,
  });
  assert.equal(mergeStub.healedFormulaCells.length, 0);
});

test("cat233: outbound-only Budget and Cash tabs audit reverted direct human edits without mutating conflicts", () => {
  const budBase = Array.from({ length: 60 }, () => new Array(20).fill(""));
  const budSheet = Array.from({ length: 60 }, () => new Array(20).fill(""));
  const budSupa = Array.from({ length: 60 }, () => new Array(20).fill(""));
  budBase[57][0] = "Alice";
  budSupa[57][0] = "Alice";
  budSheet[57][0] = "Alice Edited On Sheet"; // Direct human edit on outbound-only Budget tab
  budBase[57][6] = 1000;
  budSupa[57][6] = 1000;
  budSheet[57][6] = 2500;

  const mergeBud = computeThreeWayTabMerge({
    tabName: "Budget",
    baselineValues: budBase,
    baselineNotes: { "57:6": "Base note" },
    sheetValues: budSheet,
    sheetFormulas: budSheet,
    sheetNotes: { "57:6": "Sheet note edit" },
    supaValues: budSupa,
    supaFormulas: budSupa,
    supaNotes: { "57:6": "Base note" },
    allowInbound: true,
    hasExistingBaseline: true,
    directRelationalProjection: true,
  });

  assert.equal(mergeBud.conflicts.length, 0, "Outbound-only heals must keep conflicts empty (Sheet kept semantics)");
  assert.equal(mergeBud.revertedOutboundOnlyEdits.length, 3);
  const keys = new Set(mergeBud.revertedOutboundOnlyEdits.map((e) => `${e.cellA1}:${e.isNote ? "note" : "val"}`));
  assert.deepEqual([...keys].sort(), ["A58:val", "G58:note", "G58:val"]);
  assert.ok(mergeBud.revertedOutboundOnlyEdits.every((e) => e.conflictWinner === "supabase" && e.reason === "outbound_only_tab_heal"));
  assert.equal(mergeBud.outboundCellChanges.some((c) => c.cellA1 === "G58" && c.to === 1000), true);
  assert.equal(mergeBud.outboundNoteChanges.some((c) => c.cellA1 === "G58" && c.to === "Base note"), true);
});

test("cat233: inbound_check lock guard and mid-sync human edit stranding guard are wired in sync service", () => {
  const src = fs.readFileSync(
    path.join(ROOT, "services/clientSheetBridgeSyncAndParityService.js"),
    "utf8"
  );
  assert.match(src, /activeLockToken === "no-redis"[\s\S]*?acquireRedisBridgeLock_\(key, 90, \{ failClosed: true \}\)/);
  assert.match(src, /failing closed before live inbound commit/);
  assert.match(src, /concurrentHumanEditDetected\s*=\s*preWriteChangedByNonSa\s*\|\|\s*postWriteJumpedBeyondOurCalls\s*\|\|\s*postModifiedByHuman/);
  assert.match(src, /outboundWriteApiCallCount/);
  assert.match(src, /forceInboundRecheck:\s*true/);
  assert.match(src, /Detected concurrent Google Sheet edit during push — queued immediate inbound recheck/);
});

test("cat233: computeClientBridgeBandOverflowSummary counts overflow across Jobs, Salaries, Outgoings, Budget and DbView renders warning pills", () => {
  const summary = computeClientBridgeBandOverflowSummary({
    jobs: [
      { id: "j1", tab_type: "confirmed", sheet_row_num: 2 },
      { id: "j2", tab_type: "confirmed", sheet_row_num: null },
      { id: "j3", tab_type: "pipeline", sheet_row_num: null },
      { id: "j4", tab_type: "pipeline", sheet_row_num: 10005 },
    ],
    layoutJobIds: new Set(["j2"]),
    employees: Array.from({ length: 52 }, (_, i) => ({ id: `e${i}`, sheet_row_num: null })),
    outgoingItems: [
      ...Array.from({ length: 100 }, (_, i) => ({ id: `c${i}`, section: "contractor", row_type: "item", sheet_row_num: null })),
      { id: "sys1", section: "contractor", row_type: "total", is_system_row: true, sheet_row_num: null },
    ],
    budgetItems: Array.from({ length: 12 }, (_, i) => ({ id: `b${i}`, section: "revenue", fy_start_ym: "2026-04", sheet_row_num: null })),
  });

  assert.equal(summary.unpinnedJobsCount, 2); // j3 (null, not in layout) + j4 (> 10000)
  assert.equal(summary.salariesOverflowCount, 2); // 52 - 50
  assert.equal(summary.outgoingsOverflowCount, 2); // 100 - 98 (system row excluded)
  assert.equal(summary.budgetOverflowCount, 2); // 12 - 10
  assert.equal(summary.totalOverflowCount, 8);
  assert.match(summary.detailsText, /2 unpinned jobs, 2 salaries rows, 2 outgoings rows, 2 budget rows/);

  const dbViewSrc = fs.readFileSync(path.join(ROOT, "components/DbViewCoreSections.jsx"), "utf8");
  assert.match(dbViewSrc, /sheetBridgeOverflow\?\.totalOverflowCount/);
  assert.match(dbViewSrc, /sheet overflow/);
  assert.match(dbViewSrc, /Sheet capacity warning:/);
});
