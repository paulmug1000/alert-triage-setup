/**
 * Reliability Suite Cat174:
 * Phase 12 Stage 5 — Pure-entity master ingestion, comparisons, TimeComp,
 * quarantine overflow, unpinned Outgoings overflow & Watchdog Check #24.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  synthesizeAccountingInvoiceRow,
  synthesizeDirectCostRow,
  synthesizePlLineRow,
  synthesizeCrmDealRow,
  synthesizeTimeEntryRow,
} from "../../services/relationalMasterService.js";
import { hasTimeCompIncludeColumn_ } from "../../services/relationalMasterPlTimeService.js";
import { readTypedOrGridKeyInfo } from "../../services/nativeConnectorUtils.js";
import { extractQuarantinedNamesFromGrid } from "../../services/plQuarantineService.js";
import { buildOutgoingsMatricesFromRepo_ } from "../../services/automators/pureOutgoingsAutomatorService.js";
import { extractUncappedQuarantinedPlCategories_ } from "../../services/proactiveEntityChecks.js";
import { auditPhase12Stage5MasterAndAutomatorsIntegrity } from "../../services/systemHealthWatchdog.js";

const ROOT = process.cwd();

export function runTests(test) {
  test("Cat174.1: All 5 master synthesizers prefer typed SQL columns over stale raw_row and emit credit_note_meta", () => {
    const invRow = synthesizeAccountingInvoiceRow({
      record_kind: "invoice",
      external_id: "inv-1",
      contact_name: "Updated Client",
      invoice_number: "INV-101",
      reference: "New Ref",
      invoice_type: "ACCRECCREDIT",
      issue_date: "2025-05-01",
      due_date: "2025-05-31",
      status: "PAID",
      amount_due: 0,
      amount_paid: 1200,
      total: 1200,
      fully_paid_date: "2025-05-10",
      sent_to_contact: "true",
      sub_total: 1000,
      tax_total: 200,
      currency_code: "USD",
      currency_rate: 1.25,
      recharged_amount: 50,
      line_items: [{ desc: "A" }],
      credit_note_meta: { allocatedInvoiceNumbers: ["INV-99"] },
      raw_row: [
        "inv-1", "Stale Client", "INV-100", "Old Ref", "ACCREC",
        "2025-04-01", "2025-04-30", "AUTHORISED", 500, 0, 500,
        "", "", 400, 100, "GBP", 1, 0, "",
      ],
    });
    assert.equal(invRow[1], "Updated Client");
    assert.equal(invRow[2], "INV-101");
    assert.equal(invRow[10], 1200);
    assert.equal(invRow[15], "USD");
    assert.deepEqual(JSON.parse(invRow[19]), { allocatedInvoiceNumbers: ["INV-99"] });

    const dirRow = synthesizeDirectCostRow({
      txn_date: "2025-06-01",
      supplier_name: "New Supplier",
      net_amount: 200,
      vat_amount: 40,
      gross_amount: 240,
      raw_row: ["2025-05-01", "Old Supplier", 100, 20, 120],
    });
    assert.equal(dirRow[1], "New Supplier");
    assert.equal(dirRow[4], 240);

    const plRow = synthesizePlLineRow({
      account_name: "Renamed Account",
      monthly_amounts: [500, 600],
      raw_row: ["Old Account", 100, 200],
    });
    assert.equal(plRow[0], "Renamed Account");
    assert.equal(plRow[1], 500);
    assert.equal(plRow[2], 600);

    // crm_deals_raw.raw_row preserves raw DataFromCRM verbatim (never overwritten by post-CRMList typed columns)
    const crmRow = synthesizeCrmDealRow(
      {
        company_name: "Next 15",
        lead_source: "WBF - Website Benchmark Form",
        likelihood: "0.8",
        raw_row: ["Next 15 ", "Website Benchmark Form", 80],
      },
      ["Company Name", "Lead Source", "Likelihood"]
    );
    assert.deepEqual(crmRow, ["Next 15 ", "Website Benchmark Form", 80]);

    const crmFromPayload = synthesizeCrmDealRow(
      {
        company_name: "Next 15",
        lead_source: "WBF - Website Benchmark Form",
        likelihood: "0.8",
        raw_row: [],
        raw_payload: {
          "Company Name": "Next 15 ",
          "Lead Source": "Website Benchmark Form",
          Likelihood: 80,
        },
      },
      ["Company Name", "Lead Source", "Likelihood"]
    );
    assert.deepEqual(crmFromPayload, ["Next 15 ", "Website Benchmark Form", 80]);

    const timeRow = synthesizeTimeEntryRow({
      entry_kind: "staff_config",
      staff_name: "Alex New",
      fte: 0.8,
      util_target_pct: 0.75,
      days_pattern: "Mon-Thu",
      is_included: false,
      raw_row: ["Alex Old", 1, 0.5, "Mon-Fri", true],
    });
    assert.equal(timeRow[0], "Alex New");
    assert.equal(timeRow[1], 0.8);
    assert.equal(timeRow[4], false);
  });

  test("Cat174.2: readTypedOrGridKeyInfo prefers typed tenant_key_info over grid fallback", () => {
    const grid = [];
    grid[1] = ["", "2024-04-01"];
    assert.equal(
      readTypedOrGridKeyInfo(
        { tki: { fy_start_date: "2025-04-01" }, keyInfoGrid: grid },
        (t) => t.fy_start_date,
        "KeyInfo!B2",
        "fallback"
      ),
      "2025-04-01"
    );
    assert.equal(
      readTypedOrGridKeyInfo(
        { tki: { fy_start_date: "" }, keyInfoGrid: grid },
        (t) => t.fy_start_date,
        "KeyInfo!B2",
        "fallback"
      ),
      "2024-04-01"
    );
  });

  test("Cat174.3: PL quarantine lifts 50-category cap via pl_comp_meta.quarantinedCategories", () => {
    const seedColsAtoE = Array.from({ length: 229 }, () => []);
    for (let r0 = 179; r0 <= 228; r0++) {
      seedColsAtoE[r0] = ["", `Cat ${r0 - 178}`];
    }
    const overflow = ["Overflow Cat 51", "Overflow Cat 52"];
    const names = extractQuarantinedNamesFromGrid({
      plCompSeedColsAtoE: seedColsAtoE,
      plCompQuarantinedCategories: overflow,
    });
    assert.equal(names.length, 52);
    assert.ok(names.includes("Overflow Cat 51"));
    assert.ok(names.includes("Overflow Cat 52"));

    const b180 = Array.from({ length: 55 }, (_, i) => [`B-Cat-${i + 1}`]);
    assert.equal(extractQuarantinedNamesFromGrid({ plCompB180To229: b180 }).length, 55);

    const checkNames = extractUncappedQuarantinedPlCategories_(
      { pl_comp_meta: { seedColsAtoE, quarantinedCategories: overflow } },
      null
    );
    assert.equal(checkNames.length, 52);
  });

  test("Cat174.4: buildOutgoingsMatricesFromRepo_ keeps unpinned overflow items beyond fixed slot ranges", () => {
    const outgoingItems = [];
    for (let r = 126; r <= 224; r++) {
      outgoingItems.push({
        id: `exp-${r}`,
        section: "expense",
        sheet_row_num: r,
        name: `Expense ${r}`,
        raw_scalars: { 0: `Expense ${r}` },
        monthly_amounts: {},
        monthly_ym_amounts: {},
      });
    }
    outgoingItems.push({
      id: "exp-overflow-1",
      section: "expense",
      sheet_row_num: null,
      name: "Overflow Expense 1",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      raw_scalars: { 0: "Stale Name" },
      monthly_amounts: {},
      monthly_ym_amounts: {},
    });

    const repo = {
      outgoingItems,
      nbToFindRow: {},
      getYmForColIdx: () => null,
      getColIdxForYm: () => null,
    };
    const res = buildOutgoingsMatricesFromRepo_(repo);
    assert.ok(res.slotByItemId.has("exp-overflow-1"), "overflow unpinned item must be assigned a virtual slot");
    const slotRow = res.slotByItemId.get("exp-overflow-1");
    assert.ok(slotRow >= 320, `expected virtual overflow row >= 320, got ${slotRow}`);
    assert.equal(res.virtualOverflowSectionByRow.get(slotRow), "expense");
    assert.equal(res.values[slotRow - 1][0], "Overflow Expense 1", "typed name must win over stale raw_scalars");
  });

  test("Cat174.5: Stage 5 lifts TimeComp, comparison, nativeOutgoingsSync & seed config caps", () => {
    const tc = Array.from({ length: 65 }, () => []);
    tc[63] = ["Overflow Staff", 1, 0.7, "Mon-Fri", true];
    tc._maxStaffRow0 = 63;
    assert.equal(hasTimeCompIncludeColumn_(tc), true);

    const compSrc = fs.readFileSync(path.join(ROOT, "services/relationalComparisonEngine.js"), "utf8");
    assert.ok(compSrc.includes("250000"), "invApp row limit must be lifted to 250000");
    assert.ok(compSrc.includes("maxPlacedRow + 100"), "dmLimitR/efLimitR must scale past fixed template rows");
    assert.ok(compSrc.includes("synthesizeAccountingInvoiceRow(rec, rawInvHeaders)"));
    assert.ok(compSrc.includes("synthesizeDirectCostRow(rec, rawJnlHeaders)"));
    assert.ok(compSrc.includes("synthesizeCrmDealRow(rec, rawCrmHeaders)"));

    const syncSrc = fs.readFileSync(path.join(ROOT, "services/nativeOutgoingsSyncService.js"), "utf8");
    assert.ok(!syncSrc.includes("Math.min(rGrid.length, 60)"), "Outgoings Row 300 unreconciled cap must be lifted");

    const adminSrc = fs.readFileSync(path.join(ROOT, "services/masterEngineAdminService.js"), "utf8");
    assert.ok(adminSrc.includes("crm_list_config:"), "seedNewClientTemplatesToSupabase must seed crm_list_config");
    assert.ok(adminSrc.includes("crm_comp_controls:"), "seedNewClientTemplatesToSupabase must seed crm_comp_controls");

    const calcSrc = fs.readFileSync(path.join(ROOT, "services/calcEngine/pureRelationalCalcEngine.js"), "utf8");
    assert.ok(calcSrc.includes("storedDagV >= 3"), "computePipelineBridge3SlotAdjustedGrids must gate Decision #1 on storedDagV >= 3");
    assert.ok(calcSrc.includes("storedDagV >= 4"), "computePipelineBridge3SlotAdjustedGrids must gate Decision #3 on storedDagV >= 4");
  });

  test("Cat174.6: Watchdog Check #24 & auditPhase12Stage5MasterAndAutomatorsIntegrity detect missing credit_note_meta and invalid discrepancies", async () => {
    const mockTables = {
      clients: [
        { id: "c1", client_name: "Alpha Co", status: "Active", metadata: {} },
      ],
      accounting_invoices: [
        {
          id: "inv-ok",
          client_id: "c1",
          credit_note_meta: { allocatedInvoiceNumbers: ["INV-1"] },
          raw_row: [],
        },
        {
          id: "inv-miss",
          client_id: "c1",
          credit_note_meta: null,
          raw_row: Array.from({ length: 20 }, (_, i) => (i === 19 ? JSON.stringify({ allocatedInvoiceNumbers: ["INV-2"] }) : "")),
        },
      ],
      time_entries_raw: Array.from({ length: 53 }, (_, i) => ({
        id: `t-${i}`,
        client_id: "c1",
        entry_kind: "staff_config",
        sheet_row_num: 12 + i,
        staff_name: `Staff ${i + 1}`,
      })),
      pulse_discrepancies: [
        { id: "d-bad", client_id: "c1", domain: "bogus", side: "app_vs_pulse", row_index: 1 },
      ],
      pulse_jobs: [],
      tenant_key_info: [
        {
          client_id: "c1",
          connector_state: {
            pl_comp_meta: {
              seedColsAtoE: Array.from({ length: 180 }, (_, r) => (r === 179 ? ["", "Q1"] : [])),
              quarantinedCategories: ["Q-Overflow-1"],
            },
          },
        },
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
    const res = await auditPhase12Stage5MasterAndAutomatorsIntegrity({
      supabase: { from: makeBuilder },
    });
    assert.equal(res.ok, false);
    assert.equal(res.summary.typedCreditNoteMetaCount, 1);
    assert.equal(res.summary.missingTypedCreditNoteMetaCount, 1);
    assert.equal(res.summary.invalidDiscrepancyCount, 1);
    assert.equal(res.summary.timeCompStaffCount, 53);
    assert.equal(res.summary.overflowTimeCompClientsCount, 1);
    assert.equal(res.summary.quarantinedPlCategoriesCount, 2);
    assert.equal(res.summary.overflowQuarantinedPlCategoriesCount, 1);
    assert.equal(res.results[0].matched, false);

    const wdSrc = fs.readFileSync(path.join(ROOT, "services/systemHealthWatchdog.js"), "utf8");
    assert.ok(wdSrc.includes("phase12_stage5_master_automators_integrity"));
    const notifSrc = fs.readFileSync(path.join(ROOT, "services/dailyAlertsNotifier.js"), "utf8");
    assert.ok(notifSrc.includes("Master ingestion, comparisons & automators"));
  });
}
