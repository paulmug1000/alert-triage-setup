/**
 * Reliability Suite Cat175:
 * Phase 12 Stage 6 — Pure-entity bank reconciliation, uncapped CZ:DA P&L adds,
 * uncapped learning map & breakdowns, FY4+ Cashflow Recon formulas, direct SQL
 * recon fast paths & Watchdog Check #25.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { recomputeReconTabFormulasSync_ } from "../../services/masterEngineCore.js";
import {
  computeReconLearningMapFromItems,
  recomputeReconPeriodSummaryFromItems_,
} from "../../services/relationalReconService.js";
import { hydrateLiveReconPeriodGrid } from "../../services/relationalReconLiveService.js";
import {
  resolveReconCol_,
  synthesizeReconFormulaFromSpec_,
} from "../../services/cashflowReconService.js";
import { auditPhase12Stage6ReconIntegrity } from "../../services/systemHealthWatchdog.js";

const ROOT = process.cwd();

export function runTests(test) {
  test("Cat175.1: recomputeReconTabFormulasSync_ handles > 125 unreconciled P&L categories without dropping past row 120", () => {
    const grid = [];
    grid[0] = [];
    grid[0][104] = "Xero";
    for (let i = 0; i < 126; i++) {
      const r0 = 3 + i;
      grid[r0] = [];
      grid[r0][86] = -120; // £120 gross outflow -> -£100 net after VAT
      grid[r0][90] = `Category ${i + 1}`;
      grid[r0][91] = "Yes";
    }
    recomputeReconTabFormulasSync_(grid);
    const czEntries = [];
    for (let r0 = 2; r0 < grid.length; r0++) {
      const name = String(grid[r0]?.[103] || "").trim();
      if (name) czEntries.push({ r0, name, amt: grid[r0][104] });
    }
    assert.equal(czEntries.length, 126, "all 126 unreconciled categories must appear in CZ:DA");
    assert.equal(czEntries[125].amt, 100);
  });

  test("Cat175.2: computeReconLearningMapFromItems learns beyond row 150 and prefers typed columns over stale raw_row", () => {
    const items = [
      {
        month_key: "2611",
        item_type: "reconciled",
        row_index: 225,
        category: "Outgoings",
        out_amount: 250,
        in_amount: 0,
        txn_date: "2026-11-15",
        payee: "AcmeCloud",
        particulars: "hosting",
        reference: "INV-1",
        raw_row: ["", "", "", "StalePayee", "", "", "", "", 0, 0, "", "", "", "", "", "", "Revenue"],
      },
      {
        month_key: "2610",
        item_type: "reconciled",
        row_index: 230,
        category: "Outgoings",
        out_amount: 300,
        in_amount: 0,
        txn_date: "2026-10-15",
        payee: "AcmeCloud",
        particulars: "hosting",
        reference: "INV-2",
        raw_row: [],
      },
    ];
    const rows = computeReconLearningMapFromItems({
      clientId: "c1",
      clientName: "Alpha",
      periodMonthKeys: ["2611", "2610"],
      completedMonthKeys: ["2611", "2610"],
      reconciledItems: items,
    });
    const hit = rows.find((r) => r.match_pattern === "acmecloud");
    assert.ok(hit, "row_index > 150 must be learned");
    assert.equal(hit.category, "Outgoings");
    assert.equal(hit.total_occurrences, 2);
  });

  test("Cat175.3: hydrateLiveReconPeriodGrid exposes uncapped contractors (>40) without clobbering 2D AT48 header", () => {
    const valuesGrid = Array.from({ length: 100 }, () => new Array(70).fill(""));
    valuesGrid[47][45] = "DIRECT_COSTS_HEADER";
    const contractorEntries = Array.from({ length: 45 }, (_, i) => ({
      id: `ce-${i}`,
      outgoing_item_id: "oi-1",
      period_ym: "2026-11",
      vendor_name: `Vendor ${i + 1}`,
      description: `Task ${i + 1}`,
      external_app_id: `BILL-${i + 1}`,
      gross_amount: 100,
      net_amount: 100,
      vat_amount: 0,
      received_date: "2026-11-01",
      days_to_pay: 0,
      status: "AUTHORISED",
    }));
    const outgoingItems = [{
      id: "oi-1",
      section: "contractor",
      name: "Contractor Pool",
      sheet_row_num: 13,
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
    }];
    const outMeta = {};
    hydrateLiveReconPeriodGrid({
      monthKey: "2611",
      valuesGrid,
      cashValuesGrid: [],
      salariesRollups: null,
      jobsBundle: { jobs: [], invoices: [], expenses: [], retainerPeriods: [] },
      inputsBundle: { contractorEntries, outgoingItems },
      tenantKeyInfo: { fy_start_date: "2026-04-01", fy_count: 3 },
      outMeta,
    });
    assert.equal(valuesGrid[47][45], "DIRECT_COSTS_HEADER", "2D AT48 header must never be clobbered");
    assert.equal(outMeta.contractorRows.length, 45);
    assert.equal(outMeta.uncappedPulseBreakdowns.contractors.length, 45);
  });

  test("Cat175.4: resolveReconCol_ & synthesizeReconFormulaFromSpec_ support FY4+ cols beyond AK and periodYm", () => {
    assert.equal(resolveReconCol_(undefined, "AL").colIdx, 37);
    assert.equal(resolveReconCol_(52, "").colLetter, "BA");
    const byYm = resolveReconCol_(undefined, "", {
      periodYm: "2029-05",
      columns: [{ periodYm: "2029-05", colIdx: 38, colLetter: "AM" }],
    });
    assert.equal(byYm.colLetter, "AM");
    assert.equal(
      synthesizeReconFormulaFromSpec_({
        kind: "single_recon",
        actualAmount: 1500,
        baseSheetRow: 20,
        periodYm: "2029-05",
        columns: [{ periodYm: "2029-05", colIdx: 38, colLetter: "AM" }],
      }),
      "=1500.00-AM20"
    );
    assert.equal(
      synthesizeReconFormulaFromSpec_({
        kind: "linked_offset",
        sourceSheetRow: 19,
        targetColLetter: "BA",
      }),
      "=-BA19"
    );
  });

  test("Cat175.5: recomputeReconPeriodSummaryFromItems_ & bankTransactionsService avoid 2D Outgoings/Recon reconstructions", () => {
    const period = {
      id: "p1",
      client_id: "c1",
      client_name: "Alpha",
      month_key: "2611",
      iso_month: "2026-11",
      accounting_platform: "Xero",
      is_complete: false,
      actuals_summary: {},
      pl_adds_json: [],
      row_count: 10,
      period_frame: {
        hasDa1: true,
        headerRows: [[], []],
        sparseCells: [[2, 20, "Outgoings"], [16, 20, "Total"]],
      },
    };
    const items = [
      { id: "i1", item_type: "reconciled", row_index: 3, category: "Outgoings", out_amount: 500, in_amount: 0 },
      { id: "i2", item_type: "unreconciled", row_index: 4, category: "Software", out_amount: 120, in_amount: 0, vat_applies: "Yes", raw_row: ["", "", "", "", "", -120, "", "", "", "Software", "Yes"] },
    ];
    const res = recomputeReconPeriodSummaryFromItems_({
      period,
      items,
      completionOverride: true,
      accountingPlatformOverride: "Xero",
    });
    assert.equal(res.periodRow.is_complete, true);
    assert.equal(res.periodRow.actuals_summary.Outgoings.net, -500);
    assert.equal(res.plAdjustmentRows.length, 1);
    assert.equal(res.plAdjustmentRows[0].account_name, "Software");
    assert.equal(res.plAdjustmentRows[0].amount, 100);

    const bankSrc = fs.readFileSync(path.join(ROOT, "services/bankTransactionsService.js"), "utf8");
    assert.ok(bankSrc.includes("pulse_outgoing_period_transactions"), "bankTransactionsService must query pulse_outgoing_period_transactions directly");
    assert.ok(!bankSrc.includes('reconstructRelationalTabFromBundle(inputsBundle, "Outgoings")'));
    assert.ok(!bankSrc.includes("reconstructRelationalReconTabFromBundle(reconBundle, t)"));
  });

  test("Cat175.6: Watchdog Check #25 & auditPhase12Stage6ReconIntegrity detect orphan period_id, invalid item_type, and pl_adds drift", async () => {
    const mockTables = {
      clients: [{ id: "c1", client_name: "Alpha Co", status: "Active", metadata: {} }],
      bank_recon_periods: [
        {
          id: "p1",
          client_id: "c1",
          month_key: "2611",
          is_complete: true,
          pl_adds_json: [{ accountName: "Software", amount: 100 }, { accountName: "Legal", amount: 250 }],
        },
        {
          id: "p2",
          client_id: "c1",
          month_key: "2607",
          is_complete: true,
          pl_adds_json: [
            { accountName: "Software", amount: 0 },
            { accountName: "Depreciation Expense", amount: 0 },
          ],
        },
      ],
      bank_recon_items: [
        { id: "it-ok", client_id: "c1", period_id: "p1", month_key: "2611", item_type: "reconciled" },
        { id: "it-orphan", client_id: "c1", period_id: "p-missing", month_key: "2611", item_type: "unreconciled" },
        { id: "it-bad", client_id: "c1", period_id: "p1", month_key: "2611", item_type: "bogus_kind" },
      ],
      pulse_pl_adjustments: [
        { id: "a1", client_id: "c1", month_key: "2611", account_name: "Software", amount: 100 },
        { id: "a2", client_id: "c1", month_key: "2607", account_name: "Software", amount: 0 },
      ],
    };
    const makeBuilder = (table) => {
      const rows = [...(mockTables[table] || [])];
      const q = {
        select: () => q,
        order: () => q,
        range: async (from, to) => ({ data: rows.slice(from, to + 1), error: null }),
        then: (resolve, reject) => Promise.resolve({ data: rows, error: null }).then(resolve, reject),
      };
      return q;
    };
    const res = await auditPhase12Stage6ReconIntegrity({ supabase: { from: makeBuilder } });
    assert.equal(res.ok, false);
    assert.equal(res.summary.orphanReconItemFkCount, 1);
    assert.equal(res.summary.invalidReconItemTypeCount, 1);
    assert.equal(res.summary.driftedPlAdjustmentsPeriodsCount, 1);
    assert.equal(res.results[0].matched, false);

    const wdSrc = fs.readFileSync(path.join(ROOT, "services/systemHealthWatchdog.js"), "utf8");
    assert.ok(wdSrc.includes("phase12_stage6_recon_integrity"));
    const notifSrc = fs.readFileSync(path.join(ROOT, "services/dailyAlertsNotifier.js"), "utf8");
    assert.ok(notifSrc.includes("Bank recon & cashflow recon integrity"));
  });
}
