import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const {
  formatTextForSheetUserEntered,
  formatInvoiceRefForSheet,
  stripSheetTextEscape,
} = await import("../../utils/helpers.js");
const {
  isBridgeTextOnlyCell_,
  isSheetDateSerialCoercionOfText,
  areBridgeCellsEquivalent,
  coalesceRowChangesToBatchRanges,
  computeThreeWayTabMerge,
} = await import("../../services/clientSheetBridgeService.js");
const {
  normalizeCellForStorage,
} = await import("../../services/gasRuntime/sheetValueUtils.js");
const {
  NativeGridTab,
} = await import("../../services/nativeGridWorkspace.js");
const {
  TRIAGE_CONFIRMED_PIPELINE_TEXT_ONLY_COLS,
} = await import("../../services/triageActionsService.js");
const {
  reopenUnassignedAlertsInMemory,
  reconcileResolvedDiscrepancyAlertsInMemoryAndCache,
} = await import("../../services/alertState.js");

test("Text coercion helpers: formatTextForSheetUserEntered, formatInvoiceRefForSheet, stripSheetTextEscape", () => {
  assert.equal(formatTextForSheetUserEntered("6583-1"), "'6583-1");
  assert.equal(formatTextForSheetUserEntered("6577-1"), "'6577-1");
  assert.equal(formatTextForSheetUserEntered("0008"), "'0008");
  assert.equal(formatTextForSheetUserEntered("1/2"), "'1/2");
  assert.equal(formatTextForSheetUserEntered("=SUM(A1)"), "'=SUM(A1)");
  assert.equal(formatTextForSheetUserEntered("-123"), "'-123");
  assert.equal(formatTextForSheetUserEntered("'6583-1"), "'6583-1");
  assert.equal(formatTextForSheetUserEntered(""), "");
  assert.equal(formatTextForSheetUserEntered(null), "");

  assert.equal(formatInvoiceRefForSheet("6583-1"), "'6583-1");
  assert.equal(formatInvoiceRefForSheet("'6583-1"), "'6583-1");
  assert.equal(stripSheetTextEscape("'6583-1"), "6583-1");
  assert.equal(stripSheetTextEscape("6583-1"), "6583-1");
  assert.equal(stripSheetTextEscape("'0008"), "0008");
});

test("Bridge text-only protection: coalescing, coercion equivalence rejection, and 3-way merge self-heal", () => {
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 42), true); // AQ
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 49), true); // AX
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 56), true); // BE
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 2), true);  // C
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 81), true); // CD
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 88), true); // CK
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 95), true); // CR
  assert.equal(isBridgeTextOnlyCell_("Confirmed", 2, 41), false); // AP amount is numeric

  assert.equal(isSheetDateSerialCoercionOfText(1710433, "6583-1"), true);
  assert.equal(isSheetDateSerialCoercionOfText(1708242, "6577-1"), true);
  assert.equal(isSheetDateSerialCoercionOfText(1710433, "9999-1"), false);

  assert.equal(areBridgeCellsEquivalent("6583-1", 1710433, { strictText: true }), false);
  assert.equal(areBridgeCellsEquivalent("0008", 8, { strictText: true }), false);
  assert.equal(areBridgeCellsEquivalent("0008", 8, { strictText: false }), false);
  assert.equal(areBridgeCellsEquivalent("2,500", 2500, { strictText: false }), true);

  const ranges = coalesceRowChangesToBatchRanges("Confirmed", [
    { row0: 5, col0: 41, to: 600 },
    { row0: 5, col0: 42, to: "6583-1" },
    { row0: 5, col0: 2, to: "0008" },
  ]);
  const r2 = ranges.find((r) => r.range === "Confirmed!C6");
  const r42 = ranges.find((r) => r.range === "Confirmed!AP6:AQ6");
  assert.equal(r2?.values?.[0]?.[0], "'0008");
  assert.deepEqual(r42?.values?.[0], [600, "'6583-1"]);

  // Simulated 3-way merge where Google Sheet coerced "6583-1" -> 1710433
  const headers = ["Client", "Job name", "Project code"];
  const makeRow = (invRef) => {
    const row = new Array(58).fill("");
    row[0] = "Fools on Stage Limited";
    row[1] = "Fly you Fools weeklies";
    row[41] = 600;
    row[42] = invRef;
    return row;
  };
  const merge = computeThreeWayTabMerge({
    tabName: "Confirmed",
    baselineValues: [headers, makeRow("6583-1")],
    sheetValues: [headers, makeRow(1710433)],
    sheetFormulas: [headers, makeRow(1710433)],
    supaValues: [headers, makeRow("6583-1")],
    supaFormulas: [headers, makeRow("6583-1")],
    allowInbound: true,
  });

  // Must NOT overwrite Supabase "6583-1" with 1710433, and MUST schedule self-heal outbound write
  assert.equal(merge.mergedValues[1][42], "6583-1");
  assert.equal(
    merge.inboundCellChanges.some((c) => c.row0 === 1 && c.col0 === 42),
    false
  );
  assert.ok(
    merge.outboundCellChanges.some((c) => c.row0 === 1 && c.col0 === 42 && c.to === "6583-1")
  );
});

test("Virtual grid and triage text-only guards preserve dash/leading-zero strings", () => {
  assert.equal(normalizeCellForStorage("client", "Confirmed", 5, 42, "6583-1", "USER_ENTERED"), "6583-1");
  assert.equal(normalizeCellForStorage("client", "Confirmed", 5, 42, "0008", "USER_ENTERED"), "0008");
  assert.equal(normalizeCellForStorage("master", "InvFromApp", 3, 2, "6583-1", "USER_ENTERED"), "6583-1");
  assert.equal(normalizeCellForStorage("master", "InvFromApp", 3, 2, "0008", "USER_ENTERED"), "0008");

  const tab = new NativeGridTab({
    sheetRole: "client",
    name: "Confirmed",
    valuesGrid: [["Client", "Job name"], ["Acme", "Job 1"]],
    isRemote: true,
  });
  tab.setCell(2, 43, "6583-1", { isRef: true });
  tab.setCell(2, 3, "0008");
  assert.equal(tab.getValue(2, 43), "6583-1");
  assert.equal(tab.getValue(2, 3), "0008");
  const mutations = tab.mutationPhases || [];
  assert.equal(mutations[0]?.type, "values");
  assert.ok((mutations[0]?.data?.length || 0) >= 2);
  assert.equal(mutations[0].data[0].values[0][0], "'6583-1");
  assert.equal(mutations[0].data[1].values[0][0], "'0008");

  for (const colLetter of ["C", "AB", "CD", "CE", "CK", "CL", "CR"]) {
    assert.equal(TRIAGE_CONFIRMED_PIPELINE_TEXT_ONLY_COLS.has(colLetter), true, `Expected ${colLetter} in text-only set`);
  }
  assert.equal(TRIAGE_CONFIRMED_PIPELINE_TEXT_ONLY_COLS.has("CF"), false);
});

test("Alert reopening and discrepancy reconciliation helpers handle unassigned/resolved alerts cleanly", async () => {
  resetOfflineHarness();
  assert.equal(typeof reopenUnassignedAlertsInMemory, "function");
  assert.equal(typeof reconcileResolvedDiscrepancyAlertsInMemoryAndCache, "function");

  // Early-exit safety with empty inputs
  await reopenUnassignedAlertsInMemory(null, { clientName: "ANRPR", invoiceNos: [], expenseIds: [] });
  await reconcileResolvedDiscrepancyAlertsInMemoryAndCache(null, { clientName: "", activeInvoiceDiscrNos: new Set() });
});
