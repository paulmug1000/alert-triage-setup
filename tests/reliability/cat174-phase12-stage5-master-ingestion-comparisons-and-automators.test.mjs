/**
 * Reliability Suite Cat174:
 * Phase 12 Stage 5 — Pure-entity master ingestion, comparisons, TimeComp,
 * quarantine overflow, unpinned Outgoings overflow & Watchdog Check #24.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  parseCrmDealsFromGrids,
  synthesizeAccountingInvoiceRow,
  synthesizeDirectCostRow,
  synthesizePlLineRow,
  synthesizeCrmDealRow,
  synthesizeTimeEntryRow,
} from "../../services/relationalMasterService.js";
import {
  reconcileConfiguredAndSavedBankAccounts,
  enrichBreakdownAccountsWithConfiguredIds,
} from "../../utils/bankAccountMatchHelpers.js";
import { hasTimeCompIncludeColumn_ } from "../../services/relationalMasterPlTimeService.js";
import { readTypedOrGridKeyInfo } from "../../services/nativeConnectorUtils.js";
import { extractQuarantinedNamesFromGrid } from "../../services/plQuarantineService.js";
import { buildOutgoingsMatricesFromRepo_ } from "../../services/automators/pureOutgoingsAutomatorService.js";
import { extractUncappedQuarantinedPlCategories_ } from "../../services/proactiveEntityChecks.js";
import {
  auditPhase12Stage5MasterAndAutomatorsIntegrity,
  filterActiveCrmUnchangedPullMutationLoops_,
  filterActiveCircuitBreakerTrips_,
  filterActiveSyncFailures_,
  extractHealTimeoutSeq_,
  getSystemHealthSummary,
  invalidateSystemHealthCache,
} from "../../services/systemHealthWatchdog.js";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { makeSyntheticUuid, makeClientRowRecord } from "./fixtures/format-v2-snapshots.mjs";
import { redisClient } from "../../services/redisClient.js";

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

  test("Cat174.7: parseCrmDealsFromGrids avoids row-gap shift, synthesizers preserve numeric/N/A/blank rows, and Watchdog catches drift", async () => {
    // 1. DataFromCRM with deleted Row 6 gap + compacted CRMList must match by ID, never r + 2
    const dataFromCrmGrid = [
      ["ID", "Name", "Description", "Client (Party)", "Status (Milestone)", "Value", "Currency", "Probability %"],
      [20793397, "Workshop 2", "Workshop 2 desc", "Bentry Infrastructure", "New", 5000, "GBP", "10%"],
      [], // deleted row gap
      [20793453, "Additional work", "Proactive work", "Bentry Infrastructure", "Won", 2400, "GBP", "100%"],
      [20985599, "Events 2027", "Planning events", "SpecterOps", "Meeting", 60000, "GBP", "30%"],
    ];
    const crmListGrid = [
      [],
      [],
      [],
      ["Bentry Infrastructure", "Workshop 2 desc", "20793397", 5000, 0, "46356", "46417", 0.1, "New", "Project", "", "", ""],
      ["Bentry Infrastructure", "Proactive work", "20793453", 2400, 0, "46326", "46387", 1, "Won", "Project", "", "", ""],
      ["SpecterOps", "Planning events", "20985599", 60000, 0, "46398", "46457", 0.3, "Meeting", "Project", "", "", ""],
    ];
    const parsedCrm = parseCrmDealsFromGrids({
      clientId: "c1",
      clientName: "The Anteroom",
      dataFromCrmGrid,
      crmListGrid,
    });
    assert.equal(parsedCrm.rows.length, 3);
    assert.equal(parsedCrm.rows[1].external_id, "20793453");
    assert.equal(parsedCrm.rows[1].project_code, "20793453");
    assert.equal(parsedCrm.rows[1].revenue, 2400);
    assert.equal(parsedCrm.rows[2].external_id, "20985599");
    assert.equal(parsedCrm.rows[2].project_code, "20985599");
    assert.equal(parsedCrm.rows[2].revenue, 60000);

    // 2. synthesizeDirectCostRow must NOT overwrite numeric Amount Due/Paid with ACCPAY/UUID on legacy 14-col jnl_headers
    const legacy14Headers = [
      "Date", "Description", "Net (Excl VAT)", "VAT", "Gross (Incl VAT)", "Reference",
      "Account Name", "Status", "Transaction ID", "Date Paid", "Currency Code",
      "Currency Rate", "SourceType", "Source ID",
    ];
    const dirRaw15 = [
      46360, "Subcontractor", 3412.5, 0, 3412.5, "5", "321 - Subcontractors", "AUTHORISED",
      "923421a8-b0b6-4db0-a766-58c3404ae946", "", "GBP", 1, 3412.5, 0, 46375,
    ];
    const synthDir = synthesizeDirectCostRow(
      {
        txn_date: "46360",
        description: "Subcontractor",
        net_amount: 3412.5,
        vat_amount: 0,
        gross_amount: 3412.5,
        reference: "5",
        account_name: "321 - Subcontractors",
        status: "AUTHORISED",
        external_id: "923421a8-b0b6-4db0-a766-58c3404ae946",
        paid_date: "",
        currency_code: "GBP",
        currency_rate: 1,
        amount_due: 3412.5,
        amount_paid: 0,
        due_date: "46375",
        source_type: "ACCPAY",
        source_id: "e662ec48-6ed0-41ec-854c-957004458f47",
        raw_row: dirRaw15,
      },
      legacy14Headers
    );
    assert.equal(synthDir[12], 3412.5);
    assert.equal(synthDir[13], 0);
    assert.equal(synthDir[14], 46375);

    // 3. synthesizeTimeEntryRow preserves blank staff_config rows and "N/A" cost markers
    const blankStaff = synthesizeTimeEntryRow({
      entry_kind: "staff_config",
      staff_name: "",
      fte: 1,
      util_target_pct: 0,
      days_pattern: "",
      is_included: true,
      raw_row: ["", "", "", "", ""],
    });
    assert.deepEqual(blankStaff, ["", "", "", "", ""]);

    const projHeaders = [
      "Month", "Project Name", "Client", "Status", "Hours Logged", "Budget Hours",
      "Value Logged", "Budget", "Visibility", "Cost Billable", "Cost Non-Billable",
    ];
    const synthProj = synthesizeTimeEntryRow(
      {
        entry_kind: "project_month",
        month_date: "2026-10",
        job_label: "Website",
        client_label: "Acme",
        status: "Active",
        hours_logged: 10,
        budget_hours: 0,
        billable_amount: 1000,
        budget_amount: 0,
        visibility: "Public",
        billable_cost: 0,
        non_billable_cost: 0,
        raw_row: ["2026-10", "Website", "Acme", "Active", 10, 0, 1000, 0, "Public", "N/A", "N/A"],
      },
      projHeaders
    );
    assert.equal(synthProj[9], "N/A");
    assert.equal(synthProj[10], "N/A");

    // 4. Watchdog Check #24 catches both synthesizerDriftCount and misalignedCrmDealsCount
    const mockTables = {
      clients: [{ id: "c1", client_name: "Drift Co", status: "Active", metadata: {} }],
      accounting_invoices: [],
      accounting_direct_costs: [],
      accounting_pl_lines: [
        {
          id: "pl-1",
          client_id: "c1",
          source_tab: "PLFromApp",
          account_name: "Corrupted Name",
          monthly_amounts: [999],
          raw_row: ["Original Name", 100],
        },
      ],
      crm_deals_raw: [
        {
          id: "crm-1",
          client_id: "c1",
          sheet_row_num: 7,
          external_id: "20793397",
          company_name: "Bentry Infrastructure",
          deal_name: "Proactive work",
          project_code: "20793453",
          revenue: 60000,
          likelihood: "0.3",
          status: "New",
          crm_list_row: ["Bentry Infrastructure", "Proactive work", "20793453", 60000],
          raw_row: [20793397, "Workshop 2", "Workshop 2 desc", "Bentry Infrastructure", "New", 5000],
        },
      ],
      time_entries_raw: [],
      pulse_discrepancies: [],
      pulse_jobs: [],
      tenant_key_info: [
        {
          client_id: "c1",
          connector_state: {
            crm_raw_headers: ["ID", "Name", "Description", "Client (Party)", "Status (Milestone)", "Value"],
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
    const wdRes = await auditPhase12Stage5MasterAndAutomatorsIntegrity({
      supabase: { from: makeBuilder },
    });
    assert.equal(wdRes.ok, false);
    assert.ok(wdRes.summary.synthesizerDriftCount >= 1);
    assert.equal(wdRes.summary.misalignedCrmDealsCount, 1);

    // 5. eomNarrativeService respects QuickBooks sign convention
    const narrSrc = fs.readFileSync(path.join(ROOT, "services/eomNarrativeService.js"), "utf8");
    assert.ok(narrSrc.includes("const isQbPeriod = /quickbooks/i.test("));
    assert.ok(narrSrc.includes("(Number(it.out_amount) || 0) - (Number(it.in_amount) || 0)"));
  });

  test("Cat174.8: bankAccountMatchHelpers prioritizes Xero accountId, prevents ID conflicts, and preserves legacy rows", () => {
    // 1. Xero accountId wins even after complete account rename
    const idRec = reconcileConfiguredAndSavedBankAccounts({
      configuredAccounts: [{ id: "xero-1", name: "Renamed Primary Bank", accountRole: "operating" }],
      savedAccounts: [{ accountId: "xero-1", name: "Old Name", amount: 1234.56 }],
    });
    assert.equal(idRec.matchedRows[0].hasSavedAmount, true);
    assert.equal(idRec.matchedRows[0].amount, 1234.56);
    assert.equal(idRec.unmatchedSavedRows.length, 0);

    // 2. Conflicting non-empty accountIds NEVER match even when names are identical
    const conflictRec = reconcileConfiguredAndSavedBankAccounts({
      configuredAccounts: [{ id: "xero-a", name: "Current Account", accountRole: "operating" }],
      savedAccounts: [{ accountId: "xero-b", name: "Current Account", amount: 500 }],
    });
    assert.equal(conflictRec.matchedRows[0].hasSavedAmount, false);
    assert.equal(conflictRec.unmatchedSavedRows.length, 1);
    assert.equal(conflictRec.unmatchedSavedRows[0].amount, 500);

    // 3. Eleven 2026-11 legacy blank-ID scenario
    const elevenCfg = [
      { id: "623235a6-d735-4693-b10d-026df419a1f1", name: "Tide Business Bank Account (Primary)", accountRole: "operating" },
      { id: "c4b18784-a3e9-4019-a240-bff2740993eb", name: "Revolut Business", accountRole: "operating" },
      { id: "83c51ebb-e5b0-4e05-a71a-29a20f6de311", name: "Virgin Money Business Savings", accountRole: "operating" },
      { id: "0a978649-cc87-4fab-8071-592f9bcdb715", name: "Capital on Tap Account", accountRole: "tax_reserve" },
    ];
    const elevenSaved = [
      { name: "Tide Business Account (Primary)", accountId: "", amount: 26782.63 },
      { name: "Revolut Business", accountId: "", amount: 51023.55 },
      { name: "High interest savings for cash overflow (not yet set up!)", accountId: "", amount: 30000 },
    ];
    const elevenRec = reconcileConfiguredAndSavedBankAccounts({
      configuredAccounts: elevenCfg,
      savedAccounts: elevenSaved,
    });
    assert.equal(elevenRec.matchedRows[0].amount, 26782.63);
    assert.equal(elevenRec.matchedRows[1].amount, 51023.55);
    assert.equal(elevenRec.matchedRows[2].hasSavedAmount, false);
    assert.equal(elevenRec.matchedRows[3].hasSavedAmount, false);
    assert.equal(elevenRec.unmatchedSavedRows.length, 1);
    assert.equal(elevenRec.unmatchedSavedRows[0].amount, 30000);

    // 4. Single operating account legacy blank-ID fallback ("Main", "Balance", "HSBC")
    const singleRec = reconcileConfiguredAndSavedBankAccounts({
      configuredAccounts: [
        { id: "acc-1", name: "Starling Bank", accountRole: "operating" },
        { id: "acc-tax", name: "Tax Pot", accountRole: "tax_reserve" },
      ],
      savedAccounts: [{ name: "Main", accountId: "", amount: 20117.57 }],
    });
    assert.equal(singleRec.matchedRows[0].amount, 20117.57);
    assert.equal(singleRec.matchedRows[1].hasSavedAmount, false);
    assert.equal(singleRec.unmatchedSavedRows.length, 0);

    // 5. enrichBreakdownAccountsWithConfiguredIds stamps Xero accountId and accountRole
    const enriched = enrichBreakdownAccountsWithConfiguredIds(elevenSaved, elevenCfg);
    assert.equal(enriched[0].accountId, "623235a6-d735-4693-b10d-026df419a1f1");
    assert.equal(enriched[0].accountRole, "operating");
    assert.equal(enriched[1].accountId, "c4b18784-a3e9-4019-a240-bff2740993eb");
    assert.equal(enriched[2].accountId, "");
  });

  test("Cat174.9: Watchdog Check #24b, #3, #11, and #2 auto-recover immediately on clean subsequent runs", async () => {
    const liveSet = new Set(["alpha co", "beta co", "gamma co"]);
    const baseLoopLogs = [
      {
        client_name: "Alpha Co",
        logged_at: "2026-12-21T08:20:31.729Z",
        summary: "CRM Updated",
        details: [
          "[CRM Download]",
          "• No new or updated opportunities.",
          "Updated Pipeline: Row 7, A - rev: 60000 -> 5000",
          "Updated Pipeline: Row 9, B - rev: 24000 -> 2500",
          "[Pipeline] Updated: Row 4, C - rev: 5000 -> 2400",
        ].join("\n"),
      },
      {
        client_name: "Alpha Co",
        logged_at: "2026-12-21T06:20:20.366Z",
        summary: "CRM Updated",
        details: [
          "[CRM Download]",
          "• No new or updated opportunities.",
          "Updated Pipeline: Row 7, A - rev: 2500 -> 60000",
          "Updated Pipeline: Row 9, B - rev: 5000 -> 24000",
          "[Pipeline] Updated: Row 4, C - rev: 60000 -> 5000",
        ].join("\n"),
      },
      {
        client_name: "Alpha Co",
        logged_at: "2026-12-21T04:20:23.028Z",
        summary: "CRM Updated",
        details: [
          "[CRM Download]",
          "• No new or updated opportunities.",
          "Copied Pipeline Project to Confirmed: Code Tech [20793475]",
        ].join("\n"),
      },
    ];

    // 1. Active loop detected (including [Pipeline] Updated: and Copied Pipeline Project to Confirmed:)
    const activeLoops = filterActiveCrmUnchangedPullMutationLoops_({
      crmAutoLogs: baseLoopLogs,
      liveClientNames: liveSet,
    });
    assert.deepEqual(activeLoops, [["Alpha Co", 3]]);

    // 2. Intervening error run or changed-pull bulk mutation must NOT clear an active loop;
    //    legitimate changed-pull bulk imports (Beta Co) must NOT false-positive.
    const withInterveningNoise = [
      {
        client_name: "Alpha Co",
        logged_at: "2026-12-21T09:10:00.000Z",
        summary: "Error: CRM Preflight Check",
        details: "Error: CRM Preflight Check - temporary timeout",
      },
      {
        client_name: "Alpha Co",
        logged_at: "2026-12-21T08:55:00.000Z",
        summary: "CRM Updated",
        details: [
          "[CRM Download]",
          "• Updated 4 opportunities.",
          "Updated Pipeline: Row 1, X",
          "Updated Pipeline: Row 2, Y",
          "Updated Pipeline: Row 3, Z",
        ].join("\n"),
      },
      {
        client_name: "Beta Co",
        logged_at: "2026-12-21T08:30:00.000Z",
        summary: "CRM Updated",
        details: "[CRM Download]\n• Updated 5 opportunities.\nCreated New Confirmed Job: Big Deal",
      },
      {
        client_name: "Beta Co",
        logged_at: "2026-12-21T06:30:00.000Z",
        summary: "CRM Updated",
        details: "[CRM Download]\n• Updated 4 opportunities.\nCreated New Confirmed Job: Another Deal",
      },
      ...baseLoopLogs,
    ];
    assert.deepEqual(
      filterActiveCrmUnchangedPullMutationLoops_({
        crmAutoLogs: withInterveningNoise,
        liveClientNames: liveSet,
      }),
      [["Alpha Co", 3]]
    );

    // 3. Subsequent clean CRM run immediately clears Alpha Co even inside the 12h lookback window
    const withCleanRecovery = [
      {
        client_name: "Alpha Co",
        logged_at: "2026-12-21T10:20:00.000Z",
        summary: "CRM Checked",
        details: "[CRM Download]\n• No new or updated opportunities.\nNo updates found in Pipeline or Confirmed.",
      },
      ...baseLoopLogs,
    ];
    assert.deepEqual(
      filterActiveCrmUnchangedPullMutationLoops_({
        crmAutoLogs: withCleanRecovery,
        liveClientNames: liveSet,
      }),
      []
    );

    // 4. Sibling recovery: outgoings_push circuit breaker & Outgoings Sequence Timeout recover on Expense/All automator run
    assert.equal(extractHealTimeoutSeq_("Error: Outgoings Sequence Timeout"), "outgoings");
    const nowMs = Date.parse("2026-12-21T10:30:00.000Z");
    const tripAt = "2026-12-21T08:00:00.000Z";
    const recoverExpenseAt = "2026-12-21T09:00:00.000Z";
    const recoverBareAt = "2026-12-21T09:15:00.000Z";
    assert.equal(
      filterActiveCircuitBreakerTrips_({
        now: nowMs,
        liveClientNames: liveSet,
        recentTrips: [
          { at: tripAt, clientName: "Alpha Co", subsystem: "outgoings_push", reason: "push aborted" },
          { at: tripAt, clientName: "Beta Co", subsystem: "outgoings_push", reason: "push aborted" },
        ],
        execLogs: [
          {
            client_name: "Alpha Co",
            function_name: "runAgencyAutomator (Expense)",
            status: "Completed",
            summary: "EXPENSES: OK",
            executed_at: recoverExpenseAt,
          },
          {
            client_name: "Beta Co",
            function_name: "runAgencyAutomator",
            status: "Completed",
            summary: "Completed",
            executed_at: recoverBareAt,
          },
        ],
      }).length,
      0
    );

    assert.deepEqual(
      filterActiveSyncFailures_({
        liveClientNames: liveSet,
        execLogs: [
          {
            client_name: "Alpha Co",
            function_name: "healStaleAutomatorLocks_",
            status: "Failed",
            summary: "Error: Outgoings Sequence Timeout",
            executed_at: tripAt,
          },
          {
            client_name: "Alpha Co",
            function_name: "runAgencyAutomator (Expense)",
            status: "Completed",
            summary: "EXPENSES: OK",
            executed_at: recoverExpenseAt,
          },
        ],
      }),
      []
    );

    // 5. End-to-end getSystemHealthSummary: Check #2 ignores superseded triage_refresh_status error
    //    AND Check #24b is cleared by clean 10:20 CRM run.
    const clientId = makeSyntheticUuid(17491);
    const oldErrIso = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const freshCleanIso = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    resetOfflineHarness({
      supabaseOptions: { strictSchema: true },
      supabaseSeed: {
        clients: [
          makeClientRowRecord({
            clientId,
            clientName: "Alpha Co",
            clientSheetId: "sb-client-alpha1749",
            masterSheetId: "sb-master-alpha1749",
            modes: { sheet_bridge_mode: "off" },
          }),
        ],
        client_setup_state: [{ client_name: "Alpha Co", setup_status: "live" }],
        pulse_automation_logs: [
          {
            id: makeSyntheticUuid(17492),
            client_id: clientId,
            client_name: "Alpha Co",
            category: "CRM",
            logged_at: freshCleanIso,
            summary: "CRM Checked",
            details: "[CRM Download]\n• No new or updated opportunities.\nNo updates found in Pipeline or Confirmed.",
          },
          {
            id: makeSyntheticUuid(17493),
            client_id: clientId,
            client_name: "Alpha Co",
            category: "CRM",
            logged_at: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
            summary: "CRM Updated",
            details: "[CRM Download]\n• No new or updated opportunities.\nCopied Pipeline Project to Confirmed: Old Deal",
          },
          {
            id: makeSyntheticUuid(17494),
            client_id: clientId,
            client_name: "Alpha Co",
            category: "CRM",
            logged_at: new Date(Date.now() - 4 * 3600 * 1000).toISOString(),
            summary: "CRM Updated",
            details: "[CRM Download]\n• No new or updated opportunities.\nCopied Pipeline Project to Confirmed: Old Deal 2",
          },
        ],
        system_config: [
          { key: "supabase_cron_clock", value: { lastWebhookReceivedAt: freshCleanIso } },
          { key: "parity_monitor_telemetry", value: { lastCompletedAt: freshCleanIso, lastStatus: "success" } },
          { key: "system_integrity_telemetry", value: { checkedAt: freshCleanIso, telemetryErrors: [] } },
          {
            key: "system_watchdog_sweep_telemetry",
            value: {
              lastRunAt: freshCleanIso,
              lastFullSuccessAt: freshCleanIso,
              lastRunErrorsCount: 0,
              lastRunCompletedFull: true,
              lastRunClientsChecked: 1,
              lastRunExpectedClients: 1,
            },
          },
          { key: "system_watchdog_state", value: { activeIncidents: {}, transientCounts: {} } },
        ],
      },
    });
    if (redisClient?.isOpen) {
      await redisClient.set("triage_precomputed", JSON.stringify({ computedAt: freshCleanIso }));
      await redisClient.set(
        "pulse:triage_refresh_status",
        JSON.stringify({ status: "error", error: "Transient stale error", updatedAt: oldErrIso })
      );
    }
    invalidateSystemHealthCache();
    const summary = await getSystemHealthSummary({ bypassCache: true });
    assert.equal(summary.issues.find((i) => i.id === "flag_sweep_health"), undefined);
    assert.equal(summary.issues.find((i) => i.id === "crm_unchanged_pull_mutation_loop"), undefined);
  });
}
