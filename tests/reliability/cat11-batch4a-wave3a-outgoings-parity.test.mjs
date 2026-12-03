import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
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
  setMakingUpCosTargetDirect,
  setMakingUpCosZeroDirect,
  updateOutgoingNoteDirect,
  updateOutgoingNotesBatchDirect,
  writeOutgoingsExpenseDirect,
  updatePartPaidDateDirect,
  provisionPlCategoryInOutgoingsDirect,
  createOutgoingsVendorDirect,
} = await import("../../services/relationalWorkspaceService.js");
const { isBridgeTextOnlyCell_ } = await import("../../services/clientSheetBridgeService.js");
const { buildRelationalSheetRowData } = await import("../../services/relationalInputsService.js");

function excelSerialUtc(year, month1, day = 1) {
  return Math.round((Date.UTC(year, month1 - 1, day) - Date.UTC(1899, 11, 30)) / 86400000);
}

function buildCanonicalOutgoingsHeaderRow0(useExcelSerials = true) {
  const row0 = { "0": "Category", "1": "VAT", "2": "Inv", "3": "Pay", "4": "Del%", "5": "COGS" };
  for (let m = 0; m < 36; m++) {
    const col = m < 12 ? 6 + m : m < 24 ? 21 + (m - 12) : 36 + (m - 24);
    if (useExcelSerials) {
      row0[String(col)] = excelSerialUtc(2025, 4 + m, 1);
    } else {
      const dt = new Date(Date.UTC(2025, 3 + m, 1));
      const lbl = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][dt.getUTCMonth()];
      row0[String(col)] = `${lbl} ${String(dt.getUTCFullYear()).slice(-2)}`;
    }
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
      rpcHandlers: {
        pulse_allocate_sheet_rows: async ({ p_client_id, p_tab_type, p_count = 1, p_min_row = 2, p_max_row = 5000 }, sb) => {
          const normTab = String(p_tab_type || "").toLowerCase();
          if (normTab === "outgoings") {
            const { data: rows } = await sb
              .from("pulse_outgoing_items")
              .select("sheet_row_num")
              .eq("client_id", p_client_id)
              .gte("sheet_row_num", p_min_row)
              .lte("sheet_row_num", p_max_row);
            const occupied = new Set((rows || []).map((r) => Number(r.sheet_row_num)).filter(Number.isInteger));
            const out = [];
            for (let cand = p_min_row; cand <= p_max_row; cand++) {
              if (!occupied.has(cand)) {
                out.push(cand);
                if (out.length === p_count) return { data: out, error: null };
              } else {
                out.length = 0;
              }
            }
            return { data: null, error: { message: "No free outgoings rows" } };
          }
          return { data: null, error: { message: "RPC fallback" } };
        },
      },
    },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
}

test("Cat11.1 (Outgoings C1, C2, C3, M2, M5): Outgoings!A112 numeric storage, % Grid coercion, pure_relational R111 metadata sync, R112 preservation, and monthly_ym_amounts backfill", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    rowCount: 305,
    rows: { "0": buildCanonicalOutgoingsHeaderRow0(true) },
  };
  const r111Id = makeSyntheticUuid(11111);
  const r112Id = makeSyntheticUuid(11112);
  f.tables.pulse_outgoing_items.push(
    {
      id: r111Id,
      client_id: f.clientId,
      client_name: f.clientName,
      section: "making_up_cos",
      sort_order: 111,
      sheet_row_num: 111,
      name: "",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0,
      is_hidden: false,
      is_system_row: true,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { "0": "", "1": "", "2": "", "3": "", "4": "" },
      custom_formulas: {
        "0": '=If(A112=0,"", CONCATENATE("Making up CoS to ",A112*100,"%"))',
        "1": '=If(A112=0,"","Yes")',
        "2": '=If(A112=0,"", "Curr")',
        "3": '=If(A112=0,"", "Next")',
        "4": '=If(A112=0,"",100%)',
      },
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: r112Id,
      client_id: f.clientId,
      client_name: f.clientName,
      section: "making_up_cos",
      sort_order: 112,
      sheet_row_num: 112,
      name: "0",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "ZERO? -->",
      delivery_pct: 0,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: { "6": "ZERO" },
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { "0": 0, "3": "ZERO? -->" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat11.1") });

  // C1: Bridge text-only exemption & buildRelationalSheetRowData percentage parsing
  assert.equal(isBridgeTextOnlyCell_("Outgoings", 111, 0), false, "C1: Outgoings!A112 is numeric, not text-only");
  const rowDataPct = buildRelationalSheetRowData(
    { valuesGrid: [["50%"]], notesGrid: {} },
    "Outgoings",
    { startRow0: 0, startCol0: 0 }
  );
  assert.equal(rowDataPct[0]?.values?.[0]?.effectiveValue?.numberValue, 0.5, "C1: buildRelationalSheetRowData parses '50%' as 0.5");

  // C1 + C2 + M2 + M5: Set Making up CoS to 50%
  const targetOnRes = await setMakingUpCosTargetDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetPct: "50%",
  });
  assert.equal(targetOnRes.handled, true);
  assert.equal(targetOnRes.makingUpCos.name, "Making up CoS to 50%", "C2: pure_relational updates makingUpCos.name immediately");

  const r112AfterOn = supabase.__getRows("pulse_outgoing_items").find((it) => it.id === r112Id);
  assert.equal(r112AfterOn.raw_scalars["0"], 0.5, "C1: Outgoings!A112 stored as numeric 0.5, not string '50%'");
  assert.equal(r112AfterOn.monthly_ym_amounts["2025-04"], "ZERO", "M2: empty {} monthly_ym_amounts backfilled from monthly_amounts");
  assert.equal(r112AfterOn.payment_timing, "ZERO? -->", "R112 existing payment_timing preserved");

  const r111AfterOn = supabase.__getRows("pulse_outgoing_items").find((it) => it.id === r111Id);
  assert.equal(r111AfterOn.name, "Making up CoS to 50%", "C2: R111 name updated in pure_relational");
  assert.equal(r111AfterOn.vat_applicable, "Yes", "C2: R111 vat_applicable updated to Yes");
  assert.equal(r111AfterOn.payment_timing, "Next", "C2: R111 payment_timing updated to Next");
  assert.equal(r111AfterOn.delivery_pct, 1, "C2: R111 delivery_pct updated to 1");

  // M5: setMakingUpCosZeroDirect preserves Row 112 payment_timing ("ZERO? -->")
  const zeroRes = await setMakingUpCosZeroDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    colLetter: "H",
    zero: true,
  });
  assert.equal(zeroRes.handled, true);
  const r112AfterZero = supabase.__getRows("pulse_outgoing_items").find((it) => it.id === r112Id);
  assert.equal(r112AfterZero.payment_timing, "ZERO? -->", "M5: setMakingUpCosZeroDirect preserves Row 112 metadata");
  assert.equal(r112AfterZero.monthly_amounts["7"], "Zero");

  // C2: Turning Making up CoS back to 0% resets Row 111 metadata cleanly
  const targetOffRes = await setMakingUpCosTargetDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    targetPct: "0%",
  });
  assert.equal(targetOffRes.handled, true);
  const r112AfterOff = supabase.__getRows("pulse_outgoing_items").find((it) => it.id === r112Id);
  assert.equal(r112AfterOff.raw_scalars["0"], 0, "C1: 0% stored as numeric 0");
  const r111AfterOff = supabase.__getRows("pulse_outgoing_items").find((it) => it.id === r111Id);
  assert.equal(r111AfterOff.name, "", "C2: R111 name reset when A112 = 0");
  assert.equal(r111AfterOff.vat_applicable, "No", "C2: R111 vat_applicable reset to No");
  assert.equal(r111AfterOff.payment_timing, "Curr", "C2: R111 payment_timing reset to Curr");
  assert.equal(r111AfterOff.delivery_pct, 0, "C2: R111 delivery_pct reset to 0");
});

test("Cat11.2 (Outgoings C4, C5, H1, H2, H5, M3, M4): Auth/row-editability checks on UUID notes, batch effRowNum & dedupe, Row 112 ZERO insert, case-insensitive FKs, and alert IDs", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    rowCount: 305,
    rows: { "0": buildCanonicalOutgoingsHeaderRow0(false) },
  };
  const contractorId = makeSyntheticUuid(11201);
  const divId = makeSyntheticUuid(11202);
  const cosId = makeSyntheticUuid(11203);
  const accDcId = makeSyntheticUuid(11204);

  f.tables.accounting_direct_costs = [
    {
      id: accDcId,
      client_id: f.clientId,
      client_name: f.clientName,
      external_id: "BILL-UPPER-1",
      sheet_row_num: 2,
      account_name: "300 - Contractors",
      description: "Placement fee",
      net_amount: 300,
      vat_amount: 60,
    },
  ];
  f.tables.pulse_outgoing_items.push(
    {
      id: contractorId,
      client_id: f.clientId,
      client_name: f.clientName,
      section: "contractor",
      sort_order: 13,
      sheet_row_num: 13,
      name: "Dev Contractor",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { "0": "Dev Contractor", "1": "Yes", "2": "Curr", "3": "Curr", "4": 1 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: cosId,
      client_id: f.clientId,
      client_name: f.clientName,
      section: "making_up_cos",
      sort_order: 111,
      sheet_row_num: 111,
      name: "Making up CoS to 50%",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Next",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: true,
      monthly_amounts: { "6": 200 },
      monthly_ym_amounts: { "2025-04": 200 },
      fy_totals: {},
      raw_scalars: { "0": "Making up CoS to 50%" },
      custom_formulas: { "6": "=IF(G112=\"ZERO\",0,200)" },
      cell_notes: { "6": "{App ID: PLACE-EXP-Apr25-1111}{Amt: 200}" },
      field_formulas: {},
      field_notes: {},
    },
    {
      id: divId,
      client_id: f.clientId,
      client_name: f.clientName,
      section: "dividend",
      sort_order: 118,
      sheet_row_num: 118,
      name: "Dividends",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 0.5,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { "0": "Dividends" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    }
  );

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat11.2") });

  // C5: UUID-only access by Senior (Restricted) to dividend row MUST be rejected with 403
  await assert.rejects(
    () =>
      updateOutgoingNoteDirect({
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        outgoingItemUuid: divId,
        sheetRow: null,
        colLetter: "G",
        blocks: [],
        canViewSalaries: false,
      }),
    (err) => err?.statusCode === 403
  );
  await assert.rejects(
    () =>
      updateOutgoingNotesBatchDirect({
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        validUpdates: [{ outgoingItemUuid: divId, sheetRow: null, periodYm: "2025-04", blocks: [] }],
        canViewSalaries: false,
      }),
    (err) => err?.statusCode === 403
  );

  // C5: Non-editable Row 117 rejected without mutating DB
  await assert.rejects(
    () =>
      updateOutgoingNoteDirect({
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        sheetRow: 117,
        colLetter: "G",
        blocks: [],
        canViewSalaries: true,
      }),
    (err) => err?.statusCode === 400
  );

  // H1: Clearing Row 111 inserts missing Row 112 with "ZERO"
  const clear111Res = await updateOutgoingNoteDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    outgoingItemUuid: cosId,
    colLetter: "G",
    blocks: [],
    canViewSalaries: true,
  });
  assert.equal(clear111Res.handled, true);
  const row112Created = supabase.__getRows("pulse_outgoing_items").find((it) => it.sheet_row_num === 112);
  assert.ok(row112Created, "H1: Row 112 created when clearing Row 111");
  assert.equal(row112Created.monthly_amounts["6"], "ZERO", "H1: Row 112 Col G set to ZERO");

  // H2: Description starting with "Placement" must NOT suppress alert ID in assignedAppIds
  const placeRes = await updateOutgoingNoteDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    outgoingItemUuid: contractorId,
    colLetter: "G",
    blocks: [
      { appId: "bill-place-1", amount: 300, description: "Placement fee", status: "Received", recDate: "2025-04-10", payDate: "2025-04-20" },
    ],
    canViewSalaries: true,
  });
  assert.deepEqual(placeRes.assignedAppIds, ["bill-place-1"], "H2: Real bill with 'Placement...' description stays in assignedAppIds");

  // H5: FK matches case-insensitively to BILL-UPPER-1
  const singleRes = await updateOutgoingNoteDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    outgoingItemUuid: contractorId,
    colLetter: "G",
    blocks: [
      { appId: "bill-upper-1", amount: 300, description: "Subcontractor dev", status: "Received", recDate: "2025-04-10", payDate: "2025-04-20" },
    ],
    canViewSalaries: true,
  });
  assert.deepEqual(singleRes.assignedAppIds, ["bill-upper-1"]);
  assert.deepEqual(singleRes.removedAppIds, ["bill-place-1"]);
  const ceAfterSingle = supabase
    .__getRows("pulse_contractor_entries")
    .filter((e) => e.outgoing_item_id === contractorId && e.period_ym === "2025-04");
  assert.equal(ceAfterSingle.length, 1);
  assert.equal(ceAfterSingle[0].accounting_direct_cost_id, accDcId, "H5: Case-insensitive accounting_direct_cost_id linked");

  // H2: blocks === undefined clears blocks and returns empty assignedAppIds/removedAppIds
  const topOnlyRes = await updateOutgoingNoteDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    outgoingItemUuid: contractorId,
    colLetter: "G",
    blocks: undefined,
    topNote: "Top-only wipe",
    canViewSalaries: true,
  });
  assert.deepEqual(topOnlyRes.assignedAppIds, []);
  assert.deepEqual(topOnlyRes.removedAppIds, []);

  // C4 + C5 + M3 + M4: Batch update with UUID-only item, duplicate mixed-key cell, Row 111/117 invalid items, and invalid periodYm
  const batchRes = await updateOutgoingNotesBatchDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    canViewSalaries: true,
    validUpdates: [
      {
        outgoingItemUuid: cosId,
        sheetRow: null,
        periodYm: "2025-04",
        blocks: [{ appId: "BAD-BATCH-111", amount: 999 }],
      },
      {
        sheetRow: 117,
        colLetter: "G",
        blocks: [{ appId: "BAD-BATCH-117", amount: 999 }],
      },
      {
        sheetRow: 13,
        colLetter: "G",
        blocks: [{ appId: "OLD-DUP", amount: 100 }],
      },
      {
        outgoingItemUuid: contractorId,
        sheetRow: null,
        periodYm: "2025-04",
        blocks: [{ appId: "bill-upper-1", amount: 450, description: "Subcontractor sprint", status: "Received", recDate: "2025-04-12", payDate: "2025-04-22" }],
      },
      {
        outgoingItemUuid: contractorId,
        sheetRow: null,
        periodYm: "2099-01",
        blocks: [{ appId: "OOB-YM", amount: 50 }],
      },
    ],
  });
  assert.equal(batchRes.handled, true);
  assert.equal(batchRes.updatedCount, 1, "M4: updatedCount reflects 1 deduplicated valid cell (excludes invalid 111/117/2099-01 and duplicate G13)");
  assert.deepEqual(batchRes.assignedAppIds, ["bill-upper-1"]);

  const r111BatchCheck = supabase.__getRows("pulse_outgoing_items").find((it) => it.id === cosId);
  assert.equal(r111BatchCheck.custom_formulas["6"], '=IF(G112="ZERO",0,200)', "C5: Batch never overwrote Row 111 formula");
  assert.equal(supabase.__getRows("pulse_outgoing_items").some((it) => it.sheet_row_num === 117), false, "M3: Row 117 never inserted");

  const contractorRow = supabase.__getRows("pulse_outgoing_items").find((it) => it.id === contractorId);
  assert.equal(contractorRow.monthly_amounts["6"], 450, "C4: UUID-only batch update wrote monthly_amounts['6']");
  const ceAfterBatch = supabase
    .__getRows("pulse_contractor_entries")
    .filter((e) => e.outgoing_item_id === contractorId && e.period_ym === "2025-04");
  assert.equal(ceAfterBatch.length, 1, "C4+M4: Duplicate mixed-key batch produces exactly 1 contractor entry");
  assert.equal(ceAfterBatch[0].sheet_row_num, 13, "C4: sheet_row_num resolved from rec.sheet_row_num (13), not Number(null)");
  assert.equal(ceAfterBatch[0].amount, 450);
  assert.equal(ceAfterBatch[0].accounting_direct_cost_id, accDcId);
});

test("Cat11.3 (Outgoings C6, H3, H6, H7, H8, H9, H10): PL provisioning from accounting_pl_lines + serial headers + FY SUM formulas, part-paid row safety, vendorPct formatting, '=Name, and blank-row notes", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.clients[0].metadata.grid_storage_retired = true;
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    rowCount: 305,
    rows: { "0": buildCanonicalOutgoingsHeaderRow0(true) },
  };
  // Ensure existing row 126 carries FY SUM templates (cols 19, 34, 49)
  f.tables.pulse_outgoing_items[0].custom_formulas = {
    "19": "=SUM(G126:R126)",
    "34": "=SUM(V126:AG126)",
    "49": "=SUM(AK126:AV126)",
  };

  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      pl_headers: ["Account", "Apr 25", "May 25"],
      jnl_headers: [],
      master_key_info_grid: [],
    },
  ];
  f.tables.accounting_pl_lines = [
    {
      id: makeSyntheticUuid(11301),
      client_id: f.clientId,
      client_name: f.clientName,
      source_tab: "PLFromApp",
      sheet_row_num: 2,
      account_name: "610 - Software",
      raw_row: ["610 - Software", 420, 450],
    },
  ];

  // Two contractor rows referencing the same PP-EXP-1 appId (H6) + one blank row with pre-existing note (H10)
  const c13Id = makeSyntheticUuid(11302);
  const c14Id = makeSyntheticUuid(11303);
  const blank15Id = makeSyntheticUuid(11304);
  f.tables.pulse_outgoing_items.push(
    {
      id: c13Id,
      client_id: f.clientId,
      client_name: f.clientName,
      section: "contractor",
      sort_order: 13,
      sheet_row_num: 13,
      name: "Contr A",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: { "6": 500 },
      monthly_ym_amounts: { "2025-04": 500 },
      fy_totals: {},
      raw_scalars: { "0": "Contr A" },
      custom_formulas: {},
      cell_notes: { "6": "{App ID: PP-EXP-1}{Amt: 500}{Status: Part-Paid (Paid)}{Rec date: 01-Apr-25}{Pay date: 10-Apr-25}{Description: Part 1}" },
      field_formulas: {},
      field_notes: {},
    },
    {
      id: c14Id,
      client_id: f.clientId,
      client_name: f.clientName,
      section: "contractor",
      sort_order: 14,
      sheet_row_num: 14,
      name: "Contr B",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: { "6": 250 },
      monthly_ym_amounts: { "2025-04": 250 },
      fy_totals: {},
      raw_scalars: { "0": "Contr B" },
      custom_formulas: {},
      cell_notes: { "6": "{App ID: PP-EXP-1}{Amt: 250}{Status: Part-Paid (Balance)}{Rec date: 01-Apr-25}{Pay date: 30-Apr-25}{Description: Balance}" },
      field_formulas: {},
      field_notes: {},
    },
    {
      id: blank15Id,
      client_id: f.clientId,
      client_name: f.clientName,
      section: "contractor",
      sort_order: 15,
      sheet_row_num: 15,
      name: "",
      vat_applicable: "No",
      invoice_timing: "Next",
      payment_timing: "Next",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: {},
      custom_formulas: {},
      cell_notes: { "7": "Preserved stale cell note" },
      field_formulas: {},
      field_notes: {},
    }
  );
  f.tables.pulse_contractor_entries = [
    {
      id: makeSyntheticUuid(11305),
      client_id: f.clientId,
      client_name: f.clientName,
      outgoing_item_id: c13Id,
      sheet_row_num: 13,
      sheet_col_idx: 6,
      period_ym: "2025-04",
      external_app_id: "PP-EXP-1",
      amount: 500,
      status: "Part-Paid (Paid)",
    },
    {
      id: makeSyntheticUuid(11306),
      client_id: f.clientId,
      client_name: f.clientName,
      outgoing_item_id: c14Id,
      sheet_row_num: 14,
      sheet_col_idx: 6,
      period_ym: "2025-04",
      external_app_id: "PP-EXP-1",
      amount: 250,
      status: "Part-Paid (Balance)",
    },
  ];

  const { rawSheets, supabase } = makeStrictHarness(f);
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called in Cat11.3") });

  // C6 + H7: provisionPlCategoryInOutgoingsDirect without prefetched on gridStorageRetired + Excel serial headers
  const provRes = await provisionPlCategoryInOutgoingsDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    categoryName: "610 - Software",
    masterSheetId: f.masterSheetId,
  });
  assert.equal(provRes.handled, true);
  assert.equal(provRes.result?.targetSheetRow, 127);

  const row127 = supabase.__getRows("pulse_outgoing_items").find((it) => it.sheet_row_num === 127);
  assert.ok(row127, "C6: New expense row 127 provisioned");
  assert.equal(row127.monthly_amounts["6"], 420, "C6+H7: Apr 25 serial header parsed & loaded from accounting_pl_lines");
  assert.equal(row127.monthly_amounts["7"], 450, "C6+H7: May 25 serial header parsed & loaded from accounting_pl_lines");
  assert.equal(row127.custom_formulas["19"], "=SUM(G127:R127)", "C6: FY1 total SUM formula adapted & preserved");
  assert.equal(row127.custom_formulas["34"], "=SUM(V127:AG127)", "C6: FY2 total SUM formula adapted & preserved");
  assert.equal(row127.custom_formulas["49"], "=SUM(AK127:AV127)", "C6: FY3 total SUM formula adapted & preserved");
  assert.equal(row127.monthly_amounts["19"], undefined, "C6: FY total col 19 not written into monthly_amounts");

  // H6: updatePartPaidDateDirect with explicit cellCoord G14 updates Row 14, never overwritten by Row 13 match
  const ppRes = await updatePartPaidDateDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    itemType: "expense",
    cellCoord: "G14",
    appId: "PP-EXP-1",
    formattedNewDate: "15-May-25",
    timestamp: "2026-12-03",
    userEmail: "admin@test.com",
  });
  assert.equal(ppRes.handled, true);
  assert.equal(ppRes.cellCoord, "G14");
  const c13After = supabase.__getRows("pulse_outgoing_items").find((it) => it.id === c13Id);
  const c14After = supabase.__getRows("pulse_outgoing_items").find((it) => it.id === c14Id);
  assert.match(c14After.cell_notes["6"], /\{Pay date:\s*15-May-25\}/i, "H6: Row 14 note updated");
  assert.doesNotMatch(c13After.cell_notes["6"], /15-May-25/, "H6: Row 13 note untouched");

  // H10: writeOutgoingsExpenseDirect reusing blank row 15 preserves existing cell_notes -> field_notes
  const expWriteRes = await writeOutgoingsExpenseDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    outgoingsData: {
      categoryName: "Blank Reused Vendor",
      expenseMonth: "2025-04",
      transactionId: "TX-BLANK-15",
      amount: 180,
      description: "Reused note test",
      status: "Received",
      recDate: "10-Apr-25",
      payDate: "20-Apr-25",
      vatCharged: "Yes",
    },
  });
  assert.equal(expWriteRes.handled, true);
  assert.equal(expWriteRes.sheetRow, 15);
  const r15After = supabase.__getRows("pulse_outgoing_items").find((it) => it.id === blank15Id);
  assert.ok(Object.keys(r15After.field_notes || {}).length > 0, "H10: Reused blank row preserves field_notes");

  // H3 + H8 + H9: createOutgoingsVendorDirect
  await assert.rejects(
    () =>
      createOutgoingsVendorDirect({
        clientSheetId: f.clientSheetId,
        clientName: f.clientName,
        vendorName: "   ",
      }),
    (err) => err?.statusCode === 400
  );

  const createdVendor = await createOutgoingsVendorDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    vendorName: "=Acme",
    vatFlag: "Yes",
    invTiming: "Curr",
    payTiming: "Next",
    deliveryPct: "50%",
  });
  assert.equal(createdVendor.handled, true);
  assert.equal(createdVendor.vendor.deliveryPct, "50%");
  const acmeRow = supabase.__getRows("pulse_outgoing_items").find((it) => it.id === createdVendor.outgoingItemUuid);
  assert.equal(acmeRow.raw_scalars["0"], "=Acme", "H8: '=Acme' preserved cleanly in raw_scalars['0']");
  assert.equal(acmeRow.delivery_pct, 0.5);

  const existingVendor = await createOutgoingsVendorDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    vendorName: "=Acme",
  });
  assert.equal(existingVendor.alreadyExisted, true);
  assert.equal(existingVendor.vendor.deliveryPct, "50%", "H3: alreadyExisted formats deliveryPct as '50%', not '0.5'");
});
