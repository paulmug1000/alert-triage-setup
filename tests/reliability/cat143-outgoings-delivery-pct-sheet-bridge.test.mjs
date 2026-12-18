import { describe, it } from "node:test";
import assert from "node:assert/strict";

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import(
  "./fixtures/format-v2-snapshots.mjs"
);
const { invalidateSheetContextCache } = await import("../../services/masterEngineCore.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { projectRelationalTabsForBridge } = await import("../../services/sheetBridge/sheetBridgeProjector.js");
const {
  coalesceRowChangesToBatchRanges,
  areBridgeCellsEquivalent,
  buildHumanReadableBridgeRows,
  buildOutboundOutgoingsDeliveryPctFormattingRequests,
  checkAndSyncClientSheetBridge,
  pushSupabaseClientToSheet,
  seedSheetBridgeBaselineFromSheetSeed,
} = await import("../../services/clientSheetBridgeService.js");
const { memoryCache } = await import("../../services/cacheService.js");

function clearAllCaches() {
  invalidateSheetContextCache();
  invalidateMasterEngineCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientYmLookupsCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();
}

describe("Cat143 — Outgoings delivery % Sheet Bridge formatting, equivalence, and self-healing", () => {
  it("coalesceRowChangesToBatchRanges formats Outgoings Col E delivery % as % strings without apostrophes and leaves non-delivery cells alone", () => {
    const ranges = coalesceRowChangesToBatchRanges("Outgoings", [
      { row0: 12, col0: 4, to: 1 },        // Row 13 contractor -> "100%"
      { row0: 13, col0: 4, to: 0 },        // Row 14 contractor -> "0%"
      { row0: 14, col0: 4, to: -0 },       // Row 15 contractor -> "0%"
      { row0: 15, col0: 4, to: 0.5 },      // Row 16 contractor -> "50%"
      { row0: 16, col0: 4, to: 0.29 },     // Row 17 contractor -> "29%" (no float noise)
      { row0: 117, col0: 4, to: 0.411765 },// Row 118 dividend -> "41.1765%"
      { row0: 125, col0: 4, to: "1" },     // Row 126 expense -> "100%"
      { row0: 126, col0: 4, to: "0%" },    // Row 127 expense -> "0%"
      { row0: 261, col0: 4, to: 0 },       // Row 262 non_op_income numeric -> "0%"
      { row0: 262, col0: 4, to: "-" },     // Row 263 non_op_income dash -> "-"
      { row0: 127, col0: 4, to: "" },      // Row 128 blank -> ""
      { row0: 225, col0: 4, to: "=E226", isFormula: true }, // Row 226 formula -> untouched
      { row0: 111, col0: 4, to: 1 },       // Row 112 (A112/ZERO row, not delivery %) -> untouched number 1
      { row0: 237, col0: 4, to: 1 },       // Row 238 profit share release -> untouched number 1
      { row0: 299, col0: 4, to: 1 },       // Row 300 txn json -> untouched number 1
      { row0: 303, col0: 4, to: 1 },       // Row 304 VAT -> untouched number 1
      { row0: 125, col0: 6, to: 1 },       // Row 126 Col G monthly amount -> untouched number 1
    ]);

    const byRange = new Map(ranges.map((r) => [r.range, r.values?.[0]?.[0]]));
    assert.equal(byRange.get("Outgoings!E13"), "100%");
    assert.equal(byRange.get("Outgoings!E14"), "0%");
    assert.equal(byRange.get("Outgoings!E15"), "0%");
    assert.equal(byRange.get("Outgoings!E16"), "50%");
    assert.equal(byRange.get("Outgoings!E17"), "29%");
    assert.equal(byRange.get("Outgoings!E118"), "41.1765%");
    assert.equal(byRange.get("Outgoings!E126"), "100%");
    assert.equal(byRange.get("Outgoings!E127"), "0%");
    assert.equal(byRange.get("Outgoings!E262"), "0%");
    assert.equal(byRange.get("Outgoings!E263"), "'-");
    assert.equal(byRange.get("Outgoings!E128"), "");
    assert.equal(byRange.get("Outgoings!E226"), "=E226");
    assert.equal(byRange.get("Outgoings!E112"), 1);
    assert.equal(byRange.get("Outgoings!E238"), 1);
    assert.equal(byRange.get("Outgoings!E300"), "'1");
    assert.equal(byRange.get("Outgoings!E304"), 1);
    assert.equal(byRange.get("Outgoings!G126"), 1);
  });

  it("areBridgeCellsEquivalent treats numeric fractions and percentage strings as equivalent unless strictText is true", () => {
    assert.equal(areBridgeCellsEquivalent(1, "100%"), true);
    assert.equal(areBridgeCellsEquivalent(0, "0%"), true);
    assert.equal(areBridgeCellsEquivalent(0.411765, "41.1765%"), true);
    assert.equal(areBridgeCellsEquivalent(1, "100%", { strictText: true }), false);
    assert.equal(areBridgeCellsEquivalent(0, "0%", { strictText: true }), false);
    assert.equal(areBridgeCellsEquivalent("0008", 8, { strictText: false }), false);
    assert.equal(areBridgeCellsEquivalent(1, "1%"), false);
  });

  it("buildHumanReadableBridgeRows formats Outgoings Col E diffs as percentages while preserving dash and blank", () => {
    const out = buildHumanReadableBridgeRows(
      [
        { tabName: "Outgoings", row0: 153, col0: 4, from: 0, to: 1 },
        { tabName: "Outgoings", row0: 262, col0: 4, from: "", to: "-" },
      ],
      {
        Outgoings: {
          supaValues: (() => {
            const g = [];
            g[11] = ["Category", "VAT?", "Inv?", "Pay?", "Del"];
            g[153] = ["Sundry expenses", "No", "Curr", "Curr", 1];
            g[262] = ["Other income", "", "", "", "-"];
            return g;
          })(),
          sheetValues: [],
        },
      },
      "Supabase → Sheet",
      10
    );

    assert.equal(out.items.length, 2);
    assert.equal(out.items[0].changesText, "Del: 0% → 100%");
    assert.equal(out.items[1].changesText, "Del: blank → -");
  });

  it("buildOutboundOutgoingsDeliveryPctFormattingRequests coalesces contiguous rows, preserves existing PERCENT rows, and skips non-delivery rows", () => {
    const outboundCellChanges = [];
    for (let r0 = 153; r0 <= 222; r0++) {
      outboundCellChanges.push({ tabName: "Outgoings", row0: r0, col0: 4, to: 0 });
    }
    outboundCellChanges.push(
      { tabName: "Outgoings", row0: 15, col0: 4, to: 0.5 }, // Row 16 -> in existingPercentRowNums (e.g. 0.00%)
      { tabName: "Outgoings", row0: 111, col0: 4, to: 1 },  // Row 112 -> non-delivery row
      { tabName: "Outgoings", row0: 237, col0: 4, to: 1 },  // Row 238 -> non-delivery row
      { tabName: "Outgoings", row0: 262, col0: 4, to: "-" },// Row 263 -> dash
      { tabName: "Outgoings", row0: 127, col0: 4, to: "" }  // Row 128 -> blank (also in heal set -> should skip!)
    );

    const reqs = buildOutboundOutgoingsDeliveryPctFormattingRequests({
      sheetId: 777,
      outboundCellChanges,
      existingPercentRowNums: new Set([16]),
      nonPercentRowNumsToHeal: new Set([23, 24, 128, 300]),
      maxRowCount: 220, // excludes r0 >= 220 (rows 221..223)
    });

    assert.equal(reqs.length, 2);
    assert.deepEqual(reqs[0].repeatCell.range, {
      sheetId: 777,
      startRowIndex: 22,
      endRowIndex: 24,
      startColumnIndex: 4,
      endColumnIndex: 5,
    });
    assert.deepEqual(reqs[1].repeatCell.range, {
      sheetId: 777,
      startRowIndex: 153,
      endRowIndex: 220,
      startColumnIndex: 4,
      endColumnIndex: 5,
    });
    assert.deepEqual(reqs[1].repeatCell.cell.userEnteredFormat.numberFormat, {
      type: "PERCENT",
      pattern: "0%",
    });
    assert.equal(reqs[1].repeatCell.fields, "userEnteredFormat.numberFormat");
  });

  it("checkAndSyncClientSheetBridge and pushSupabaseClientToSheet write % strings, heal missing/non-PERCENT Col E cells, preserve 0.00%, and stay idempotent", async () => {
    clearAllCaches();
    const clientId = makeSyntheticUuid(143001);
    const clientName = "Outgoings DelPct Bridge Tenant";
    const clientSheetId = "sheet-outg-delpct-143001";
    const fix = buildPureRelationalPhase9TenantFixture({ clientId, clientName, clientSheetId });
    const seed = fix.tables;
    seed.pulse_nb_to_find[0].outgoings_rollups = { rowCount: 305, rows: {} };
    seed.clients[0].metadata = {
      ...(seed.clients[0].metadata || {}),
      sheet_bridge_mode: "live",
      sheet_bridge_codec_mode: "relational",
      phase9_calc_mode: "pure_relational",
      client_mode: "supabase",
    };

    const { supabase, rawSheets } = resetOfflineHarness({
      supabaseSeed: seed,
      supabaseOptions: { strictSchema: true },
      sheetsOptions: { emulateUserEnteredCoercion: true },
    });
    await recalculateClientPureRelational({ clientId, clientName, persist: true });

    // Seed an expense item on row 154 (r0=153), an empty template row 155 (r0=154) with 0,
    // a contractor on row 16 (r0=15) with existing PERCENT 0.00%, a contractor on row 23 (r0=22) with NUMBER £ format,
    // and non-op row 263 (r0=262) with "-".
    const expRow154Id = makeSyntheticUuid(143054);
    const contrRow16Id = makeSyntheticUuid(143016);
    const contrRow23Id = makeSyntheticUuid(143023);
    await supabase.from("pulse_outgoing_items").insert([
      {
        id: contrRow16Id,
        client_id: clientId,
        client_name: clientName,
        section: "contractor",
        sort_order: 16,
        sheet_row_num: 16,
        name: "Half Delivery Contractor",
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_timing: "Curr",
        delivery_pct: 0.5,
        raw_scalars: { "0": "Half Delivery Contractor", "1": "Yes", "2": "Curr", "3": "Curr", "4": 0.5 },
        monthly_amounts: {},
        monthly_ym_amounts: {},
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
      },
      {
        id: contrRow23Id,
        client_id: clientId,
        client_name: clientName,
        section: "contractor",
        sort_order: 23,
        sheet_row_num: 23,
        name: "Currency Formatted Contractor",
        vat_applicable: "Yes",
        invoice_timing: "Curr",
        payment_timing: "Curr",
        delivery_pct: 1,
        raw_scalars: { "0": "Currency Formatted Contractor", "1": "Yes", "2": "Curr", "3": "Curr", "4": 1 },
        monthly_amounts: {},
        monthly_ym_amounts: {},
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
      },
      {
        id: expRow154Id,
        client_id: clientId,
        client_name: clientName,
        section: "expense",
        sort_order: 154,
        sheet_row_num: 154,
        name: "Sundry expenses",
        vat_applicable: "No",
        invoice_timing: "Curr",
        payment_timing: "Curr",
        delivery_pct: 0,
        raw_scalars: { "0": "Sundry expenses", "1": "No", "2": "Curr", "3": "Curr", "4": 0 },
        monthly_amounts: {},
        monthly_ym_amounts: {},
        custom_formulas: {},
        cell_notes: {},
        field_formulas: {},
        field_notes: {},
      },
    ]);

    const bridgedTabs = [
      "Confirmed", "Pipeline", "Outgoings", "OutgNotes", "Salaries",
      "Budget", "NBtoFind", "KeyInfo", "Performance", "Dashboard", "GPbyPL", "VAT", "Cash",
    ];
    const initProj = await projectRelationalTabsForBridge(
      { clientId, clientName, clientSheetId },
      bridgedTabs,
      { includeNotes: true, valuesOnly: false, bypassCache: true }
    );
    const seedGrids = {};
    const bookSheets = bridgedTabs.map((t, idx) => {
      const vals = (initProj[t]?.values_grid || []).map((r) => [...r]);
      const forms = (initProj[t]?.formulas_grid || initProj[t]?.values_grid || []).map((r) => [...r]);
      const notes = { ...(initProj[t]?.notes_grid || {}) };
      const formats = {};
      if (t === "Outgoings") {
        for (let r0 = 12; r0 <= 223; r0++) {
          if (r0 === 15) {
            formats[`${r0}:4`] = { numberFormat: { type: "PERCENT", pattern: "0.00%" } };
          } else if (r0 === 22) {
            formats[`${r0}:4`] = { numberFormat: { type: "NUMBER", pattern: '"£"#,##0' } };
          } else if (r0 === 153 || r0 === 154 || r0 === 155) {
            // Unformatted numeric cells (no PERCENT format yet)
          } else {
            formats[`${r0}:4`] = { numberFormat: { type: "PERCENT", pattern: "0%" } };
          }
        }
        formats["262:4"] = { numberFormat: { type: "NUMBER" } };
        while (vals.length <= 262) vals.push([]);
        vals[262][4] = "-";
      }
      seedGrids[t] = { values: vals, formulas: forms, notes };
      return {
        properties: { sheetId: 400 + idx, title: t, gridProperties: { rowCount: 350, columnCount: 80 } },
        values: vals,
        formulas: forms,
        notes,
        formats,
      };
    });
    rawSheets.__setBook(clientSheetId, { properties: { title: clientName }, sheets: bookSheets });
    await seedSheetBridgeBaselineFromSheetSeed({ clientId, clientName, clientSheetId }, seedGrids);

    // Update DB: flip Sundry expenses (row 154) delivery_pct -> 1 so outbound writes E154
    await supabase
      .from("pulse_outgoing_items")
      .update({
        delivery_pct: 1,
        raw_scalars: { "0": "Sundry expenses", "1": "No", "2": "Curr", "3": "Curr", "4": 1 },
        updated_at: new Date().toISOString(),
      })
      .eq("id", expRow154Id);

    const callsStart = rawSheets.__calls.length;
    const syncRes = await checkAndSyncClientSheetBridge(clientName, { direction: "both", force: true });
    assert.ok(!syncRes.skipped && !syncRes.error, `Bridge error: ${JSON.stringify(syncRes)}`);

    const recentCalls = rawSheets.__calls.slice(callsStart);
    const valWrites = recentCalls
      .filter((c) => c.method === "values.batchUpdate")
      .flatMap((c) => c.params?.requestBody?.data || []);
    const e154Write = valWrites.find((d) => d.range === "Outgoings!E154");
    assert.ok(e154Write, "Expected outbound write to Outgoings!E154");
    assert.equal(e154Write.values?.[0]?.[0], "100%", "Outbound write must send '100%' instead of raw 1");

    const book = rawSheets.__getBook(clientSheetId);
    const outTab = book.sheets.find((s) => s.properties.title === "Outgoings");
    assert.equal(outTab.values[153][4], 1, "Google Sheets USER_ENTERED stores numeric 1 for '100%'");
    assert.deepEqual(outTab.formats["153:4"]?.numberFormat, { type: "PERCENT", pattern: "0%" });
    assert.deepEqual(outTab.formats["154:4"]?.numberFormat, { type: "PERCENT", pattern: "0%" });
    assert.deepEqual(outTab.formats["155:4"]?.numberFormat, { type: "PERCENT", pattern: "0%" });
    assert.deepEqual(outTab.formats["22:4"]?.numberFormat, { type: "PERCENT", pattern: "0%" });
    assert.deepEqual(outTab.formats["15:4"]?.numberFormat, { type: "PERCENT", pattern: "0.00%" });
    assert.deepEqual(outTab.formats["262:4"]?.numberFormat, { type: "NUMBER" });

    // Next sync must be 100% idempotent (zero values.batchUpdate, zero repeatCell)
    const callsBeforeIdle = rawSheets.__calls.length;
    const idleRes = await checkAndSyncClientSheetBridge(clientName, { direction: "both", force: true });
    assert.ok(!idleRes.skipped && !idleRes.error);
    const idleCalls = rawSheets.__calls.slice(callsBeforeIdle);
    assert.equal(idleCalls.filter((c) => c.method === "values.batchUpdate").length, 0);
    const idleRepeatCells = idleCalls
      .filter((c) => c.method === "spreadsheets.batchUpdate")
      .flatMap((c) => c.params?.requestBody?.requests || [])
      .filter((r) => Boolean(r.repeatCell));
    assert.equal(idleRepeatCells.length, 0);

    // Verify pushSupabaseClientToSheet also heals a newly unformatted Col E cell & writes "0%"
    delete outTab.formats["153:4"];
    await supabase
      .from("pulse_outgoing_items")
      .update({
        delivery_pct: 0,
        raw_scalars: { "0": "Sundry expenses", "1": "No", "2": "Curr", "3": "Curr", "4": 0 },
        updated_at: new Date().toISOString(),
      })
      .eq("id", expRow154Id);

    const callsBeforePush = rawSheets.__calls.length;
    const pushRes = await pushSupabaseClientToSheet(clientName, { tabs: ["Outgoings"] });
    assert.equal(pushRes.success, true);
    const pushCalls = rawSheets.__calls.slice(callsBeforePush);
    const pushWrites = pushCalls
      .filter((c) => c.method === "values.batchUpdate")
      .flatMap((c) => c.params?.requestBody?.data || []);
    assert.equal(pushWrites.find((d) => d.range === "Outgoings!E154")?.values?.[0]?.[0], "0%");
    assert.deepEqual(outTab.formats["153:4"]?.numberFormat, { type: "PERCENT", pattern: "0%" });
  });
});
