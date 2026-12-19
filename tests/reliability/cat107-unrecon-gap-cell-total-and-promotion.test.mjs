import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { memoryCache } = await import("../../services/cacheService.js");

const {
  updateOutgoingNoteDirect,
  updateOutgoingNotesBatchDirect,
} = await import("../../services/relationalWorkspaceInputsService.js");
const {
  isUnreconGapExpenseId,
  promoteEditedGapPlaceholderBlock,
} = await import("../../utils/helpers.js");

function excelSerialUtc(year, month1, day = 1) {
  return Math.round((Date.UTC(year, month1 - 1, day) - Date.UTC(1899, 11, 30)) / 86400000);
}

function buildCanonicalOutgoingsHeaderRow0() {
  const row0 = { "0": "Category", "1": "VAT", "2": "Inv", "3": "Pay", "4": "Del%", "5": "COGS" };
  for (let m = 0; m < 36; m++) {
    const col = m < 12 ? 6 + m : m < 24 ? 21 + (m - 12) : 36 + (m - 24);
    row0[String(col)] = excelSerialUtc(2025, 4 + m, 1);
  }
  return row0;
}

function makeStrictHarness(fixture) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalMasterCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();

  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: {
      strictSchema: true,
    },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
}

test("Cat107.1: isUnreconGapExpenseId and promoteEditedGapPlaceholderBlock normalize gap entries cleanly", () => {
  assert.equal(isUnreconGapExpenseId("UNRECON-GAP-Nov-26-Vinni-4420"), true);
  assert.equal(isUnreconGapExpenseId("PLACE-GAP-Nov-26-Vinni-1234"), true);
  assert.equal(isUnreconGapExpenseId("manual-gap-1"), true);
  assert.equal(isUnreconGapExpenseId("PLACE-EXP-Nov-26-Vinni-4420"), false);
  assert.equal(isUnreconGapExpenseId("e137f384-8353-4cfa-ae1a-1b6be75ccd84"), false);

  const promotedDefault = promoteEditedGapPlaceholderBlock(
    {
      appId: "UNRECON-GAP-Nov-26-Vinni-4420",
      amount: 3340.4,
      status: "",
      recDate: "5-Dec-26",
      payDate: "28-Dec-26",
      description: "Manual/Unaccounted balance (Gap)",
    },
    {
      contractorName: "Vinnie Walsh",
      monthLabel: "Nov 26",
      generateId: (name, dateStr) => `PLACE-EXP-${dateStr}-${name.slice(0, 5)}-9999`,
    }
  );
  assert.equal(promotedDefault.appId, "PLACE-EXP-Nov-26-Vinni-9999");
  assert.equal(promotedDefault.description, "Placeholder Entry - Vinnie Walsh");
  assert.equal(promotedDefault.amount, 3340.4);

  const promotedCustom = promoteEditedGapPlaceholderBlock(
    {
      appId: "PLACE-GAP-Nov-26-Alex-1111",
      amount: 500,
      description: "Extra sprint days",
    },
    {
      contractorName: "Alex Weiss",
      periodYm: "2026-11",
      generateId: (name, dateStr) => `PLACE-EXP-${dateStr}-${name.slice(0, 4)}-2222`,
    }
  );
  assert.equal(promotedCustom.appId, "PLACE-EXP-Nov-26-Alex-2222");
  assert.equal(promotedCustom.description, "Extra sprint days");

  const realBill = { appId: "e137f384-8353-4cfa-ae1a-1b6be75ccd84", amount: 1393.61, description: "Engineering" };
  assert.strictEqual(
    promoteEditedGapPlaceholderBlock(realBill, { contractorName: "Vinnie Walsh", monthLabel: "Nov 26" }),
    realBill
  );

  const placeExp = { appId: "PLACE-EXP-Nov-26-Vinni-1234", amount: 500, description: "Placeholder Entry - Vinnie Walsh" };
  assert.strictEqual(
    promoteEditedGapPlaceholderBlock(placeExp, { contractorName: "Vinnie Walsh", monthLabel: "Nov 26" }),
    placeExp
  );
});

test("Cat107.2: updateOutgoingNoteDirect sums UNRECON-GAP and promoted PLACE-EXP blocks into cellTotal, monthly_amounts, and monthly_ym_amounts", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    rowCount: 305,
    rows: { "0": buildCanonicalOutgoingsHeaderRow0() },
  };
  const contractorId = makeSyntheticUuid(10701);
  const accDcId = makeSyntheticUuid(10702);

  f.tables.accounting_direct_costs = [
    {
      id: accDcId,
      client_id: f.clientId,
      client_name: f.clientName,
      external_id: "e137f384-8353-4cfa-ae1a-1b6be75ccd84",
      sheet_row_num: 2,
      account_name: "300 - Contractors",
      description: "Vinny Walsh (Full Stack Engineering services)",
      net_amount: 1393.61,
      vat_amount: 0,
    },
  ];

  f.tables.pulse_outgoing_items.push({
    id: contractorId,
    client_id: f.clientId,
    client_name: f.clientName,
    section: "contractor",
    sort_order: 34,
    sheet_row_num: 34,
    name: "Vinnie Walsh",
    vat_applicable: "No",
    invoice_timing: "Next",
    payment_timing: "Next",
    delivery_pct: 1,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: { "28": 4734.01 },
    monthly_ym_amounts: { "2026-11": 4734.01 },
    fy_totals: {},
    raw_scalars: { "0": "Vinnie Walsh", "1": "No", "2": "Next", "3": "Next", "4": 1 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat107.2") });

  // Case A: Cell contains real bill + UNRECON-GAP (e.g. sibling bill edited without touching gap)
  const gapRes = await updateOutgoingNoteDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    contractorName: "Vinnie Walsh",
    outgoingItemUuid: contractorId,
    sheetRow: 34,
    colLetter: "AC",
    periodYm: "2026-11",
    isAdmin: false,
    canViewSalaries: true,
    blocks: [
      {
        appId: "e137f384-8353-4cfa-ae1a-1b6be75ccd84",
        amount: 1393.61,
        status: "Received",
        recDate: "30-Nov-26",
        payDate: "28-Dec-26",
        description: "Vinny Walsh (Full Stack Engineering services)",
      },
      {
        appId: "UNRECON-GAP-Nov-26-Vinni-4420",
        amount: 3340.4,
        status: "",
        recDate: "5-Dec-26",
        payDate: "28-Dec-26",
        description: "Manual/Unaccounted balance (Gap)",
      },
    ],
  });

  assert.equal(gapRes.handled, true);
  assert.equal(gapRes.cellTotal, 4734.01, "cellTotal must include UNRECON-GAP amount");

  const itemAfterGap = supabase.__getRows("pulse_outgoing_items").find((r) => r.id === contractorId);
  assert.equal(itemAfterGap.monthly_amounts["28"], 4734.01);
  assert.equal(itemAfterGap.monthly_ym_amounts["2026-11"], 4734.01);

  const entriesAfterGap = supabase
    .__getRows("pulse_contractor_entries")
    .filter((e) => e.outgoing_item_id === contractorId && e.period_ym === "2026-11");
  assert.equal(entriesAfterGap.length, 2, "Both bill and UNRECON-GAP contractor entries persisted");

  // Case B: Promoted PLACE-EXP replaces UNRECON-GAP cleanly and preserves exact sum
  const promotedRes = await updateOutgoingNoteDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    contractorName: "Vinnie Walsh",
    outgoingItemUuid: contractorId,
    sheetRow: 34,
    colLetter: "AC",
    periodYm: "2026-11",
    isAdmin: false,
    canViewSalaries: true,
    blocks: [
      {
        appId: "e137f384-8353-4cfa-ae1a-1b6be75ccd84",
        amount: 1393.61,
        status: "Received",
        recDate: "30-Nov-26",
        payDate: "28-Dec-26",
        description: "Vinny Walsh (Full Stack Engineering services)",
      },
      {
        appId: "PLACE-EXP-Nov-26-Vinni-4420",
        amount: 3340.4,
        status: "",
        recDate: "5-Dec-26",
        payDate: "28-Dec-26",
        description: "Placeholder Entry - Vinnie Walsh",
      },
    ],
  });

  assert.equal(promotedRes.handled, true);
  assert.equal(promotedRes.cellTotal, 4734.01);

  const itemAfterPromoted = supabase.__getRows("pulse_outgoing_items").find((r) => r.id === contractorId);
  assert.equal(itemAfterPromoted.monthly_amounts["28"], 4734.01);
  assert.equal(itemAfterPromoted.monthly_ym_amounts["2026-11"], 4734.01);
});

test("Cat107.3: updateOutgoingNotesBatchDirect includes UNRECON-GAP blocks in persisted cell total", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    rowCount: 305,
    rows: { "0": buildCanonicalOutgoingsHeaderRow0() },
  };
  const contractorId = makeSyntheticUuid(10703);

  f.tables.pulse_outgoing_items.push({
    id: contractorId,
    client_id: f.clientId,
    client_name: f.clientName,
    section: "contractor",
    sort_order: 14,
    sheet_row_num: 14,
    name: "Batch Contractor",
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 1,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: {},
    monthly_ym_amounts: {},
    fy_totals: {},
    raw_scalars: { "0": "Batch Contractor", "1": "No", "2": "Curr", "3": "Curr", "4": 1 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat107.3") });

  const batchRes = await updateOutgoingNotesBatchDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    canViewSalaries: true,
    validUpdates: [
      {
        outgoingItemUuid: contractorId,
        sheetRow: 14,
        colLetter: "AC",
        periodYm: "2026-11",
        contractorName: "Batch Contractor",
        blocks: [
          {
            appId: "BILL-500",
            amount: 500,
            status: "Received",
            recDate: "15-Nov-26",
            payDate: "28-Nov-26",
            description: "Bill",
          },
          {
            appId: "UNRECON-GAP-Nov-26-Batch-1234",
            amount: 250,
            status: "",
            recDate: "5-Nov-26",
            payDate: "28-Nov-26",
            description: "Manual/Unaccounted balance (Gap)",
          },
        ],
      },
    ],
  });

  assert.equal(batchRes.handled, true);
  assert.equal(batchRes.updatedCount, 1);

  const itemAfter = supabase.__getRows("pulse_outgoing_items").find((r) => r.id === contractorId);
  assert.equal(itemAfter.monthly_amounts["28"], 750);
  assert.equal(itemAfter.monthly_ym_amounts["2026-11"], 750);
});

test("Cat107.4: Source-contract checks ensure UI modals and legacy note writers no longer strip UNRECON-GAP from cellTotal", () => {
  const root = process.cwd();
  const readRel = (p) => fs.readFileSync(path.join(root, p), "utf8");

  const contractorModal = readRel("components/portal/ContractorExpenseModal.jsx");
  assert.match(contractorModal, /promoteEditedGapPlaceholderBlock/);
  assert.match(contractorModal, /isUnreconGapExpenseId/);

  const detailModal = readRel("components/OutgoingsDetailModal.jsx");
  assert.match(detailModal, /promoteEditedGapPlaceholderBlock/);
  assert.doesNotMatch(
    detailModal,
    /newCellTotal\s*=\s*(?:blocks|updatedBlocks)\s*\.filter\(\s*\(?b\s*=>\s*!String\(b\.appId/
  );

  const legacyOutgoings = readRel("services/workspacesOutgoingsService.js");
  assert.doesNotMatch(
    legacyOutgoings,
    /cellTotal\s*=\s*resolvedBlocks\s*\.filter\([^)]*UNRECON-GAP/
  );

  const relCat = readRel("services/relationalWorkspaceCatalogService.js");
  assert.doesNotMatch(
    relCat,
    /cellTotal\s*=\s*round2\(\s*remainingBlocks\s*\.filter\([^)]*UNRECON-GAP/
  );

  const accCat = readRel("services/accountingCatalogService.js");
  assert.doesNotMatch(
    accCat,
    /cellTotal\s*=\s*round2_\(\s*remainingBlocks\s*\.filter\([^)]*UNRECON-GAP/
  );

  const portalOut = readRel("components/portal/PortalOutgoingsView.jsx");
  const buildBlocksMatch = portalOut.match(/function buildInlineContractorBlocks[\s\S]*?return /);
  assert.ok(buildBlocksMatch, "buildInlineContractorBlocks exists in PortalOutgoingsView");
  assert.match(buildBlocksMatch[0], /!String\(b\?\.appId \|\| ""\)\.startsWith\("UNRECON-GAP"\)/);
});
