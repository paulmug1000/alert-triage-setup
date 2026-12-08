import "./helpers/offline-harness.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const { resetOfflineHarness } = await import("./helpers/offline-harness.mjs");
const { computeNativeMgmtRepForClient, invalidateMgmtRepCache } = await import("../../services/mgmtRepEngine.js");
const { fetchOverheadTransactionContext_ } = await import("../../services/eomNarrativeService.js");
const { extractRevenueItemsFromMasterSheet_ } = await import("../../services/eomRevenueCheckService.js");
const { verifyNativeMasterComparisonParity } = await import("../../services/nativeMasterComparisonService.js");
const { resolveBridgeCodecMode_ } = await import("../../services/clientSheetBridgeService.js");
const {
  checkStage6SchemaStatus,
  invalidateStage6SchemaStatusCache,
  loadTenantConnectorConfig,
  patchTenantConnectorConfig,
  loadTenantFinancialTabMeta,
  patchTenantFinancialTabMeta,
  loadTenantReconMeta,
  patchTenantReconMeta,
  loadEstateConnectorConfigsMap,
} = await import("../../services/stage6SchemaStatus.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { invalidateClientRelationalReconCache } = await import("../../services/relationalReconService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { parseSupabaseMigrationsSchema } = await import("../../scripts/lib/supabaseSchemaParser.mjs");

const appRoot = path.resolve(process.cwd());

function clearAllCaches() {
  invalidateStage6SchemaStatusCache();
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateClientRelationalReconCache();
  invalidateTenantKeyInfoCache();
  invalidateMgmtRepCache();
}

test("Cat44.1: Pure relational computeNativeMgmtRepForClient + invalidateMgmtRepCache run with strictSchema and zero Sheets calls", async () => {
  clearAllCaches();
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(44001),
    clientName: "Stage6 MgmtRep Co",
    clientSheetId: "sb-client-stage6-mgmt",
    masterSheetId: "sb-master-stage6-mgmt",
    reconSheetId: "sb-recon-stage6-mgmt",
    includeTabHeaders: false,
  });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.pulse_job_period_recognitions = [
    {
      id: makeSyntheticUuid(44010),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: f.jobConfId,
      scenario_id: "base",
      period_ym: "2026-11",
      tab_type: "confirmed",
      is_retainer: false,
      recognised_revenue: 5000,
      recognised_direct_costs: 1000,
      recognised_net_income: 4000,
    },
  ];
  f.tables.system_config = [
    { key: "template_snapshot::master::MgmtRep", value: { values_grid: Array.from({ length: 1800 }, () => []) } },
  ];

  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: {
      failOnCall: new Error("FATAL: Google Sheets called during pure relational MgmtRep Stage 6 test"),
    },
  });

  const res1 = await computeNativeMgmtRepForClient({
    sheets: rawSheets,
    clientName: f.clientName,
    clientId: f.clientId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey: "2026-11",
    persistToSupabase: true,
    forceMode: "relational",
  });
  assert.ok(Array.isArray(res1?.mgmtGrid) && res1.mgmtGrid.length >= 100, "MgmtRep grid synthesized cleanly");
  assert.equal(res1.mgmtGrid[0][1], "Nov 2026");

  // Warm L1 cache serves repeat read without extra SQL statement query
  const stmtsBeforeWarm = supabase.__opLog.filter((op) => op.table === "pulse_financial_statements").length;
  const resWarm = await computeNativeMgmtRepForClient({
    sheets: rawSheets,
    clientName: f.clientName,
    clientId: f.clientId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey: "2026-11",
    persistToSupabase: true,
    forceMode: "relational",
  });
  const stmtsAfterWarm = supabase.__opLog.filter((op) => op.table === "pulse_financial_statements").length;
  assert.equal(stmtsAfterWarm, stmtsBeforeWarm, "L1 MgmtRep cache avoids repeat SQL reads within TTL");
  assert.deepEqual(resWarm.mgmtGrid[0], res1.mgmtGrid[0]);

  // invalidateMgmtRepCache forces fresh SQL reload on next call
  invalidateMgmtRepCache(f.clientName);
  const resAfterInv = await computeNativeMgmtRepForClient({
    sheets: rawSheets,
    clientName: f.clientName,
    clientId: f.clientId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey: "2026-11",
    persistToSupabase: true,
    forceMode: "relational",
  });
  const stmtsAfterInv = supabase.__opLog.filter((op) => op.table === "pulse_financial_statements").length;
  assert.ok(stmtsAfterInv > stmtsAfterWarm, "invalidateMgmtRepCache clears L1 cache cleanly");
  assert.equal(resAfterInv.mgmtGrid[0][1], "Nov 2026");
  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat44.2: Pure relational EoM services (eomNarrativeService & eomRevenueCheckService) read relational tables with zero Sheets calls", async () => {
  clearAllCaches();
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(44002),
    clientName: "Stage6 EoM Pure Co",
    clientSheetId: "sb-client-stage6-eom",
    masterSheetId: "sb-master-stage6-eom",
    reconSheetId: "sb-recon-stage6-eom",
  });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.pulse_outgoing_period_transactions = [
    {
      id: makeSyntheticUuid(44020),
      client_id: f.clientId,
      client_name: f.clientName,
      period_ym: "2026-11",
      txn_index: 0,
      txn_date: "10-Nov-26",
      supplier_desc: "Figma Inc (Design seats)",
      category: "600 - Office",
      net_amount: 420,
      gross_amount: 504,
      is_unreconciled: false,
    },
  ];
  f.tables.accounting_invoices = [
    {
      id: makeSyntheticUuid(44021),
      client_id: f.clientId,
      client_name: f.clientName,
      external_id: "xinv-44",
      record_kind: "revenue_line",
      invoice_number: "INV-9001",
      contact_name: "Alpha Ltd",
      sub_total: 5000,
      tax_total: 1000,
      total: 6000,
      status: "Authorised",
      issue_date: "2026-11-15",
      sheet_row_num: 2,
      sort_order: 1,
      raw_row: ["xinv-44", "Alpha Ltd", "INV-9001", "Phase 9 Core Build", 5000, "2026-11-15", "Authorised", 0],
    },
  ];
  f.tables.pulse_job_period_recognitions = [
    {
      id: makeSyntheticUuid(44022),
      client_id: f.clientId,
      client_name: f.clientName,
      job_id: f.jobConfId,
      scenario_id: "base",
      period_ym: "2026-11",
      tab_type: "confirmed",
      is_retainer: false,
      recognised_revenue: 5000,
      recognised_direct_costs: 1000,
      recognised_net_income: 4000,
    },
  ];
  f.tables.bank_recon_items.push({
    id: makeSyntheticUuid(44023),
    client_id: f.clientId,
    client_name: f.clientName,
    period_id: f.tables.bank_recon_periods[0].id,
    month_key: "2611",
    item_type: "reconciled",
    row_index: 6,
    is_reconciled: true,
    txn_date: "14-Nov-26",
    account_name: "Main Bank",
    payee: "Cloud Hosting Ltd",
    particulars: "Hosting fees",
    reference: "REF-44",
    out_amount: 350,
    in_amount: 0,
    net_amount: -350,
    vat_amount: 0,
    category: "Outgoings",
    vat_applies: "No",
    is_new: false,
    is_excluded: false,
    matched_cell_coord: "",
    is_resolved: false,
    metadata: {},
    raw_row: ["", 46340, "Main Bank", "Cloud Hosting Ltd", "Hosting fees", "", "REF-44", "", 350, "", "", "", "", "", "", "", "Outgoings"],
    raw_cp: { value: null },
  });

  const { rawSheets } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: {
      failOnCall: new Error("FATAL: Google Sheets called during pure relational EoM Stage 6 test"),
    },
  });

  const ohCtx = await fetchOverheadTransactionContext_(rawSheets, {
    clientName: f.clientName,
    reconSheetId: f.reconSheetId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey: "2026-11",
  });
  assert.equal(ohCtx.reconAvailable, true);
  assert.ok(
    ohCtx.categorisedTransactions.some((t) => t.payee === "Figma Inc" && Number(t.netAmount) === 420),
    "eomNarrativeService reads typed pulse_outgoing_period_transactions directly"
  );
  assert.ok(
    ohCtx.outgoingsBankLines.some((l) => String(l.payee || "").includes("Cloud Hosting Ltd")),
    "eomNarrativeService reads bank_recon_items directly without reconstructRelationalReconTabFromBundle"
  );

  const revRes = await extractRevenueItemsFromMasterSheet_(
    rawSheets,
    f.masterSheetId,
    "2026-11",
    f.clientSheetId,
    f.clientName
  );
  assert.ok(revRes.accountingItems.some((i) => Number(i.amount) === 5000), "Accounting invoices extracted relationally");
  assert.ok(
    revRes.pulseItems.some((p) => p.clientName === "Alpha Ltd" && Number(p.amount) === 5000),
    "Recognised Pulse revenue extracted from pulse_job_period_recognitions"
  );
  assert.equal(rawSheets.__calls.length, 0);
});

test("Cat44.3: stage6SchemaStatus adapter performs lossless JSONB round-trips onto tenant_key_info with strictSchema", async () => {
  clearAllCaches();
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(44003),
    clientName: "Stage6 Schema Adapter Co",
  });
  // Start with no tenant_key_info or legacy config rows so patchTenantConnectorConfig exercises its insert fallback
  f.tables.tenant_key_info = [];
  delete f.tables.pulse_master_sync_configs;
  delete f.tables.pulse_financial_configs;
  delete f.tables.pulse_recon_configs;

  const { supabase } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });

  const st = await checkStage6SchemaStatus({ supabase, forceRefresh: true });
  assert.equal(st.stage6Ready, true, "tenant_key_info.accounting_coa_categories & connector_state present in schema");

  await patchTenantConnectorConfig(
    f.clientId,
    {
      accounting_coa_categories: [{ Code: "400", Name: "Software", Type: "OVERHEADS" }],
      script_properties: { INV_LAST_IMPORT_MODE: "INCREMENTAL" },
      pl_headers: ["Account", "Category", "Nov 26"],
      time_comp_controls: { e2OnOff: true },
    },
    { supabase, clientName: f.clientName }
  );
  const { data: insertedTki } = await supabase
    .from("tenant_key_info")
    .select("client_name, normalized_key")
    .eq("client_id", f.clientId)
    .maybeSingle();
  assert.equal(insertedTki?.client_name, f.clientName);
  assert.ok(
    typeof insertedTki?.normalized_key === "string" && insertedTki.normalized_key.length > 0,
    "Insert fallback populates non-null normalized_key"
  );
  // Second patch merges script_properties without clobbering sibling keys
  await patchTenantConnectorConfig(
    f.clientId,
    { script_properties: { rev_comp_target_month: "2026-11-01" } },
    { supabase, clientName: f.clientName }
  );

  const loadedCfg = await loadTenantConnectorConfig(f.clientId, { supabase });
  assert.equal(loadedCfg.accounting_coa_categories.length, 1);
  assert.equal(loadedCfg.script_properties.INV_LAST_IMPORT_MODE, "INCREMENTAL");
  assert.equal(loadedCfg.script_properties.rev_comp_target_month, "2026-11-01");
  assert.deepEqual(loadedCfg.pl_headers, ["Account", "Category", "Nov 26"]);
  assert.equal(loadedCfg.time_comp_controls.e2OnOff, true);

  await patchTenantFinancialTabMeta(
    f.clientId,
    {
      tab_meta: { Cash: { notes_grid: { "4:6": "Note kept" }, formulas_blueprint: [["should_strip"]] } },
      client_key_info_notes: { "1:1": "FY start note" },
    },
    { supabase, clientName: f.clientName }
  );
  const finMeta = await loadTenantFinancialTabMeta(f.clientId, { supabase });
  assert.equal(finMeta.tab_meta?.Cash?.notes_grid?.["4:6"], "Note kept");
  assert.equal(finMeta.tab_meta?.Cash?.formulas_blueprint, undefined, "Formula blueprints stripped cleanly");
  assert.equal(finMeta.client_key_info_notes?.["1:1"], "FY start note");

  await patchTenantReconMeta(
    f.clientId,
    { tab_list: [{ tab_name: "2611", is_complete: true }] },
    { supabase, clientName: f.clientName }
  );
  const reconMeta = await loadTenantReconMeta(f.clientId, { supabase });
  assert.equal(reconMeta.tab_list?.[0]?.tab_name, "2611");

  const estateMap = await loadEstateConnectorConfigsMap(supabase, [f.clientName]);
  const estateEntry = estateMap.get(f.clientName);
  assert.ok(estateEntry, "loadEstateConnectorConfigsMap returns consolidated tenant entry");
  assert.equal(estateEntry.script_properties?.rev_comp_target_month, "2026-11-01");
});

test("Cat44.4: Stage 6 invariants — legacy config tables dropped from SQL schema & virtual-grid symbols absent from core services", async () => {
  const schema = parseSupabaseMigrationsSchema(path.join(appRoot, "supabase", "migrations"));
  assert.equal(schema.tables.has("pulse_master_sync_configs"), false, "pulse_master_sync_configs dropped by 0043");
  assert.equal(schema.tables.has("pulse_recon_configs"), false, "pulse_recon_configs dropped by 0043");
  assert.equal(schema.tables.has("pulse_financial_configs"), false, "pulse_financial_configs dropped by 0043");
  assert.ok(schema.tables.get("tenant_key_info")?.has("accounting_coa_categories"));
  assert.ok(schema.tables.get("tenant_key_info")?.has("connector_state"));

  assert.equal(
    fs.existsSync(path.join(appRoot, "services", "calcEngine", "jobCalcsGridSynthesizer.js")),
    false,
    "services/calcEngine/jobCalcsGridSynthesizer.js must not exist outside Sheet Bridge"
  );
  assert.equal(
    fs.existsSync(path.join(appRoot, "services", "sheetBridge", "sheetBridgeCalcsSynthesizer.js")),
    true,
    "sheetBridgeCalcsSynthesizer.js isolated in services/sheetBridge/"
  );
  assert.equal(
    fs.existsSync(path.join(appRoot, "services", "sheetBridge", "sheetBridgeTabReconstructor.js")),
    true,
    "sheetBridgeTabReconstructor.js isolated in services/sheetBridge/"
  );

  // Non-bridge core engines must not import Sheet Bridge reconstructors or synthesizer
  for (const relPath of [
    "services/mgmtRepEngine.js",
    "services/eomNarrativeService.js",
    "services/eomRevenueCheckService.js",
    "services/eomReportingControlService.js",
    "services/triageAnalyzerService.js",
    "services/nativeMasterComparisonService.js",
  ]) {
    const src = fs.readFileSync(path.join(appRoot, relPath), "utf8");
    assert.equal(src.includes("sheetBridgeCalcsSynthesizer"), false, `${relPath} must not reference sheetBridgeCalcsSynthesizer`);
    assert.equal(src.includes("reconstructRelationalTabFromBundle"), false, `${relPath} must not call reconstructRelationalTabFromBundle`);
    assert.equal(src.includes("reconstructRelationalReconTabFromBundle"), false, `${relPath} must not call reconstructRelationalReconTabFromBundle`);
    assert.equal(src.includes("reconstructBridgeInputsTabFromBundle"), false, `${relPath} must not call reconstructBridgeInputsTabFromBundle`);
    assert.equal(src.includes("reconstructBridgeReconTabFromBundle"), false, `${relPath} must not call reconstructBridgeReconTabFromBundle`);
  }

  // Sheet Bridge remains permanently live on direct_sql codec (Rule 17)
  assert.equal(resolveBridgeCodecMode_({}), "direct_sql");
  assert.equal(resolveBridgeCodecMode_({ bridgeCodecMode: "legacy_virtual" }), "direct_sql");
});

test("Cat44.5: verifyNativeMasterComparisonParity with skipPhase7aTabs matches Outgoings without bridge tab reconstructor", async () => {
  clearAllCaches();
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(44005),
    clientName: "Stage6 Native Comp Parity Co",
    clientSheetId: "sb-client-stage6-comp",
    masterSheetId: "sb-master-stage6-comp",
    reconSheetId: "sb-recon-stage6-comp",
  });
  f.tables.clients[0].grid_storage_retired = true;

  const { rawSheets } = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: {
      failOnCall: new Error("FATAL: Google Sheets called during pure relational verifyNativeMasterComparisonParity"),
    },
  });

  const res = await verifyNativeMasterComparisonParity({
    clientName: f.clientName,
    source: "db",
    skipPhase7aTabs: true,
  });
  assert.equal(res.clientsChecked, 1);
  assert.equal(res.matchedClientsCount, 1);
  assert.equal(res.mismatchClientsCount, 0);
  assert.equal(res.errorClientsCount, 0);
  assert.equal(res.results?.[0]?.matched, true);
  assert.equal(res.results?.[0]?.error, null);
  assert.equal(rawSheets.__calls.length, 0);
});
