import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");

const {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
} = await import("../../services/masterEngineService.js");
const {
  extractTypedKeyInfoFromGrids,
  invalidateTenantKeyInfoCache,
  patchMasterGridsFromTenantKeyInfo,
} = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache, buildMasterComparisonSeedGridsFromBundle } = await import("../../services/relationalMasterService.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");

const { loadPureAutomatorRepo } = await import("../../services/automators/relationalAutomatorRepo.js");
const {
  runPureUpdatePartPaidExpensesDirect,
  runPureExpenseSequenceDirect,
} = await import("../../services/automators/pureExpenseAutomatorService.js");
const { evaluateRelationalDirDomain } = await import("../../services/relationalComparisonEngine.js");
const { saveCashBatchDirect } = await import("../../services/relationalWorkspaceCashService.js");
const { reconcileClientOperatingInputsFromGrids } = await import("../../services/relationalInputsService.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");

function buildMasterSeedsForDir() {
  const keyInfo = Array.from({ length: 30 }, () => new Array(50).fill(""));
  keyInfo[1][1] = "2025-04-01"; // B2 FY start (matches tenant_key_info 45748)
  keyInfo[7][1] = "Cash";
  keyInfo[8][1] = 0.2;
  keyInfo[7][3] = "Contractors";
  keyInfo[14][1] = "Revenue";
  keyInfo[27][23] = "sheet-phase9-client";

  const alert = Array.from({ length: 120 }, () => new Array(68).fill(""));
  alert[100][1] = "All";
  alert[101][1] = "All";
  alert[110][0] = "Missing cost?";
  alert[110][1] = "Include";
  alert[110][7] = "Create";
  alert[110][9] = 2;
  alert[111][0] = "Duplicate app ID?";
  alert[111][1] = "Ignore";
  alert[112][0] = "Descr. mismatch?";
  alert[112][1] = "Include";
  alert[113][0] = "Amount mismatch?";
  alert[113][1] = "Include";
  alert[114][0] = "VAT mismatch?";
  alert[114][1] = "Include";
  alert[115][0] = "Rec date mismatch?";
  alert[115][1] = "Include";
  alert[116][0] = "Pay date mismatch?";
  alert[116][1] = "Include";
  alert[117][0] = "Status mismatch?";
  alert[117][1] = "Include";

  const jnlHeaders = [
    "Date", "Description", "Amount", "VAT", "Gross amount",
    "Reference", "Account Name", "Status", "Transaction ID", "Date paid",
    "CurrencyCode", "CurrencyRate", "Amount Due", "Amount Paid", "DueDate",
  ];
  const jnlAppCols = [
    "Date", "Description", "Amount", "Reference", "Account Name",
    "Status", "Transaction ID", "Date paid", "VAT", "Gross amount",
    "CurrencyCode", "CurrencyRate", "Amount Due", "Amount Paid", "DueDate",
  ];
  const jnlAppRows = Array.from({ length: 4 }, () => new Array(93).fill(""));
  jnlAppRows[1][5] = "Xero conv";
  jnlAppRows[1][79] = "Date";
  jnlAppCols.forEach((h, i) => {
    jnlAppRows[1][27 + i] = h;
    jnlAppRows[2][i] = h;
    jnlAppRows[2][78 + i] = h;
  });

  const dirDashH = ["Client", "Job", "Dir cost. description", "Gross Amount", "Total excl VAT", "VAT included", "Rec date", "Pay date", "Status", "App ID", "Source", "Project code"];
  const dirDashRow = new Array(220).fill("");
  for (const off of [0, 24, 48, 149, 204]) {
    dirDashH.forEach((h, i) => {
      dirDashRow[off + i] = h;
    });
  }
  const dirDashRows = [new Array(220).fill(""), dirDashRow];

  const dirComp = Array.from({ length: 6 }, () => new Array(180).fill(""));
  dirComp[1][0] = "All";
  dirComp[1][1] = "Date";
  dirComp[1][2] = "Costs";
  dirComp[1][3] = 0;
  dirComp[1][4] = true;
  const dcL = ["Date", "Description", "Amount", "Reference", "Account Name", "Status", "Transaction ID", "Date paid", "VAT", "Gross amount"];
  dcL.forEach((h, i) => {
    dirComp[4][i] = h;
  });
  const dcP = ["App ID", "Client", "Job", "Dir cost. description", "Gross amount", "Total excl VAT", "VAT included", "Rec date", "Pay date", "Status", "Source"];
  dcP.forEach((h, i) => {
    dirComp[4][23 + i] = h;
  });
  dirDashH.slice(0, 11).forEach((h, i) => {
    dirComp[4][110 + i] = h;
  });
  dirComp[4][40] = "Missing cost?";
  dirComp[4][41] = "Duplicate app ID?";
  dirComp[4][42] = "Descr. mismatch?";
  dirComp[4][43] = "Amount mismatch?";
  dirComp[4][44] = "VAT mismatch?";
  dirComp[4][45] = "Rec date mismatch?";
  dirComp[4][46] = "Pay date mismatch?";
  dirComp[4][47] = "Status mismatch?";
  dirComp[4][55] = "Push?";

  return { keyInfo, alert, jnlHeaders, jnlAppRows, dirDashRows, dirComp };
}

function setupStrictHarness(fixture, { sheetBridgeMode = "off", stage3Mode = "pure_entity" } = {}) {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientYmLookupsCache();

  const tables = JSON.parse(JSON.stringify(fixture.tables));
  const seeds = buildMasterSeedsForDir();

  tables.clients = (tables.clients || []).map((c) => ({
    ...c,
    metadata: {
      ...(c.metadata || {}),
      stage1_read_mode: "pure_entity",
      stage2_write_mode: "pure_entity",
      stage3_automator_mode: stage3Mode,
      sheet_bridge_mode: sheetBridgeMode,
    },
  }));
  tables.pulse_client_tab_blueprints = [];
  if (tables.tenant_key_info?.[0]) {
    tables.tenant_key_info[0] = extractTypedKeyInfoFromGrids({
      clientId: fixture.clientId,
      clientName: fixture.clientName,
      normalizedKey: tables.tenant_key_info[0].normalized_key,
      masterKeyInfoGrid: seeds.keyInfo,
      dataChgAlertGrid: seeds.alert,
      existingTenantKeyInfo: tables.tenant_key_info[0],
    });
  }
  tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      jnl_headers: seeds.jnlHeaders,
      jnl_app_list_meta: { headerRows: seeds.jnlAppRows.slice(0, 3), dashHeaderRows: seeds.dirDashRows },
      dir_comp_controls: { headerRows: seeds.dirComp.slice(0, 5) },
      script_properties: {},
    },
  ];

  return resetOfflineHarness({
    supabaseSeed: tables,
    supabaseOptions: { strictSchema: true },
    sheetsBooks: {},
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
}

test("Cat38.1 multi-tranche part-paid contractor bill resolves without 21000 upsert collision & preserves note headers/UUIDs", async () => {
  const tx1 = "39d65a1d-39a7-419a-b34d-0b4942f844cc";
  const tx2 = "39d65a1d-39a7-419a-b34d-0b4942f844cc-2";
  const desc1 = "Mraya Technologies Limited (Additional OCR support)";
  const desc2 = "Mraya Technologies Limited (V2 Insights Build)";
  const auditHeader = "23-Oct 20:08: Part-payment split applied (Paid £4400.97, Due £599.03)";
  const initialNote =
    `${auditHeader}\n\n` +
    `{App ID: ${tx1}}{Amt: 2945.91}{Status: Part-paid (paid)}{Rec date: 26-May-26}{Pay date: 28-Jul-26}{Description: ${desc1}}\n\n` +
    `{App ID: ${tx1}}{Amt: 400.97}{Status: Part-paid (balance)}{Rec date: 26-May-26}{Pay date: 4-Dec-26}{Description: ${desc1}}\n\n` +
    `{App ID: ${tx2}}{Amt: 4400.97}{Status: Part-paid (paid)}{Rec date: 26-May-26}{Pay date: 28-Jul-26}{Description: ${desc2}}\n\n` +
    `{App ID: ${tx2}}{Amt: 599.03}{Status: Part-paid (balance)}{Rec date: 26-May-26}{Pay date: 4-Dec-26}{Description: ${desc2}}`;

  for (const seedMode of ["stale_balance_only", "all_five_rows"]) {
    const fixture = buildPureRelationalPhase9TenantFixture();
    const row19Id = makeSyntheticUuid(9119);
    const adc1Id = makeSyntheticUuid(9201);
    const adc2Id = makeSyntheticUuid(9202);
    const bal1Uuid = makeSyntheticUuid(9301);
    const bal2Uuid = makeSyntheticUuid(9302);
    const noteHdrUuid = makeSyntheticUuid(9300);
    const paid1Uuid = makeSyntheticUuid(9303);
    const paid2Uuid = makeSyntheticUuid(9304);

    fixture.tables.pulse_outgoing_items = [
      {
        id: row19Id,
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        section: "contractor",
        sort_order: 6,
        sheet_row_num: 19,
        name: "Maraya Technologies Limited",
        vat_applicable: "No",
        invoice_timing: "Next",
        payment_timing: "Next",
        delivery_pct: 1,
        is_hidden: false,
        is_system_row: false,
        monthly_amounts: { "22": 8346.88 },
        monthly_ym_amounts: { "2026-05": 8346.88 },
        fy_totals: {},
        raw_scalars: { "0": "Maraya Technologies Limited", "1": "No", "2": "Next", "3": "Next", "4": 1 },
        custom_formulas: { "22": "=5000+3346.88" },
        cell_notes: { "22": initialNote },
        field_formulas: { "ym:2026-05": "=5000+3346.88" },
        field_notes: { "ym:2026-05": initialNote },
      },
    ];

    const baseSeedEntries = [
      {
        id: bal1Uuid,
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        outgoing_item_id: row19Id,
        accounting_direct_cost_id: adc1Id,
        entry_type: "bill",
        sheet_row_num: 19,
        sheet_col_idx: 22,
        fy_index: 2,
        month_index: 1,
        period_ym: "2026-05",
        block_order: 2,
        external_app_id: tx1,
        amount: 400.97,
        status: "Part-paid (balance)",
        received_date: "26-May-26",
        payment_date: "4-Dec-26",
        description: desc1,
        is_placeholder: false,
        raw_block: `{App ID: ${tx1}}{Amt: 400.97}{Status: Part-paid (balance)}{Rec date: 26-May-26}{Pay date: 4-Dec-26}{Description: ${desc1}}\n\n`,
        custom_formula: "",
      },
      {
        id: bal2Uuid,
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        outgoing_item_id: row19Id,
        accounting_direct_cost_id: adc2Id,
        entry_type: "bill",
        sheet_row_num: 19,
        sheet_col_idx: 22,
        fy_index: 2,
        month_index: 1,
        period_ym: "2026-05",
        block_order: 4,
        external_app_id: tx2,
        amount: 599.03,
        status: "Part-paid (balance)",
        received_date: "26-May-26",
        payment_date: "4-Dec-26",
        description: desc2,
        is_placeholder: false,
        raw_block: `{App ID: ${tx2}}{Amt: 599.03}{Status: Part-paid (balance)}{Rec date: 26-May-26}{Pay date: 4-Dec-26}{Description: ${desc2}}`,
        custom_formula: "",
      },
    ];

    if (seedMode === "all_five_rows") {
      baseSeedEntries.unshift(
        {
          id: noteHdrUuid,
          client_id: fixture.clientId,
          client_name: fixture.clientName,
          outgoing_item_id: row19Id,
          accounting_direct_cost_id: null,
          entry_type: "note",
          sheet_row_num: 19,
          sheet_col_idx: 22,
          fy_index: 2,
          month_index: 1,
          period_ym: "2026-05",
          block_order: 0,
          external_app_id: "",
          amount: 0,
          status: "",
          received_date: "",
          payment_date: "",
          description: auditHeader,
          is_placeholder: false,
          raw_block: `${auditHeader}\n\n`,
          custom_formula: "",
        },
        {
          id: paid1Uuid,
          client_id: fixture.clientId,
          client_name: fixture.clientName,
          outgoing_item_id: row19Id,
          accounting_direct_cost_id: adc1Id,
          entry_type: "bill",
          sheet_row_num: 19,
          sheet_col_idx: 22,
          fy_index: 2,
          month_index: 1,
          period_ym: "2026-05",
          block_order: 1,
          external_app_id: tx1,
          amount: 2945.91,
          status: "Part-paid (paid)",
          received_date: "26-May-26",
          payment_date: "28-Jul-26",
          description: desc1,
          is_placeholder: false,
          raw_block: `{App ID: ${tx1}}{Amt: 2945.91}{Status: Part-paid (paid)}{Rec date: 26-May-26}{Pay date: 28-Jul-26}{Description: ${desc1}}\n\n`,
          custom_formula: "",
        },
        {
          id: paid2Uuid,
          client_id: fixture.clientId,
          client_name: fixture.clientName,
          outgoing_item_id: row19Id,
          accounting_direct_cost_id: adc2Id,
          entry_type: "bill",
          sheet_row_num: 19,
          sheet_col_idx: 22,
          fy_index: 2,
          month_index: 1,
          period_ym: "2026-05",
          block_order: 3,
          external_app_id: tx2,
          amount: 4400.97,
          status: "Part-paid (paid)",
          received_date: "26-May-26",
          payment_date: "28-Jul-26",
          description: desc2,
          is_placeholder: false,
          raw_block: `{App ID: ${tx2}}{Amt: 4400.97}{Status: Part-paid (paid)}{Rec date: 26-May-26}{Pay date: 28-Jul-26}{Description: ${desc2}}\n\n`,
          custom_formula: "",
        }
      );
    }
    fixture.tables.pulse_contractor_entries = baseSeedEntries;

    fixture.tables.accounting_direct_costs = [
      {
        id: adc1Id,
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        external_id: tx1,
        supplier_name: "Mraya Technologies Limited",
        description: desc1,
        reference: "#0001",
        account_name: "312 - Contractor costs - project delivery",
        txn_date: 46168,
        due_date: 46198,
        paid_date: 46359, // 3-Dec-26
        net_amount: 3346.88,
        vat_amount: 0,
        gross_amount: 3346.88,
        amount_paid: 3346.88,
        amount_due: 0,
        status: "PAID",
        currency_code: "GBP",
        currency_rate: 1,
        sheet_row_num: 30,
        sort_order: 30,
        raw_row: [46168, desc1, 3346.88, 0, 3346.88, "#0001", "312 - Contractor costs - project delivery", "PAID", tx1, 46359, "GBP", 1, 0, 3346.88, 46198],
      },
      {
        id: adc2Id,
        client_id: fixture.clientId,
        client_name: fixture.clientName,
        external_id: tx2,
        supplier_name: "Mraya Technologies Limited",
        description: desc2,
        reference: "#0001",
        account_name: "312 - Contractor costs - project delivery",
        txn_date: 46168,
        due_date: 46198,
        paid_date: 46359, // 3-Dec-26
        net_amount: 5000,
        vat_amount: 0,
        gross_amount: 5000,
        amount_paid: 5000,
        amount_due: 0,
        status: "PAID",
        currency_code: "GBP",
        currency_rate: 1,
        sheet_row_num: 31,
        sort_order: 31,
        raw_row: [46168, desc2, 5000, 0, 5000, "#0001", "312 - Contractor costs - project delivery", "PAID", tx2, 46359, "GBP", 1, 0, 5000, 46198],
      },
    ];

    const harness = setupStrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
    const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
    const nowDate = new Date("2026-12-07T12:30:00.000Z");

    const res = await runPureUpdatePartPaidExpensesDirect(ctx, { dryRun: false, nowDate });
    assert.ok(res.count >= 2, `Expected part-paid resolution count >= 2 (${seedMode})`);

    const savedItem = harness.supabase.__getRows("pulse_outgoing_items").find((it) => it.id === row19Id);
    const savedNote = String(savedItem?.field_notes?.["ym:2026-05"] || "");
    const persistedEntries = harness.supabase
      .__getRows("pulse_contractor_entries")
      .filter((ce) => ce.outgoing_item_id === row19Id && ce.period_ym === "2026-05")
      .sort((a, b) => a.block_order - b.block_order);

    assert.equal(persistedEntries.length, 3, `Expected 1 note + 2 canonical Paid bill entries (${seedMode})`);
    assert.equal(new Set(persistedEntries.map((e) => e.id)).size, 3, "All 3 contractor entry UUIDs must be unique");
    assert.ok(
      persistedEntries.some((e) => e.id === bal1Uuid || e.id === paid1Uuid),
      "Preserved bill 1 canonical UUID"
    );
    assert.ok(
      persistedEntries.some((e) => e.id === bal2Uuid || e.id === paid2Uuid),
      "Preserved bill 2 canonical UUID"
    );
    assert.equal(persistedEntries[0].entry_type, "note");

    const billEntries = persistedEntries.filter((e) => e.entry_type === "bill");
    assert.equal(billEntries.length, 2);
    for (const be of billEntries) {
      assert.equal(be.status, "Paid");
      assert.ok(be.accounting_direct_cost_id === adc1Id || be.accounting_direct_cost_id === adc2Id);
    }
    const billAmounts = billEntries.map((b) => Math.round(Number(b.amount) * 100) / 100).sort((a, b) => a - b);
    assert.deepEqual(billAmounts, [3346.88, 5000]);

    const ceTranches = harness.supabase
      .__getRows("pulse_payment_tranches")
      .filter((t) => t.domain === "ap_contractor_entry");
    assert.equal(ceTranches.length, 4, `Expected 4 historical paid tranches (${seedMode})`);
    for (const tr of ceTranches) {
      assert.equal(tr.status, "paid");
    }
    const trAmounts = ceTranches.map((t) => Math.round(Number(t.amount_net) * 100) / 100).sort((a, b) => a - b);
    assert.deepEqual(trAmounts, [400.97, 599.03, 2945.91, 4400.97]);

    // Re-evaluate DirComp on the persisted state: both lines must have zero actionable mismatches
    const repoAfter = await loadPureAutomatorRepo(ctx, {
      includeConfirmed: true,
      includePipeline: true,
      includeOutgoings: true,
      includeMasterTables: ["directCosts"],
    });
    const seeds = buildMasterComparisonSeedGridsFromBundle(repoAfter.masterBundle);
    const dirRes = evaluateRelationalDirDomain({
      clientId: repoAfter.clientId,
      clientName: repoAfter.clientName,
      masterBundle: repoAfter.masterBundle,
      confCalcsGrid: [],
      outgoingsGrid: [],
      outgNotesGrid: [],
      keyInfoGrid: patchMasterGridsFromTenantKeyInfo(repoAfter.tenantKeyInfo).masterKeyInfoGrid,
      jnlAppListSeed: seeds.JnlAppList,
      dirDashListSeed: seeds.DirDashList,
      dirCompSeed: seeds.DirComp,
      entityInputs: repoAfter.buildComparisonEntityInputs(),
    });
    const leftMraya = dirRes.flaggedRows.filter(
      (r) => r.side === "app_vs_pulse" && (r.entity_key === tx1 || r.entity_key === tx2)
    );
    // Phase 2 (0074): single canonical Paid row per bill eliminates duplicateAppId false flags altogether
    assert.equal(leftMraya.length, 0, `Expected 0 DirComp discrepancies for consolidated Mraya rows (${seedMode})`);
  }
});

test("Cat38.2 repo.commit() pre-flight guard rejects duplicate id before mutating pulse_outgoing_items", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const row13Id = makeSyntheticUuid(9413);
  const dupCeId = makeSyntheticUuid(9499);
  fixture.tables.pulse_outgoing_items = [
    {
      id: row13Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "contractor",
      sort_order: 0,
      sheet_row_num: 13,
      name: "Contractor A",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { "0": "Contractor A" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  fixture.tables.pulse_contractor_entries = [];

  const harness = setupStrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const repo = await loadPureAutomatorRepo(ctx, { includeConfirmed: false, includePipeline: false, includeOutgoings: true });

  const item = repo.outgoingItems.find((it) => it.id === row13Id);
  item.name = "Contractor A Mutated";
  repo.upsertOutgoingItem(item);

  repo.contractorEntries.push(
    {
      id: dupCeId,
      client_id: repo.clientId,
      client_name: repo.clientName,
      outgoing_item_id: row13Id,
      accounting_direct_cost_id: null,
      entry_type: "bill",
      sheet_row_num: 13,
      sheet_col_idx: 6,
      fy_index: 1,
      month_index: 0,
      period_ym: "2026-04",
      block_order: 0,
      external_app_id: "DUP-1",
      amount: 100,
      status: "Paid",
      received_date: "10-Apr-26",
      payment_date: "10-Apr-26",
      description: "First",
      is_placeholder: false,
      raw_block: "First",
      custom_formula: "",
    },
    {
      id: dupCeId,
      client_id: repo.clientId,
      client_name: repo.clientName,
      outgoing_item_id: row13Id,
      accounting_direct_cost_id: null,
      entry_type: "bill",
      sheet_row_num: 13,
      sheet_col_idx: 6,
      fy_index: 1,
      month_index: 0,
      period_ym: "2026-04",
      block_order: 1,
      external_app_id: "DUP-1",
      amount: 200,
      status: "Paid",
      received_date: "10-Apr-26",
      payment_date: "10-Apr-26",
      description: "Second",
      is_placeholder: false,
      raw_block: "Second",
      custom_formula: "",
    }
  );

  await assert.rejects(
    () => repo.commit({ dryRun: false }),
    /duplicate id/i
  );

  const dbItem = harness.supabase.__getRows("pulse_outgoing_items").find((it) => it.id === row13Id);
  assert.equal(dbItem.name, "Contractor A", "pulse_outgoing_items must remain unmutated when pre-flight check aborts");
});

test("Cat38.3 createOutgoingsContractorRow_ places new contractors in rows 13..110, reuses blank row UUID, and syncs contractor entries", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const row13Id = makeSyntheticUuid(9513);
  const blankRow14Id = makeSyntheticUuid(9514);
  fixture.tables.pulse_outgoing_items = [
    {
      id: row13Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "contractor",
      sort_order: 13,
      sheet_row_num: 13,
      name: "Existing Contractor",
      vat_applicable: "No",
      invoice_timing: "Next",
      payment_timing: "Next",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { "0": "Existing Contractor", "1": "No", "2": "Next", "3": "Next", "4": 1 },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
    {
      id: blankRow14Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "contractor",
      sort_order: 14,
      sheet_row_num: 14,
      name: "",
      vat_applicable: "No", // SQL default on an empty template row must NOT block placement at row 14
      invoice_timing: "Curr",
      payment_timing: "Curr",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { "4": "" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
    },
  ];
  fixture.tables.pulse_contractor_entries = [];
  fixture.tables.accounting_direct_costs = [
    {
      id: makeSyntheticUuid(9590),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      external_id: "NEW-CON-14",
      supplier_name: "Fresh Contractor Ltd",
      description: "Fresh Contractor Ltd (November sprint)",
      reference: "INV-FC-14",
      net_amount: 1200,
      vat_amount: 0,
      gross_amount: 1200,
      txn_date: "2026-11-12",
      paid_date: "",
      status: "AUTHORISED",
      account_name: "Contractors",
      currency_code: "GBP",
      currency_rate: 1,
      raw_row: ["2026-11-12", "Fresh Contractor Ltd (November sprint)", 1200, 0, 1200, "INV-FC-14", "Contractors", "AUTHORISED", "NEW-CON-14", "", "GBP", 1, 1200, 0, "2026-12-12"],
    },
  ];

  const harness = setupStrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });
  const pushRes = await runPureExpenseSequenceDirect(ctx, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-12-07T08:00:00.000Z"),
  });
  assert.ok(pushRes.updateCount >= 1);

  const row14Items = harness.supabase.__getRows("pulse_outgoing_items").filter((it) => it.sheet_row_num === 14);
  assert.equal(row14Items.length, 1, "Must reuse blank row 14 in-place without duplicating sheet_row_num");
  assert.equal(row14Items[0].id, blankRow14Id, "Must reuse existing blank row 14 UUID");
  assert.equal(row14Items[0].name, "Fresh Contractor Ltd (November sprint)");

  const ceRows = harness.supabase
    .__getRows("pulse_contractor_entries")
    .filter((ce) => ce.outgoing_item_id === blankRow14Id && ce.external_app_id === "NEW-CON-14");
  assert.equal(ceRows.length, 1, "New contractor bill must be persisted in pulse_contractor_entries");
  assert.equal(ceRows[0].sheet_row_num, 14);
});

test("Cat38.4 saveCashBatchDirect prevents duplicate-ID upsert collision when two cells resolve to same semantic key", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const existingAdjId = makeSyntheticUuid(9614);
  fixture.tables.pulse_cash_adjustments = [
    {
      id: existingAdjId,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      sheet_row_num: 15,
      sheet_col_idx: 2,
      period_ym: "2025-05",
      line_key: "",
      numeric_value: 100,
      raw_value: "100",
      formula: "",
      cell_note: "",
      section_key: "primary",
      semantic_line_key: "t1_item_17",
      semantic_formula: "",
    },
  ];

  const harness = setupStrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const cashRes = await saveCashBatchDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    updates: [
      { sheetRow: 15, colLetter: "C", value: 250 },
      { sheetRow: 17, colLetter: "C", value: 350 },
    ],
  });
  assert.equal(cashRes.success, true);

  const saved = harness.supabase
    .__getRows("pulse_cash_adjustments")
    .filter((r) => r.sheet_col_idx === 2 && (r.sheet_row_num === 15 || r.sheet_row_num === 17));
  assert.equal(saved.length, 2);
  assert.equal(new Set(saved.map((r) => r.id)).size, 2, "Both cash adjustments must have distinct UUIDs");
});

test("Cat38.5 reconcileClientOperatingInputsFromGrids preserves all UUIDs on multi-tranche part-paid contractor entries", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const row19Id = makeSyntheticUuid(9719);
  const t1Id = makeSyntheticUuid(9721);
  const t2Id = makeSyntheticUuid(9722);
  const sharedAppId = "shared-partpaid-bill-1";
  const noteStr =
    `{App ID: ${sharedAppId}}{Amt: 400.97}{Status: Part-paid (paid)}{Rec date: 26-May-26}{Pay date: 28-Jul-26}{Description: Contractor X}\n\n` +
    `{App ID: ${sharedAppId}}{Amt: 599.03}{Status: Part-paid (balance)}{Rec date: 26-May-26}{Pay date: 4-Dec-26}{Description: Contractor X}`;

  fixture.tables.pulse_outgoing_items = [
    {
      id: row19Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "contractor",
      sort_order: 19,
      sheet_row_num: 19,
      name: "Contractor X",
      vat_applicable: "No",
      invoice_timing: "Next",
      payment_timing: "Next",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: { "7": 1000 },
      monthly_ym_amounts: { "2026-05": 1000 },
      fy_totals: {},
      raw_scalars: { "0": "Contractor X", "1": "No", "2": "Next", "3": "Next", "4": 1 },
      custom_formulas: {},
      cell_notes: { "7": noteStr },
      field_formulas: {},
      field_notes: { "ym:2026-05": noteStr },
    },
  ];
  fixture.tables.pulse_contractor_entries = [
    {
      id: t1Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      outgoing_item_id: row19Id,
      accounting_direct_cost_id: null,
      entry_type: "bill",
      sheet_row_num: 19,
      sheet_col_idx: 7,
      fy_index: 1,
      month_index: 1,
      period_ym: "2026-05",
      block_order: 0,
      external_app_id: sharedAppId,
      amount: 400.97,
      status: "Part-paid (paid)",
      received_date: "26-May-26",
      payment_date: "28-Jul-26",
      description: "Contractor X",
      is_placeholder: false,
      raw_block: `{App ID: ${sharedAppId}}{Amt: 400.97}{Status: Part-paid (paid)}{Rec date: 26-May-26}{Pay date: 28-Jul-26}{Description: Contractor X}\n\n`,
      custom_formula: "",
    },
    {
      id: t2Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      outgoing_item_id: row19Id,
      accounting_direct_cost_id: null,
      entry_type: "bill",
      sheet_row_num: 19,
      sheet_col_idx: 7,
      fy_index: 1,
      month_index: 1,
      period_ym: "2026-05",
      block_order: 1,
      external_app_id: sharedAppId,
      amount: 599.03,
      status: "Part-paid (balance)",
      received_date: "26-May-26",
      payment_date: "4-Dec-26",
      description: "Contractor X",
      is_placeholder: false,
      raw_block: `{App ID: ${sharedAppId}}{Amt: 599.03}{Status: Part-paid (balance)}{Rec date: 26-May-26}{Pay date: 4-Dec-26}{Description: Contractor X}`,
      custom_formula: "",
    },
  ];

  const harness = setupStrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  const headerRow = new Array(48).fill("");
  headerRow[6] = "Apr 26";
  headerRow[7] = "May 26";
  const outgValues = Array.from({ length: 112 }, () => new Array(48).fill(""));
  outgValues[0] = headerRow;
  outgValues[18][0] = "Contractor X";
  outgValues[18][1] = "No";
  outgValues[18][2] = "Next";
  outgValues[18][3] = "Next";
  outgValues[18][4] = 1;
  outgValues[18][7] = 1000;
  const outgNotesValues = Array.from({ length: 112 }, () => new Array(48).fill(""));
  outgNotesValues[0] = headerRow;
  outgNotesValues[18][7] = noteStr;

  const summary = await reconcileClientOperatingInputsFromGrids(ctx, ["Outgoings", "OutgNotes"], {
    deferClientMetadataUpdate: true,
    skipNotesFkSync: true,
    preloadedGrids: {
      Outgoings: { values_grid: outgValues, formulas_grid: outgValues, notes_grid: { "18:7": noteStr } },
      OutgNotes: { values_grid: outgNotesValues, formulas_grid: outgNotesValues, notes_grid: {} },
    },
  });

  assert.equal(summary.deltaStats.contractorEntriesMutated, 0, "No delete/reinsert churn when both multi-tranche UUIDs already match");
  const ceAfter = harness.supabase
    .__getRows("pulse_contractor_entries")
    .filter((ce) => ce.outgoing_item_id === row19Id && ce.period_ym === "2026-05")
    .sort((a, b) => a.block_order - b.block_order);
  assert.deepEqual(
    ceAfter.map((r) => r.id),
    [t1Id, t2Id],
    "Both tranche UUIDs must remain preserved in order"
  );
});

test("Cat38.6 recalculateClientPureRelational avoids 21000 month_index collision when fy_start_date shifts forward and back", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  // Put an untouched sentinel column inside raw_row for 2026-04 (originally month_index 13)
  const april2026Row = fixture.tables.pulse_job_monthly_rollups.find((r) => r.iso_month === "2026-04");
  assert.ok(april2026Row, "Fixture must seed 2026-04 rollup row at month_index 13");
  assert.equal(april2026Row.month_index, 13);
  april2026Row.raw_row = [...(april2026Row.raw_row || [])];
  while (april2026Row.raw_row.length <= 99) april2026Row.raw_row.push("");
  april2026Row.raw_row[99] = "SENTINEL_2026_04";

  const harness = setupStrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });

  // Advance FY start date by 12 months (2025-04-01 -> 2026-04-01)
  await harness.supabase
    .from("tenant_key_info")
    .update({ fy_start_date: "2026-04-01" })
    .eq("client_id", fixture.clientId);
  invalidateTenantKeyInfoCache(fixture.clientId);
  invalidateClientRelationalFinancialsCache(fixture.clientName);

  const advRes = await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: true,
  });
  assert.equal(advRes.ok, true);
  assert.equal(advRes.persisted, true);

  const rollupsAfterAdvance = harness.supabase
    .__getRows("pulse_job_monthly_rollups")
    .filter((r) => r.client_id === fixture.clientId)
    .sort((a, b) => Number(a.month_index) - Number(b.month_index));
  assert.equal(rollupsAfterAdvance.length, 36);
  assert.deepEqual(
    rollupsAfterAdvance.map((r) => Number(r.month_index)),
    Array.from({ length: 36 }, (_, i) => i + 1),
    "Advance FY must produce unique month_index 1..36"
  );
  assert.equal(rollupsAfterAdvance[0].iso_month, "2026-04");
  assert.equal(rollupsAfterAdvance[35].iso_month, "2029-03");
  assert.equal(
    rollupsAfterAdvance[0].raw_row?.[99],
    "SENTINEL_2026_04",
    "Overlapping iso_month (2026-04) must carry forward untouched raw_row columns to month_index 1"
  );

  // Rewind FY start date back 12 months (2026-04-01 -> 2025-04-01)
  await harness.supabase
    .from("tenant_key_info")
    .update({ fy_start_date: "2025-04-01" })
    .eq("client_id", fixture.clientId);
  invalidateTenantKeyInfoCache(fixture.clientId);
  invalidateClientRelationalFinancialsCache(fixture.clientName);

  const rewRes = await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: true,
  });
  assert.equal(rewRes.ok, true);
  assert.equal(rewRes.persisted, true);

  const rollupsAfterRewind = harness.supabase
    .__getRows("pulse_job_monthly_rollups")
    .filter((r) => r.client_id === fixture.clientId)
    .sort((a, b) => Number(a.month_index) - Number(b.month_index));
  assert.equal(rollupsAfterRewind.length, 36);
  assert.deepEqual(
    rollupsAfterRewind.map((r) => Number(r.month_index)),
    Array.from({ length: 36 }, (_, i) => i + 1),
    "Rewind FY must produce unique month_index 1..36"
  );
  assert.equal(rollupsAfterRewind[0].iso_month, "2025-04");
  assert.equal(rollupsAfterRewind[12].iso_month, "2026-04");
  assert.equal(
    rollupsAfterRewind[12].raw_row?.[99],
    "SENTINEL_2026_04",
    "Rewind FY must preserve 2026-04 raw_row columns back at month_index 13"
  );
});

test("Cat38.7 expense alert reconciliation excludes duplicateAppId-only DirComp rows and auto-resolves alert_memory", async () => {
  const tx1 = "39d65a1d-39a7-419a-b34d-0b4942f844cc";
  const tx2 = "39d65a1d-39a7-419a-b34d-0b4942f844cc-2";
  const desc1 = "Mraya Technologies Limited (Additional OCR support)";
  const desc2 = "Mraya Technologies Limited (V2 Insights Build)";
  const paidNote =
    "07-Dec 12:30: Part-payment balance resolved to Paid (3-Dec-26)\n\n" +
    `{App ID: ${tx1}}{Amt: 2945.91}{Status: Paid}{Rec date: 26-May-26}{Pay date: 28-Jul-26}{Description: ${desc1}}\n\n` +
    `{App ID: ${tx1}}{Amt: 400.97}{Status: Paid}{Rec date: 26-May-26}{Pay date: 3-Dec-26}{Description: ${desc1}}\n\n` +
    `{App ID: ${tx2}}{Amt: 4400.97}{Status: Paid}{Rec date: 26-May-26}{Pay date: 28-Jul-26}{Description: ${desc2}}\n\n` +
    `{App ID: ${tx2}}{Amt: 599.03}{Status: Paid}{Rec date: 26-May-26}{Pay date: 3-Dec-26}{Description: ${desc2}}`;

  const fixture = buildPureRelationalPhase9TenantFixture();
  const row19Id = makeSyntheticUuid(9719);
  const adc1Id = makeSyntheticUuid(9721);
  const adc2Id = makeSyntheticUuid(9722);
  const alert1Id = makeSyntheticUuid(9731);
  const alert2Id = makeSyntheticUuid(9732);

  fixture.tables.pulse_outgoing_items = [
    {
      id: row19Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      section: "contractor",
      sort_order: 6,
      sheet_row_num: 19,
      name: "Maraya Technologies Limited",
      vat_applicable: "No",
      invoice_timing: "Next",
      payment_timing: "Next",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: { "22": 8346.88 },
      monthly_ym_amounts: { "2026-05": 8346.88 },
      fy_totals: {},
      raw_scalars: { "0": "Maraya Technologies Limited", "1": "No", "2": "Next", "3": "Next", "4": 1 },
      custom_formulas: { "22": "=5000+3346.88" },
      cell_notes: { "22": paidNote },
      field_formulas: { "ym:2026-05": "=5000+3346.88" },
      field_notes: { "ym:2026-05": paidNote },
    },
  ];
  fixture.tables.pulse_contractor_entries = [
    {
      id: makeSyntheticUuid(9740),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      outgoing_item_id: row19Id,
      accounting_direct_cost_id: null,
      entry_type: "note",
      sheet_row_num: 19,
      sheet_col_idx: 22,
      fy_index: 2,
      month_index: 1,
      period_ym: "2026-05",
      block_order: 0,
      external_app_id: "",
      amount: 0,
      status: "",
      received_date: "",
      payment_date: "",
      description: "07-Dec 12:30: Part-payment balance resolved to Paid (3-Dec-26)",
      is_placeholder: false,
      raw_block: "07-Dec 12:30: Part-payment balance resolved to Paid (3-Dec-26)\n\n",
      custom_formula: "",
    },
    ...[
      [9741, 1, tx1, 2945.91, "28-Jul-26", desc1, adc1Id, "\n\n"],
      [9742, 2, tx1, 400.97, "3-Dec-26", desc1, adc1Id, "\n\n"],
      [9743, 3, tx2, 4400.97, "28-Jul-26", desc2, adc2Id, "\n\n"],
      [9744, 4, tx2, 599.03, "3-Dec-26", desc2, adc2Id, ""],
    ].map(([seed, order, appId, amt, payDate, desc, adcId, suffix]) => ({
      id: makeSyntheticUuid(seed),
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      outgoing_item_id: row19Id,
      accounting_direct_cost_id: adcId,
      entry_type: "bill",
      sheet_row_num: 19,
      sheet_col_idx: 22,
      fy_index: 2,
      month_index: 1,
      period_ym: "2026-05",
      block_order: order,
      external_app_id: appId,
      amount: amt,
      status: "Paid",
      received_date: "26-May-26",
      payment_date: payDate,
      description: desc,
      is_placeholder: false,
      raw_block: `{App ID: ${appId}}{Amt: ${amt}}{Status: Paid}{Rec date: 26-May-26}{Pay date: ${payDate}}{Description: ${desc}}${suffix}`,
      custom_formula: "",
    })),
  ];
  fixture.tables.accounting_direct_costs = [
    {
      id: adc1Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      external_id: tx1,
      supplier_name: "Mraya Technologies Limited",
      description: desc1,
      reference: "#0001",
      account_name: "312 - Contractor costs - project delivery",
      txn_date: 46168,
      due_date: 46198,
      paid_date: 46359,
      net_amount: 3346.88,
      vat_amount: 0,
      gross_amount: 3346.88,
      amount_paid: 3346.88,
      amount_due: 0,
      status: "PAID",
      currency_code: "GBP",
      currency_rate: 1,
      sheet_row_num: 30,
      sort_order: 30,
      raw_row: [46168, desc1, 3346.88, 0, 3346.88, "#0001", "312 - Contractor costs - project delivery", "PAID", tx1, 46359, "GBP", 1, 0, 3346.88, 46198],
    },
    {
      id: adc2Id,
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      external_id: tx2,
      supplier_name: "Mraya Technologies Limited",
      description: desc2,
      reference: "#0001",
      account_name: "312 - Contractor costs - project delivery",
      txn_date: 46168,
      due_date: 46198,
      paid_date: 46359,
      net_amount: 5000,
      vat_amount: 0,
      gross_amount: 5000,
      amount_paid: 5000,
      amount_due: 0,
      status: "PAID",
      currency_code: "GBP",
      currency_rate: 1,
      sheet_row_num: 31,
      sort_order: 31,
      raw_row: [46168, desc2, 5000, 0, 5000, "#0001", "312 - Contractor costs - project delivery", "PAID", tx2, 46359, "GBP", 1, 0, 5000, 46198],
    },
  ];
  fixture.tables.alert_memory = [
    {
      id: alert1Id,
      fingerprint_hash: "fp_cat38_7_1",
      alert_type: "contractorsDashboardDiscr",
      client_name: fixture.clientName,
      alert_summary: "Maraya #0001 line 1",
      cached_options_json: "[]",
      status: "pending_automation",
      ignore_reason: "",
      first_seen: "2026-12-07T08:00:00.000Z",
      last_seen: "2026-12-07T12:00:00.000Z",
      last_rechecked: "2026-12-07T12:00:00.000Z",
      data_snapshot: JSON.stringify({ summary: { transactionId: tx1 } }),
      category: "discrepancy",
    },
    {
      id: alert2Id,
      fingerprint_hash: "fp_cat38_7_2",
      alert_type: "contractorsDashboardDiscr",
      client_name: fixture.clientName,
      alert_summary: "Maraya #0001 line 2",
      cached_options_json: "[]",
      status: "pending_automation",
      ignore_reason: "",
      first_seen: "2026-12-07T08:00:00.000Z",
      last_seen: "2026-12-07T12:00:00.000Z",
      last_rechecked: "2026-12-07T12:00:00.000Z",
      data_snapshot: JSON.stringify({ summary: { transactionId: tx2 } }),
      category: "discrepancy",
    },
  ];

  const harness = setupStrictHarness(fixture, { sheetBridgeMode: "off", stage3Mode: "pure_entity" });
  const ctx = await resolveSupabaseSheetContext({ clientName: fixture.clientName });

  await runPureExpenseSequenceDirect(ctx, {
    dryRun: false,
    skipPull: true,
    nowDate: new Date("2026-12-07T12:40:00.000Z"),
  });

  // DirComp still marks duplicateAppId: true (non-actionable), with all 7 actionable flags false
  const dirRows = harness.supabase
    .__getRows("pulse_discrepancies")
    .filter((r) => r.client_id === fixture.clientId && r.domain === "dir" && r.side === "app_vs_pulse" && (r.entity_key === tx1 || r.entity_key === tx2));
  assert.equal(dirRows.length, 2);
  for (const r of dirRows) {
    assert.equal(r.discrepancy_flags.missing, false, `Expected missing=false, got ${JSON.stringify(r)}`);
    assert.equal(r.discrepancy_flags.duplicateAppId, true, `Expected duplicateAppId=true for ${r.entity_key}, got ${JSON.stringify(r)}`);
    assert.equal(r.discrepancy_flags.netMismatch, false, `Expected netMismatch=false, got ${JSON.stringify(r)}`);
    assert.equal(r.discrepancy_flags.payDateMismatch, false, `Expected payDateMismatch=false, got ${JSON.stringify(r)}`);
    assert.equal(r.discrepancy_flags.statusMismatch, false, `Expected statusMismatch=false, got ${JSON.stringify(r)}`);
  }

  // Yet both pending_automation alert_memory entries must transition to auto_resolved
  const alertsAfter = harness.supabase.__getRows("alert_memory").filter((a) => a.id === alert1Id || a.id === alert2Id);
  assert.equal(alertsAfter.length, 2);
  for (const a of alertsAfter) {
    assert.equal(a.status, "auto_resolved", `Alert ${a.fingerprint_hash} must auto-resolve when only duplicateAppId is true`);
  }
});
