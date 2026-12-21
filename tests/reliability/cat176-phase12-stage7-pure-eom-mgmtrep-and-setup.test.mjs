/**
 * Reliability Suite Cat176:
 * Phase 12 Stage 7 — Pure-relational EoM / MgmtRep reporting, typed-over-raw
 * statements, uncapped overheads/clients/lead sources/TimeComp staff,
 * setup cleanups & Watchdog Check #26.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { buildStatementRawGrid_ } from "../../services/mgmtRepEngine.js";
import { auditPhase12Stage7EomAndSetupIntegrity } from "../../services/systemHealthWatchdog.js";

const ROOT = process.cwd();

export function runTests(test) {
  test("Cat176.1: mgmtRepEngine buildStatementRawGrid_ overlays typed SQL values over stale raw_row and exposes uncapped entities", () => {
    const grid = buildStatementRawGrid_(
      [
        {
          row_index: 4,
          line_label: "Updated Revenue",
          fy1_months: [1000, 2000],
          fy1_total: 3000,
          raw_row: ["Stale Revenue", "", "", "", "", "", 100, 200, "", "", "", "", "", "", "", "", "", "", "", 300],
        },
      ],
      10,
      25,
      { statementKind: "dashboard" }
    );
    assert.equal(grid[3][0], "Updated Revenue");
    assert.equal(grid[3][6], 1000);
    assert.equal(grid[3][7], 2000);
    assert.equal(grid[3][19], 3000);

    const mgmtSrc = fs.readFileSync(path.join(ROOT, "services/mgmtRepEngine.js"), "utf8");
    assert.ok(mgmtSrc.includes("mgmtRepEntities"), "computeNativeMgmtRepForClient must return mgmtRepEntities");
    assert.ok(mgmtSrc.includes("relTki?.lead_sources"), "Section J must read typed relTki.lead_sources");
    assert.ok(mgmtSrc.includes("outOverflowExpenseRows1"), "MgmtRep must track unpinned Outgoings expense overflow");
    assert.ok(mgmtSrc.includes("budOverflowExpenseRows1"), "MgmtRep must track unpinned Budget expense overflow");
  });

  test("Cat176.2: eomReportingControlService removes projectRelationalTabsForBridge in readAndParseOverheadExpenses_ and handles >122 overheads", () => {
    const src = fs.readFileSync(path.join(ROOT, "services/eomReportingControlService.js"), "utf8");
    assert.ok(!src.includes('projectRelationalTabsForBridge(supaCtx, ["Outgoings", "Budget"]'), "must read Outgoings/Budget directly from relational bundle");
    assert.ok(src.includes("computed?.mgmtRepEntities?.overheadTableRows"), "must consume uncapped overheadTableRows");
    assert.ok(src.includes("const loopCount = Math.max(122, rawRows.length)"), "handleEomConfirmOverheadExpenses must iterate beyond 122 rows");
  });

  test("Cat176.3: eomNarrativeService & eomRevenueCheckService lift 160/198 recon caps and 4,999 RevFromApp cap", () => {
    const narrSrc = fs.readFileSync(path.join(ROOT, "services/eomNarrativeService.js"), "utf8");
    assert.ok(narrSrc.includes("pickTypedOverRawValue"), "eomNarrativeService must prefer typed columns over stale raw_row");
    assert.ok(!narrSrc.includes("r0 <= 159"), "160-row unreconciled cap must be removed");
    assert.ok(!narrSrc.includes("r0 <= 199"), "198-row reconciled cap must be removed");

    const revSrc = fs.readFileSync(path.join(ROOT, "services/eomRevenueCheckService.js"), "utf8");
    assert.ok(!revSrc.includes(".slice(1, 5000)"), "RevFromApp 4,999-row cap must be lifted");
  });

  test("Cat176.4: importTools lifts TimeComp 51-staff cap and inserts overflow staff with sheet_row_num: null", () => {
    const src = fs.readFileSync(path.join(ROOT, "services/importTools.js"), "utf8");
    assert.ok(src.includes("tcGrid?._maxStaffRow0"), "handleProcessTimeDocument must read full _maxStaffRow0 range");
    assert.ok(src.includes("insertedOverflowStaffRows"), "writeTimeDataToSheet_ must insert overflow staff separately with sheet_row_num: null");
    assert.ok(src.includes("sheet_row_num: isOverflowStaff ? null : u.sheetRow"));
  });

  test("Cat176.5: Setup services remove 10/6 bank truncation, >14 contractor consolidation & 500-row CRM match cap", () => {
    const cashSrc = fs.readFileSync(path.join(ROOT, "services/cashOpeningService.js"), "utf8");
    assert.ok(!cashSrc.includes("cleanCashDetails.slice(0, 10)"), "must pass full cashDetails to syncBankAccountsToReconKeyInfoGrid");
    assert.ok(!cashSrc.includes("cleanNonCashDetails.slice(0, 6)"), "must pass full nonCashDetails to syncBankAccountsToReconKeyInfoGrid");

    const budSrc = fs.readFileSync(path.join(ROOT, "services/budgetSetupService.js"), "utf8");
    assert.ok(budSrc.includes("if (!usePureRelReads && rawContractors.length > 14)"), "must not consolidate >14 contractors in pure-relational mode");

    const starterSrc = fs.readFileSync(path.join(ROOT, "services/starterPlService.js"), "utf8");
    assert.ok(starterSrc.includes("it.sheet_row_num == null"), "starterPlService must detect unpinned outgoing items");

    const matchSrc = fs.readFileSync(path.join(ROOT, "services/crmPipelineMatchService.js"), "utf8");
    assert.ok(!matchSrc.includes("dfcGrid.slice(0, 500)"), "crmPipelineMatchService must not cap DataFromCRM at 500 rows");

    const suggSrc = fs.readFileSync(path.join(ROOT, "services/crmSuggestionsService.js"), "utf8");
    assert.ok(suggSrc.includes("hasTkiMappings"), "crmSuggestionsService must prefer typed tki.crm_field_mappings");
  });

  test("Cat176.6: Watchdog Check #26 & auditPhase12Stage7EomAndSetupIntegrity detect untyped Year0 BD:BQ and truncated bank details", async () => {
    const mockTables = {
      clients: [{ id: "c1", client_name: "Alpha Co", status: "Active", metadata: {} }],
      pulse_year0_lines: [
        {
          id: "y1",
          client_id: "c1",
          row_index: 35,
          breakdown_label: "Div",
          breakdown_months: [100, 100],
          breakdown_total: 200,
          raw_row: [],
        },
        {
          id: "y2",
          client_id: "c1",
          row_index: 49,
          breakdown_label: "",
          breakdown_months: [],
          breakdown_total: null,
          raw_row: Array.from({ length: 69 }, (_, idx) => (idx === 56 ? 500 : "")),
        },
      ],
      tenant_key_info: [
        {
          client_id: "c1",
          lead_sources: Array.from({ length: 45 }, (_, i) => `Lead ${i + 1}`),
          tracked_bank_accounts: Array.from({ length: 12 }, (_, i) => `Bank ${i + 1}`),
          bank_account_details: Array.from({ length: 10 }, (_, i) => ({ name: `Bank ${i + 1}` })),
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
    const res = await auditPhase12Stage7EomAndSetupIntegrity({ supabase: { from: makeBuilder } });
    assert.equal(res.ok, false);
    assert.equal(res.summary.year0LinesWithTypedBreakdownCount, 1);
    assert.equal(res.summary.missingTypedYear0BreakdownCount, 1);
    assert.equal(res.summary.overflowLeadSourceClientsCount, 1);
    assert.equal(res.summary.overflowBankAccountClientsCount, 1);
    assert.equal(res.summary.mismatchedBankAccountDetailsCount, 1);
    assert.equal(res.results[0].matched, false);

    const wdSrc = fs.readFileSync(path.join(ROOT, "services/systemHealthWatchdog.js"), "utf8");
    assert.ok(wdSrc.includes("phase12_stage7_eom_setup_integrity"));
    const notifSrc = fs.readFileSync(path.join(ROOT, "services/dailyAlertsNotifier.js"), "utf8");
    assert.ok(notifSrc.includes("EoM reporting & setup integrity"));
  });
}
