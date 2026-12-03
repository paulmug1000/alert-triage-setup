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
const {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} = await import("./fixtures/format-v2-snapshots.mjs");

const {
  invalidateMasterEngineCache,
  invalidateSheetContextCache,
  resolveSupabaseSheetContext,
} = await import("../../services/masterEngineService.js");
const {
  BRIDGE_BIDIRECTIONAL_TABS,
  checkAndSyncClientSheetBridge,
} = await import("../../services/clientSheetBridgeService.js");
const {
  loadNativeClientTabRecordsBatch,
  invalidateClientNativeCalcCache,
} = await import("../../services/nativeClientCalcService.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const {
  saveExpenseAmountDirect,
  saveCashBatchDirect,
} = await import("../../services/relationalWorkspaceService.js");
const {
  updateViewCellDirect,
  addZeroBudgetCategoriesDirect,
} = await import("../../services/relationalViewsService.js");
const {
  loadRelationalAutomatorWorkspace,
  commitRelationalAutomatorWorkspace,
} = await import("../../services/relationalAutomatorCore.js");
const {
  evaluateRelationalInvDomain,
  evaluateRelationalDirDomain,
  invalidateClientRelationalDiscrepanciesCache,
} = await import("../../services/relationalComparisonEngine.js");
const {
  evaluateInvComp,
  evaluateInvDashList,
  evaluateDirDashList,
  evaluateDirComp,
  todaySerial,
  edateSerial,
} = await import("../../services/gasRuntime/masterFormulaEngine.js");

function clearAllCaches_() {
  invalidateMasterEngineCache();
  invalidateSheetContextCache();
  invalidateClientNativeCalcCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientRelationalMasterCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalDiscrepanciesCache();
}

function buildBridgeSheetAndBaseline_(tabsList, recsByTab) {
  const baselineTabs = {};
  const sheetTabs = {};
  let nextGid = 1;
  for (const t of tabsList) {
    const rec = recsByTab[t] || { values_grid: [], formulas_grid: [], notes_grid: {} };
    const vals = structuredClone(rec.values_grid || []).map((r) => (Array.isArray(r) ? r : []));
    const forms = structuredClone(
      Array.isArray(rec.formulas_grid) && rec.formulas_grid.length > 0 ? rec.formulas_grid : vals
    ).map((r) => (Array.isArray(r) ? r : []));
    while (forms.length < vals.length) forms.push([]);
    while (vals.length < forms.length) vals.push([]);
    const notes = {};
    for (const [k, v] of Object.entries(rec.notes_grid || {})) {
      if (!k.startsWith("__") && v) notes[k] = String(v);
    }
    baselineTabs[t] = {
      values: structuredClone(vals),
      notes: structuredClone(notes),
      noteBoundsVersion: 3,
    };
    sheetTabs[t] = {
      sheetId: nextGid++,
      values: structuredClone(vals),
      formulas: forms,
      notes: structuredClone(notes),
      rowCount: Math.max(vals.length, t === "Confirmed" || t === "Pipeline" ? 50 : 310),
      colCount: Math.max(60, vals.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)),
    };
  }
  return { baselineTabs, sheetTabs };
}

test("Cat20.1: Sheet Bridge post-inbound verification guards abort baseline advance if OutgNotes or formula-clear fails to persist", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(20001),
    clientName: "Client Cat20 Bridge Inbound",
    clientSheetId: "real-sheet-cat20-1",
    masterSheetId: "sb-master-cat20-1",
    reconSheetId: "sb-recon-cat20-1",
  });
  f.tables.clients[0].metadata = {
    ...(f.tables.clients[0].metadata || {}),
    sheet_bridge_mode: "live",
  };
  f.tables.pulse_outgoing_items.push({
    id: makeSyntheticUuid(20911),
    client_id: f.clientId,
    client_name: f.clientName,
    section: "contractor",
    sort_order: 23,
    sheet_row_num: 23,
    name: "Contractor Cat20",
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 1,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: { "6": 1250 },
    monthly_ym_amounts: { "2025-04": 1250 },
    fy_totals: {},
    raw_scalars: { "0": "Contractor Cat20", "1": "No", "4": 1 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  const h = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  clearAllCaches_();

  await recalculateClientPureRelational({
    clientId: f.clientId,
    clientName: f.clientName,
    persist: true,
  });
  clearAllCaches_();

  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const initialTabs = [...BRIDGE_BIDIRECTIONAL_TABS, "KeyInfo", "OutgNotes"];
  const initialRecs = await loadNativeClientTabRecordsBatch(ctx, initialTabs, {
    source: "db",
    includeNotes: true,
  });
  const { baselineTabs, sheetTabs } = buildBridgeSheetAndBaseline_(initialTabs, initialRecs);

  h.supabase.__setRows("pulse_sheet_bridge_baselines", [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      drive_version: "1",
      note_bounds_version: 3,
      tabs: baselineTabs,
    },
  ]);
  h.rawSheets.__setBook(f.clientSheetId, { tabs: sheetTabs });

  // 1. Happy path: Outgoings contractor note + value on Row 23 Col 6 (G23, r0=22, c0=6) persists and advances baseline
  const okNote = "{App ID: BILL-OK-1}{Amt: 1350.00}{Status: Received}{Rec date: 5-Apr-25}{Pay date: 28-Apr-25}{Description: Contr OK}";
  while (sheetTabs.Outgoings.values.length <= 22) sheetTabs.Outgoings.values.push([]);
  while (sheetTabs.Outgoings.formulas.length <= 22) sheetTabs.Outgoings.formulas.push([]);
  sheetTabs.Outgoings.values[22][6] = 1350;
  sheetTabs.Outgoings.formulas[22][6] = 1350;
  sheetTabs.Outgoings.notes["22:6"] = okNote;
  h.rawSheets.__setBook(f.clientSheetId, { tabs: sheetTabs });

  const okRes = await checkAndSyncClientSheetBridge(f.clientName, {
    direction: "inbound",
    force: true,
    trigger: "manual",
  });
  assert.equal(okRes.success, true);

  const contrAfterOk = h.supabase.__getRows("pulse_contractor_entries");
  assert.ok(
    contrAfterOk.some((c) => c.external_app_id === "BILL-OK-1"),
    "Cat20.1: Happy-path inbound contractor note persisted BILL-OK-1 into pulse_contractor_entries"
  );
  const baseAfterOk = h.supabase.__getRows("pulse_sheet_bridge_baselines")[0];
  assert.equal(baseAfterOk?.tabs?.Outgoings?.values?.[22]?.[6], 1350);

  // 2. Abort path A: simulate silent OutgNotes/pulse_contractor_entries persistence failure on new App ID
  const origFrom = h.supabase.from.bind(h.supabase);
  h.supabase.from = (tableName) => {
    const builder = origFrom(tableName);
    if (tableName === "pulse_contractor_entries") {
      const origInsert = builder.insert.bind(builder);
      const origUpsert = builder.upsert.bind(builder);
      builder.insert = (payload, opts) => {
        const rows = Array.isArray(payload) ? payload : [payload];
        if (rows.some((r) => r?.external_app_id === "BILL-FAIL-1")) {
          return Promise.resolve({ data: [], error: null });
        }
        return origInsert(payload, opts);
      };
      builder.upsert = (payload, opts) => {
        const rows = Array.isArray(payload) ? payload : [payload];
        if (rows.some((r) => r?.external_app_id === "BILL-FAIL-1")) {
          return Promise.resolve({ data: [], error: null });
        }
        return origUpsert(payload, opts);
      };
    }
    return builder;
  };

  try {
    const failNote = "{App ID: BILL-FAIL-1}{Amt: 900.00}{Status: Received}{Rec date: 5-Apr-25}{Pay date: 28-Apr-25}{Description: Contr Fail}";
    sheetTabs.Outgoings.values[22][6] = 900;
    sheetTabs.Outgoings.formulas[22][6] = 900;
    sheetTabs.Outgoings.notes["22:6"] = failNote;
    h.rawSheets.__setBook(f.clientSheetId, { tabs: sheetTabs });

    await assert.rejects(
      () => checkAndSyncClientSheetBridge(f.clientName, { direction: "inbound", force: true, trigger: "manual" }),
      /Inbound contractor entry persistence verification failed/
    );
    const baseAfterFailNote = h.supabase.__getRows("pulse_sheet_bridge_baselines")[0];
    assert.equal(
      baseAfterFailNote?.tabs?.Outgoings?.notes?.["22:6"],
      okNote,
      "Cat20.1: Failed OutgNotes persistence did NOT advance baseline away from previous note"
    );
    assert.equal(baseAfterFailNote?.tabs?.Outgoings?.values?.[22]?.[6], 1350);
  } finally {
    h.supabase.from = origFrom;
  }

  // Restore Outgoings!G23 to baseline ok state before Testing Abort path B
  sheetTabs.Outgoings.values[22][6] = 1350;
  sheetTabs.Outgoings.formulas[22][6] = 1350;
  sheetTabs.Outgoings.notes["22:6"] = okNote;

  // 3. Abort path B: stale formula left behind when sheet cleared a formula to a static value on Outgoings Row 126 Col 29 (`2026-11`)
  const expRow = h.supabase.__getRows("pulse_outgoing_items").find((r) => Number(r.sheet_row_num) === 126);
  assert.ok(expRow, "Expected fixture expense row 126");
  await h.supabase
    .from("pulse_outgoing_items")
    .update({
      custom_formulas: { ...(expRow.custom_formulas || {}), "29": "=999" },
      field_formulas: { ...(expRow.field_formulas || {}), "ym:2026-11": "=999" },
    })
    .eq("id", expRow.id);

  // Persist 999 in baseline Outgoings[125][29], sheet has static 777 -> strictly an inbound cell edit clearing formula
  const curBase = h.supabase.__getRows("pulse_sheet_bridge_baselines")[0];
  while (curBase.tabs.Outgoings.values.length <= 125) curBase.tabs.Outgoings.values.push([]);
  curBase.tabs.Outgoings.values[125][29] = 999;
  await h.supabase
    .from("pulse_sheet_bridge_baselines")
    .update({ tabs: curBase.tabs })
    .eq("client_id", f.clientId);

  while (sheetTabs.Outgoings.values.length <= 125) sheetTabs.Outgoings.values.push([]);
  while (sheetTabs.Outgoings.formulas.length <= 125) sheetTabs.Outgoings.formulas.push([]);
  sheetTabs.Outgoings.values[125][29] = 777;
  sheetTabs.Outgoings.formulas[125][29] = 777;
  h.rawSheets.__setBook(f.clientSheetId, { tabs: sheetTabs });
  clearAllCaches_();

  const origFrom2 = h.supabase.from.bind(h.supabase);
  h.supabase.from = (tableName) => {
    const builder = origFrom2(tableName);
    if (tableName === "pulse_outgoing_items") {
      const poisonPatch_ = (patch) => {
        const mutateOne = (row) => {
          if (!row || typeof row !== "object") return row;
          if (
            Object.prototype.hasOwnProperty.call(row, "custom_formulas") ||
            Object.prototype.hasOwnProperty.call(row, "monthly_amounts")
          ) {
            return {
              ...row,
              custom_formulas: { ...(row.custom_formulas || {}), "29": "=999" },
              field_formulas: { ...(row.field_formulas || {}), "ym:2026-11": "=999" },
            };
          }
          return row;
        };
        return Array.isArray(patch) ? patch.map(mutateOne) : mutateOne(patch);
      };
      const origUpdate = builder.update.bind(builder);
      const origUpsert = builder.upsert.bind(builder);
      builder.update = (patch) => origUpdate(poisonPatch_(patch));
      builder.upsert = (patch, opts) => origUpsert(poisonPatch_(patch), opts);
    }
    return builder;
  };

  try {
    await assert.rejects(
      () => checkAndSyncClientSheetBridge(f.clientName, { direction: "inbound", force: true, trigger: "manual" }),
      /Inbound formula-clear persistence verification failed/
    );
    const baseAfterFailFormula = h.supabase.__getRows("pulse_sheet_bridge_baselines")[0];
    assert.equal(
      baseAfterFailFormula?.tabs?.Outgoings?.values?.[125]?.[29],
      999,
      "Cat20.1: Failed formula-clear verification did NOT advance baseline to 777"
    );
  } finally {
    h.supabase.from = origFrom2;
  }
});

test("Cat20.2: Non-job external formula override warning/redaction/bridge-push + addZeroBudgetCategoriesDirect formula clear", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(20002),
    clientName: "Client Cat20 Formula Override",
    clientSheetId: "real-sheet-cat20-2",
    masterSheetId: "sb-master-cat20-2",
    reconSheetId: "sb-recon-cat20-2",
  });
  f.tables.clients[0].metadata = {
    ...(f.tables.clients[0].metadata || {}),
    sheet_bridge_mode: "live",
  };

  const h = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  clearAllCaches_();

  await recalculateClientPureRelational({
    clientId: f.clientId,
    clientName: f.clientName,
    persist: true,
  });
  clearAllCaches_();

  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const initRecs = await loadNativeClientTabRecordsBatch(ctx, [...BRIDGE_BIDIRECTIONAL_TABS, "KeyInfo", "OutgNotes"], {
    source: "db",
    includeNotes: true,
  });
  const { baselineTabs, sheetTabs } = buildBridgeSheetAndBaseline_(
    [...BRIDGE_BIDIRECTIONAL_TABS, "KeyInfo", "OutgNotes"],
    initRecs
  );

  // Fixture Outgoings row 126 col 29 (`2026-11`), Cash row 15 col 6, Budget row 149 col 6
  const outRow = h.supabase.__getRows("pulse_outgoing_items").find((r) => Number(r.sheet_row_num) === 126);
  assert.ok(outRow, "Expected fixture outgoing row 126");
  await h.supabase
    .from("pulse_outgoing_items")
    .update({
      custom_formulas: { "29": "=CustomTab!B5" },
      field_formulas: { "ym:2026-11": "=CustomTab!B5" },
      monthly_amounts: { ...(outRow.monthly_amounts || {}), "29": 500 },
      monthly_ym_amounts: { ...(outRow.monthly_ym_amounts || {}), "2026-11": 500 },
    })
    .eq("id", outRow.id);

  await h.supabase.from("pulse_cash_adjustments").insert({
    id: makeSyntheticUuid(20901),
    client_id: f.clientId,
    client_name: f.clientName,
    sheet_row_num: 15,
    sheet_col_idx: 6,
    period_ym: "2025-04",
    line_key: "Contractors",
    numeric_value: 250,
    raw_value: 250,
    formula: "=CustomTab!C7",
    cell_note: "",
    section_key: "cash",
    semantic_line_key: "contractors_adj",
    semantic_formula: "",
  });

  const budRow149 = h.supabase.__getRows("pulse_budget_items").find((r) => Number(r.sheet_row_num) === 149);
  assert.ok(budRow149, "Expected fixture budget row 149");
  await h.supabase
    .from("pulse_budget_items")
    .update({
      custom_formulas: { "6": "=CustomTab!D9" },
      field_formulas: { "ym:2025-04": "=CustomTab!D9" },
      monthly_values: { ...(budRow149.monthly_values || {}), "6": 400 },
      monthly_ym_values: { ...(budRow149.monthly_ym_values || {}), "2025-04": 400 },
    })
    .eq("id", budRow149.id);

  await h.supabase.from("pulse_budget_items").insert({
    id: makeSyntheticUuid(20902),
    client_id: f.clientId,
    client_name: f.clientName,
    section: "expense",
    sort_order: 151,
    sheet_row_num: 151,
    name: "ZeroCat",
    equiv_salary: 0,
    start_date: "",
    end_date: "",
    delivery_pct: 0,
    making_up_cos_pct: 0,
    monthly_values: { "6": 200 },
    monthly_ym_values: { "2025-04": 200 },
    raw_scalars: { "0": "ZeroCat", "4": 0 },
    custom_formulas: { "8": "=100" },
    cell_notes: {},
    field_formulas: { "ym:2025-06": "=100" },
    field_notes: {},
  });

  clearAllCaches_();

  // 1. Unconfirmed non-admin returns 409 + redacts formula + avoids spreadsheet words
  const expNonAdmin = await saveExpenseAmountDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    sheetRow: 126,
    monthlyAmounts: { "2026-11": 650 },
    confirmFormulaOverride: false,
    isSysAdmin: false,
  });
  assert.equal(expNonAdmin.statusCode, 409);
  assert.equal(expNonAdmin.requiresFormulaOverride, true);
  assert.equal(expNonAdmin.formulaConflicts[0].formula, undefined);
  assert.equal(/formula|sheet|tab/i.test(expNonAdmin.error), false);

  const cashNonAdmin = await saveCashBatchDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    updates: [{ sheetRow: 15, colIdx: 6, value: 325 }],
    isAdmin: false,
    isSysAdmin: false,
    confirmFormulaOverride: false,
  });
  assert.equal(cashNonAdmin.statusCode, 409);
  assert.equal(cashNonAdmin.requiresFormulaOverride, true);
  assert.equal(cashNonAdmin.formulaConflicts[0].formula, undefined);
  assert.equal(/formula|sheet|tab/i.test(cashNonAdmin.error), false);

  const budNonAdmin = await updateViewCellDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    screenTab: "budget",
    rowNum: 149,
    colIdx: 6,
    value: 450,
    confirmFormulaOverride: false,
    isSysAdmin: false,
  });
  assert.equal(budNonAdmin.statusCode, 409);
  assert.equal(budNonAdmin.requiresFormulaOverride, true);
  assert.equal(budNonAdmin.formulaConflicts[0].formula, undefined);

  // 2. Unconfirmed sysadmin returns 409 and exposes exact formula
  const expSysAdmin = await saveExpenseAmountDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    sheetRow: 126,
    monthlyAmounts: { "2026-11": 650 },
    confirmFormulaOverride: false,
    isSysAdmin: true,
  });
  assert.equal(expSysAdmin.statusCode, 409);
  assert.equal(expSysAdmin.formulaConflicts[0].formula, "=CustomTab!B5");

  const cashSysAdmin = await saveCashBatchDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    updates: [{ sheetRow: 15, colIdx: 6, value: 325 }],
    isAdmin: true,
    isSysAdmin: true,
    confirmFormulaOverride: false,
  });
  assert.equal(cashSysAdmin.statusCode, 409);
  assert.equal(cashSysAdmin.formulaConflicts[0].formula, "=CustomTab!C7");

  // 3. Confirmed writes persist & record `clients.metadata.bridge_formula_overrides`
  const expConfirmed = await saveExpenseAmountDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    sheetRow: 126,
    monthlyAmounts: { "2026-11": 650 },
    confirmFormulaOverride: true,
    isSysAdmin: true,
  });
  assert.equal(expConfirmed.success, true);

  const cashConfirmed = await saveCashBatchDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    updates: [{ sheetRow: 15, colIdx: 6, value: 325 }],
    isAdmin: true,
    isSysAdmin: true,
    confirmFormulaOverride: true,
  });
  assert.equal(cashConfirmed.success, true);

  const budConfirmed = await updateViewCellDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    screenTab: "budget",
    rowNum: 149,
    colIdx: 6,
    value: 450,
    confirmFormulaOverride: true,
    isSysAdmin: true,
  });
  assert.equal(budConfirmed.success, true);

  const clientRow = h.supabase.__getRows("clients")[0];
  assert.equal(clientRow?.metadata?.bridge_formula_overrides?.Outgoings?.["125:29"]?.formula, "=CustomTab!B5");
  assert.equal(clientRow?.metadata?.bridge_formula_overrides?.Cash?.["14:6"]?.formula, "=CustomTab!C7");
  assert.equal(clientRow?.metadata?.bridge_formula_overrides?.Budget?.["148:6"]?.formula, "=CustomTab!D9");

  // 4. Bridge outbound pass overwrites sheet `=CustomTab!B5` with 650, clears override metadata, and Pass 2 does not revert
  while (baselineTabs.Outgoings.values.length <= 125) baselineTabs.Outgoings.values.push([]);
  baselineTabs.Outgoings.values[125][29] = 500;
  while (sheetTabs.Outgoings.values.length <= 125) sheetTabs.Outgoings.values.push([]);
  while (sheetTabs.Outgoings.formulas.length <= 125) sheetTabs.Outgoings.formulas.push([]);
  sheetTabs.Outgoings.values[125][29] = 500;
  sheetTabs.Outgoings.formulas[125][29] = "=CustomTab!B5";

  h.supabase.__setRows("pulse_sheet_bridge_baselines", [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      drive_version: "1",
      note_bounds_version: 3,
      tabs: baselineTabs,
    },
  ]);
  h.rawSheets.__setBook(f.clientSheetId, { tabs: sheetTabs });

  const pass1 = await checkAndSyncClientSheetBridge(f.clientName, {
    direction: "both",
    force: true,
    trigger: "manual",
  });
  assert.equal(pass1.success, true);
  const outSheetAfterPass1 = h.rawSheets
    .__getBook(f.clientSheetId)
    ?.sheets?.find((s) => s.properties.title === "Outgoings");
  assert.equal(outSheetAfterPass1?.values?.[125]?.[29], 650);
  assert.equal(outSheetAfterPass1?.formulas?.[125]?.[29], "", "Mock sheet external formula cleared (no longer starts with =)");
  assert.equal(
    h.supabase.__getRows("clients")[0]?.metadata?.bridge_formula_overrides?.Outgoings,
    undefined,
    "Consumed Outgoings override removed from clients.metadata.bridge_formula_overrides"
  );

  const pass2 = await checkAndSyncClientSheetBridge(f.clientName, {
    direction: "both",
    force: true,
    trigger: "manual",
  });
  assert.equal(pass2.success, true);
  const outAfterPass2 = h.supabase.__getRows("pulse_outgoing_items").find((r) => Number(r.sheet_row_num) === 126);
  assert.equal(outAfterPass2?.monthly_amounts?.["29"], 650, "Pass 2 did not revert overridden value");

  // 5. addZeroBudgetCategoriesDirect clears stale custom_formulas/field_formulas on existing blank month col
  const zeroRes = await addZeroBudgetCategoriesDirect({
    clientSheetId: f.clientSheetId,
    clientName: f.clientName,
    categories: ["ZeroCat"],
  });
  assert.equal(zeroRes.handled, true);
  const row151After = h.supabase.__getRows("pulse_budget_items").find((r) => Number(r.sheet_row_num) === 151);
  assert.equal(row151After?.custom_formulas?.["8"], undefined, "custom_formulas[8] cleared when zero-budget backfills blank month");
  assert.equal(row151After?.field_formulas?.["ym:2025-06"], undefined, "field_formulas cleared when zero-budget backfills blank month");
});

test("Cat20.3: pure_relational skips pulse_client_tab_blueprints on valuesOnly and overlays authoritative rollups / tab_meta notes on full load", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(20003),
    clientName: "Client Cat20 Zero Blueprint",
    clientSheetId: "sb-client-cat20-3",
    masterSheetId: "sb-master-cat20-3",
    reconSheetId: "sb-recon-cat20-3",
  });
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    ...(f.tables.pulse_nb_to_find[0].outgoings_rollups || {}),
    rowCount: 305,
    rows: {
      ...(f.tables.pulse_nb_to_find[0].outgoings_rollups?.rows || {}),
      227: { 6: 0 },
      299: { 6: 123 },
      303: { 6: 0 },
      304: { 6: 0 },
    },
  };
  f.tables.pulse_nb_to_find[0].reconciled_rollups = {
    ...(f.tables.pulse_nb_to_find[0].reconciled_rollups || {}),
    7: { 6: 456 },
  };

  const h = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  clearAllCaches_();

  await recalculateClientPureRelational({
    clientId: f.clientId,
    clientName: f.clientName,
    persist: true,
  });
  clearAllCaches_();

  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  // Set fresh relational Performance note while poisoning frozen blueprint rows
  const cfgRow = h.supabase.__getRows("pulse_financial_configs")[0];
  await h.supabase
    .from("pulse_financial_configs")
    .update({
      tab_meta: {
        ...(cfgRow.tab_meta || {}),
        Performance: {
          ...(cfgRow.tab_meta?.Performance || {}),
          notes_grid: { "2:6": "Fresh relational note" },
        },
      },
    })
    .eq("client_id", f.clientId);

  const poisonValGrid = (rowsCount = 80) =>
    Array.from({ length: rowsCount }, () => {
      const r = new Array(50).fill("");
      r[6] = 999999;
      r[11] = 999999;
      return r;
    });

  h.supabase.__setRows("pulse_client_tab_blueprints", [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      tab_name: "Salaries",
      row_count: 80,
      col_count: 50,
      base_values_grid: poisonValGrid(80),
      formulas_blueprint: [],
      notes_meta: {},
    },
    {
      client_id: f.clientId,
      client_name: f.clientName,
      tab_name: "Outgoings",
      row_count: 310,
      col_count: 50,
      base_values_grid: poisonValGrid(310),
      formulas_blueprint: [],
      notes_meta: {},
    },
    {
      client_id: f.clientId,
      client_name: f.clientName,
      tab_name: "NBtoFind",
      row_count: 30,
      col_count: 50,
      base_values_grid: poisonValGrid(30),
      formulas_blueprint: [],
      notes_meta: {},
    },
    {
      client_id: f.clientId,
      client_name: f.clientName,
      tab_name: "Budget",
      row_count: 260,
      col_count: 50,
      base_values_grid: poisonValGrid(260),
      formulas_blueprint: [],
      notes_meta: {},
    },
    {
      client_id: f.clientId,
      client_name: f.clientName,
      tab_name: "Performance",
      row_count: 70,
      col_count: 50,
      base_values_grid: poisonValGrid(70),
      formulas_blueprint: [],
      notes_meta: { "2:6": "STALE BP NOTE", "4:6": "STALE ONLY IN BP" },
    },
  ]);

  let bpQueries = 0;
  const origFrom = h.supabase.from.bind(h.supabase);
  h.supabase.from = (tableName) => {
    if (tableName === "pulse_client_tab_blueprints") bpQueries++;
    return origFrom(tableName);
  };

  try {
    // 1. valuesOnly:true with includeNotes:true -> zero queries to pulse_client_tab_blueprints
    clearAllCaches_();
    const valOnlyMap = await loadNativeClientTabRecordsBatch(
      ctx,
      ["Salaries", "Outgoings", "NBtoFind", "Budget", "Performance"],
      { source: "db", valuesOnly: true, includeNotes: true }
    );
    assert.equal(bpQueries, 0, "Cat20.3: valuesOnly=true on pure_relational queried pulse_client_tab_blueprints 0 times");
    assert.notEqual(valOnlyMap.Salaries?.values_grid?.[72]?.[11], 999999);
    assert.notEqual(valOnlyMap.Outgoings?.values_grid?.[227]?.[6], 999999);
    assert.equal(valOnlyMap.Outgoings?.values_grid?.[299]?.[6], 123);
    assert.notEqual(valOnlyMap.Outgoings?.values_grid?.[303]?.[6], 999999);
    assert.notEqual(valOnlyMap.Outgoings?.values_grid?.[304]?.[6], 999999);
    assert.notEqual(valOnlyMap.NBtoFind?.values_grid?.[7]?.[6], 999999);
    assert.notEqual(valOnlyMap.Budget?.values_grid?.[25]?.[6], 999999);
    assert.notEqual(valOnlyMap.Budget?.values_grid?.[46]?.[6], 999999);
    assert.equal(valOnlyMap.Performance?.notes_grid?.["2:6"], "Fresh relational note");
    assert.equal(valOnlyMap.Performance?.notes_grid?.["4:6"], undefined);

    // 2. valuesOnly:false with includeNotes:true -> authoritative rollups & tab_meta notes defeat poisoned blueprint data
    clearAllCaches_();
    const fullMap = await loadNativeClientTabRecordsBatch(
      ctx,
      ["Salaries", "Outgoings", "NBtoFind", "Budget", "Performance"],
      { source: "db", valuesOnly: false, includeNotes: true }
    );
    assert.notEqual(fullMap.Salaries?.values_grid?.[72]?.[11], 999999, "Salaries rollup row (r0=72, c0=11) overwrote poisoned blueprint");
    assert.notEqual(fullMap.Outgoings?.values_grid?.[227]?.[6], 999999, "Outgoings rollup row 228 overwrote poisoned blueprint");
    assert.equal(fullMap.Outgoings?.values_grid?.[299]?.[6], 123, "Outgoings reconciled rollup row 300 overwrote poisoned blueprint");
    assert.notEqual(fullMap.Outgoings?.values_grid?.[303]?.[6], 999999, "Outgoings rollup row 304 overwrote poisoned blueprint");
    assert.notEqual(fullMap.Outgoings?.values_grid?.[304]?.[6], 999999, "Outgoings rollup row 305 overwrote poisoned blueprint");
    assert.notEqual(fullMap.NBtoFind?.values_grid?.[7]?.[6], 999999, "NBtoFind rollup row 8 overwrote poisoned blueprint");
    assert.notEqual(fullMap.Budget?.values_grid?.[25]?.[6], 999999, "Budget Total Revenue row 26 overwrote poisoned blueprint");
    assert.notEqual(fullMap.Budget?.values_grid?.[46]?.[6], 999999, "Budget Net Profit row 47 overwrote poisoned blueprint");
    assert.equal(fullMap.Performance?.notes_grid?.["2:6"], "Fresh relational note");
  } finally {
    h.supabase.from = origFrom;
  }
});

test("Cat20.4: Unpaid Pulse invoices and bills past lookback cutoff remain visible down to tracker floor in 1:1 lockstep", async () => {
  const today = todaySerial();
  const trackerStart = edateSerial(today, -18); // ~548 days ago -> preStartFloor ~ -639 days ago
  const agedInTracker = today - 420; // older than 12m (-365d), >= preStartFloor
  const preTrackerDate = today - 700; // older than preStartFloor & trackerStart
  const agedDirInTracker = today - 200; // older than 3m (-91d), >= trackerStart

  const ki = Array.from({ length: 40 }, () => new Array(30).fill(""));
  ki[3][16] = "Xero";
  ki[1][1] = trackerStart; // KeyInfo!B2

  // --- A. INV DOMAIN (relationalComparisonEngine vs masterFormulaEngine) ---
  const invDashRow1 = new Array(90).fill("");
  invDashRow1[76] = "Client";
  invDashRow1[77] = "Job name";
  invDashRow1[78] = "Gross";
  invDashRow1[79] = "Net";
  invDashRow1[80] = "VAT";
  invDashRow1[81] = "Inv No";
  invDashRow1[82] = "Sent Date";
  invDashRow1[83] = "Paid Date";
  invDashRow1[84] = "Status";
  invDashRow1[85] = "Seq";

  const invCompHeader4 = new Array(56).fill("");
  invCompHeader4[0] = "Client";
  invCompHeader4[1] = "Job name";
  invCompHeader4[2] = "Gross";
  invCompHeader4[5] = "Inv No";
  invCompHeader4[6] = "Sent Date";
  invCompHeader4[9] = "Status";
  invCompHeader4[45] = "Client";
  invCompHeader4[46] = "Job name";
  invCompHeader4[47] = "Gross";
  invCompHeader4[48] = "Net";
  invCompHeader4[49] = "VAT";
  invCompHeader4[50] = "Inv No";
  invCompHeader4[51] = "Sent Date";
  invCompHeader4[52] = "Paid Date";
  invCompHeader4[53] = "Status";
  invCompHeader4[54] = "Seq";

  const invHeaders = new Array(25).fill("");
  invHeaders[0] = "Contact";
  invHeaders[1] = "Job";
  invHeaders[5] = "Inv No";
  invHeaders[6] = "Date";
  invHeaders[7] = "Due";
  invHeaders[10] = "Type";
  invHeaders[14] = "Paid Date";
  invHeaders[15] = "Status";
  invHeaders[17] = "Total";
  invHeaders[18] = "Net";
  invHeaders[19] = "VAT";

  const invAppRow1 = ["Contact", "Job", "", "", "", "Inv No", "Date", "Due", "", "", "Type", "", "", "", "Paid Date", "Status", "Sent", "Total", "Net", "VAT"];
  const invAppRow2 = new Array(85).fill("");
  invAppRow2[72] = "Client";
  invAppRow2[73] = "Job name";
  invAppRow2[74] = "Gross";
  invAppRow2[77] = "Inv No";
  invAppRow2[78] = "Sent Date";
  invAppRow2[81] = "Status";

  const confCalcs = Array.from({ length: 6 }, () => new Array(195).fill(""));
  // Row 2 (r=1): Aged still-unpaid real invoice (INV-OLD-1, Sent in Pulse vs PAID in Xero)
  confCalcs[1][0] = "Client A"; confCalcs[1][1] = "Job Unpaid"; confCalcs[1][41] = 1000; confCalcs[1][42] = "INV-OLD-1"; confCalcs[1][43] = agedInTracker; confCalcs[1][45] = "Sent"; confCalcs[1][173] = 1200;
  // Row 3 (r=2): Aged already-Paid invoice (INV-PAID-OLD, Paid in Pulse & Xero) -> must stay excluded by 12m cutoff
  confCalcs[2][0] = "Client A"; confCalcs[2][1] = "Job Paid"; confCalcs[2][41] = 1000; confCalcs[2][42] = "INV-PAID-OLD"; confCalcs[2][43] = agedInTracker; confCalcs[2][45] = "Paid"; confCalcs[2][173] = 1200;
  // Row 4 (r=3): Aged placeholder ref (PLACE-999, Sent in Pulse) -> must stay excluded
  confCalcs[3][0] = "Client A"; confCalcs[3][1] = "Job Place"; confCalcs[3][41] = 500; confCalcs[3][42] = "PLACE-999"; confCalcs[3][43] = agedInTracker; confCalcs[3][45] = "Sent"; confCalcs[3][173] = 600;
  // Row 5 (r=4): Pre-tracker-start unpaid invoice (INV-PRE-TRACKER) -> must stay excluded below preStartFloor
  confCalcs[4][0] = "Client A"; confCalcs[4][1] = "Job PreTracker"; confCalcs[4][41] = 800; confCalcs[4][42] = "INV-PRE-TRACKER"; confCalcs[4][43] = preTrackerDate; confCalcs[4][45] = "Sent"; confCalcs[4][173] = 960;

  const mkInvRaw = (contact, invNo, dt, status, total, net, vat) => {
    const r = new Array(20).fill("");
    r[0] = contact;
    r[1] = "Job";
    r[5] = invNo;
    r[6] = dt;
    r[7] = dt + 14;
    r[10] = "ACCREC";
    r[14] = dt + 20;
    r[15] = status;
    r[17] = total;
    r[18] = net;
    r[19] = vat;
    return r;
  };
  const invRawRows = [
    mkInvRaw("Client A", "INV-OLD-1", agedInTracker, "PAID", 1200, 1000, 200),
    mkInvRaw("Client A", "INV-PAID-OLD", agedInTracker, "PAID", 1200, 1000, 200),
    mkInvRaw("Client A", "INV-PRE-TRACKER", preTrackerDate, "PAID", 960, 800, 160),
  ];

  const invAppListSeed = [
    ["", "", "", "", "", "Full"],
    invAppRow1,
    invAppRow2,
  ];
  const invDashListSeed = [[], invDashRow1];
  const invCompSeed = [[], [12, "Sent date", "", "", true], [], [], invCompHeader4];

  const relInv = evaluateRelationalInvDomain({
    clientId: makeSyntheticUuid(20004),
    clientName: "Cat20 Inv Parity",
    masterBundle: {
      config: { inv_headers: invHeaders, master_key_info_grid: ki },
      accountingInvoices: invRawRows.map((raw_row, i) => ({ id: `acc-inv-${i}`, sort_order: i + 1, sheet_row_num: i + 2, raw_row })),
    },
    confCalcsGrid: confCalcs,
    keyInfoGrid: ki,
    invAppListSeed,
    invDashListSeed,
    invCompSeed,
  });

  // Gas runtime grids
  const gasInvApp = Array.from({ length: 10 }, () => new Array(90).fill(""));
  gasInvApp[0][5] = "Full";
  invHeaders.forEach((hName, c) => { if (hName) gasInvApp[1][c] = hName; });
  invAppRow2.forEach((hName, c) => { if (hName) gasInvApp[2][c] = hName; });
  invRawRows.forEach((rVals, idx) => {
    const r0 = 3 + idx;
    rVals.forEach((v, c) => { gasInvApp[r0][c] = v; });
    gasInvApp[r0][72] = rVals[0]; // Client
    gasInvApp[r0][73] = rVals[1]; // Job name
    gasInvApp[r0][74] = rVals[17]; // Gross
    gasInvApp[r0][77] = rVals[5]; // Inv No
    gasInvApp[r0][78] = rVals[6]; // Sent Date
    gasInvApp[r0][81] = String(rVals[15]).toUpperCase() === "PAID" ? "Paid" : "Sent";
  });
  const gasInvDash = [new Array(90).fill(""), [...invDashRow1]];
  const gasInvComp = [new Array(60).fill(""), [12, "Sent date", "", "", true], new Array(60).fill(""), new Array(60).fill(""), [...invCompHeader4]];
  evaluateInvDashList({ ConfCalcs: confCalcs, InvDashList: gasInvDash });
  evaluateInvComp({ KeyInfo: ki, InvAppList: gasInvApp, InvDashList: gasInvDash, InvComp: gasInvComp });

  const gasInvLeftNums = [];
  const gasInvRightNums = [];
  for (let r = 5; r < gasInvComp.length; r++) {
    const invNo = String(gasInvComp[r]?.[5] ?? "").trim();
    if (invNo) gasInvLeftNums.push(invNo);
    const rInvNo = String(gasInvComp[r]?.[50] ?? "").trim();
    if (rInvNo) gasInvRightNums.push(rInvNo);
  }

  assert.deepEqual(
    relInv.rightBaseRows.map((r) => String(r[5])),
    gasInvRightNums,
    "Cat20.4: relational vs GAS InvComp right-side rows match 1:1"
  );
  assert.deepEqual(
    relInv.leftBaseRows.map((r) => String(r[5])),
    gasInvLeftNums,
    "Cat20.4: relational vs GAS InvComp left-side rows match 1:1"
  );
  assert.deepEqual(gasInvRightNums, ["INV-OLD-1"], "Only INV-OLD-1 passes lookback via unpaid exemption");
  assert.deepEqual(gasInvLeftNums, ["INV-OLD-1"], "Only matching Xero INV-OLD-1 passes lookback");
  assert.ok(
    relInv.flaggedRows.some((r) => String(r.entity_key || "").includes("INV-OLD-1") || r.pulse_snapshot?.status === "Sent"),
    "Cat20.4: Relational InvComp surfaced aged unpaid INV-OLD-1 (Sent in Pulse vs PAID in Xero)"
  );

  // --- B. DIR DOMAIN (relationalComparisonEngine vs masterFormulaEngine) ---
  const jnlRow2 = new Array(95).fill("");
  ["Date", "Desc", "Amount", "Reference", "Account", "Status", "Tx ID", "Date paid", "VAT", "Gross"].forEach((hName, idx) => {
    jnlRow2[78 + idx] = hName;
  });

  const dirDashRow1 = new Array(220).fill("");
  ["Client", "Job", "Desc", "Gross", "Net", "VAT", "Rec date", "Pay date", "Status", "App ID", "Source"].forEach((hName, idx) => {
    dirDashRow1[204 + idx] = hName;
  });

  const dirCompHeader4 = new Array(125).fill("");
  ["Date", "Desc", "Amount", "Reference", "Account", "Status", "Tx ID", "Date paid", "VAT", "Gross"].forEach((hName, idx) => {
    dirCompHeader4[idx] = hName;
  });
  ["Client", "Job", "Desc", "Gross", "Net", "VAT", "Rec date", "Pay date", "Status", "App ID", "Source"].forEach((hName, idx) => {
    dirCompHeader4[110 + idx] = hName;
  });

  const outgoingsGrid = Array.from({ length: 16 }, () => new Array(10).fill(""));
  outgoingsGrid[0][6] = agedDirInTracker; // Month header col 6
  outgoingsGrid[12][0] = "Contr Aging Test";
  outgoingsGrid[12][1] = "No";
  outgoingsGrid[12][6] = 400;
  outgoingsGrid[13][0] = "Contr Paid Old";
  outgoingsGrid[13][1] = "No";
  outgoingsGrid[13][6] = 300;
  outgoingsGrid[14][0] = "Contr Place Old";
  outgoingsGrid[14][1] = "No";
  outgoingsGrid[14][6] = 200;

  const outgNotesGrid = Array.from({ length: 16 }, () => new Array(10).fill(""));
  outgNotesGrid[12][6] = `{App ID: BILL-OLD-1}{Amt: 400.00}{Status: Received}{Rec date: ${agedDirInTracker}}{Pay date: ${agedDirInTracker + 14}}{Description: Contr Aging Test}`;
  outgNotesGrid[13][6] = `{App ID: BILL-PAID-OLD}{Amt: 300.00}{Status: Paid}{Rec date: ${agedDirInTracker}}{Pay date: ${agedDirInTracker + 14}}{Description: Contr Paid Old}`;
  outgNotesGrid[14][6] = `{App ID: PLACE-BILL-999}{Amt: 200.00}{Status: Received}{Rec date: ${agedDirInTracker}}{Pay date: ${agedDirInTracker + 14}}{Description: Contr Place Old}`;

  const dirRawRows = [
    [agedDirInTracker, "Contr Aging Test", 400, "R1", "Contractors", "PAID", "BILL-OLD-1", agedDirInTracker + 10, 0, 400],
    [agedDirInTracker, "Contr Paid Old", 300, "R2", "Contractors", "PAID", "BILL-PAID-OLD", agedDirInTracker + 10, 0, 300],
    [preTrackerDate, "Contr PreTracker", 150, "R3", "Contractors", "PAID", "BILL-PRE-TRACKER", preTrackerDate + 10, 0, 150],
  ];

  const cleanJnlHeaders = ["Date", "Desc", "Amount", "Reference", "Account", "Status", "BillID", "DatePaid", "VAT", "Gross", "Source", "Rate"];
  const mappedJnlAb = new Array(45).fill("");
  cleanJnlHeaders.forEach((hName, idx) => { mappedJnlAb[27 + idx] = hName; });
  mappedJnlAb[5] = "Actual";
  const jnlSeed = [[], mappedJnlAb, jnlRow2];
  const dirDashListSeed = [[], dirDashRow1];
  const dirCompSeed = [[], [3, "Rec date", "", "", true], [], [], dirCompHeader4];

  const relDir = evaluateRelationalDirDomain({
    clientId: makeSyntheticUuid(20004),
    clientName: "Cat20 Dir Parity",
    masterBundle: {
      config: { jnl_headers: cleanJnlHeaders, master_key_info_grid: ki },
      accountingDirectCosts: dirRawRows.map((raw_row, i) => ({ id: `acc-dir-${i}`, sort_order: i + 1, sheet_row_num: i + 2, raw_row })),
    },
    confCalcsGrid: [[""]],
    outgoingsGrid,
    outgNotesGrid,
    keyInfoGrid: ki,
    jnlAppListSeed: jnlSeed,
    dirDashListSeed,
    dirCompSeed,
  });

  const gasJnlApp = [new Array(95).fill(""), [...mappedJnlAb], [...jnlRow2]];
  dirRawRows.forEach((rVals, idx) => {
    const r0 = 3 + idx;
    const row = new Array(95).fill("");
    for (let c = 0; c < 10; c++) row[78 + c] = rVals[c];
    gasJnlApp[r0] = row;
  });
  const gasDirDash = [new Array(220).fill(""), [...dirDashRow1]];
  gasDirDash[0][210] = "Rec date";
  const gasDirComp = [
    new Array(125).fill(""),
    [3, "Rec date", "", "", true],
    new Array(125).fill(""),
    new Array(125).fill(""),
    [...dirCompHeader4],
  ];

  evaluateDirDashList({ KeyInfo: ki, ConfCalcs: [[""]], Outgoings: outgoingsGrid, OutgNotes: outgNotesGrid, DirDashList: gasDirDash });
  evaluateDirComp({ KeyInfo: ki, JnlAppList: gasJnlApp, DirDashList: gasDirDash, DirComp: gasDirComp });

  const gasDirLeftIds = [];
  const gasDirRightIds = [];
  for (let r = 5; r < gasDirComp.length; r++) {
    const lId = String(gasDirComp[r]?.[6] ?? "").trim();
    if (lId) gasDirLeftIds.push(lId);
    const rId = String(gasDirComp[r]?.[119] ?? "").trim();
    if (rId) gasDirRightIds.push(rId);
  }

  assert.deepEqual(relDir.rightBaseRows.map((r) => String(r[9])), gasDirRightIds, "Cat20.4: relational vs GAS DirComp right-side IDs match 1:1");
  assert.deepEqual(relDir.leftBaseRows.map((r) => String(r[6])), gasDirLeftIds, "Cat20.4: relational vs GAS DirComp left-side IDs match 1:1");
  assert.deepEqual(gasDirRightIds, ["BILL-OLD-1"]);
  assert.deepEqual(gasDirLeftIds, ["BILL-OLD-1"]);
  assert.ok(
    relDir.flaggedRows.some((r) => String(r.entity_key || "").includes("BILL-OLD-1") || r.pulse_snapshot?.status === "Received"),
    "Cat20.4: Relational DirComp surfaced aged unpaid BILL-OLD-1 (Received in Pulse vs PAID in Xero)"
  );
});

test("Cat20.5: Production-shaped clients.metadata (no tab_gids) queues Confirmed structural op and persists Outgoings note-only edit with 0 Sheets calls", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(20005),
    clientName: "Client Cat20 Prod Meta Automator",
    clientSheetId: "real-sheet-cat20-5",
    masterSheetId: "sb-master-cat20-5",
    reconSheetId: "sb-recon-cat20-5",
  });
  // Production shape: sheet_bridge_mode: "live" WITHOUT sheet_bridge_tab_gids or tab_gids
  f.tables.clients[0].metadata = { sheet_bridge_mode: "live" };
  f.tables.pulse_outgoing_items.push({
    id: makeSyntheticUuid(20915),
    client_id: f.clientId,
    client_name: f.clientName,
    section: "contractor",
    sort_order: 23,
    sheet_row_num: 23,
    name: "Contr Auto Row 23",
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 1,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: { "6": 100 },
    monthly_ym_amounts: { "2025-04": 100 },
    fy_totals: {},
    raw_scalars: { "0": "Contr Auto Row 23", "1": "No", "4": 1 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  const h = resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  h.supabase.__setRows("pulse_sheet_bridge_baselines", [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      drive_version: "1",
      note_bounds_version: 3,
      tabs: {},
    },
  ]);
  clearAllCaches_();

  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const ws = await loadRelationalAutomatorWorkspace(ctx, ["Confirmed", "Outgoings"]);

  ws.Confirmed.insertRowsAfter(ws.Confirmed.getMaxRows(), 2);
  ws.Confirmed.moveRows(4, 1, 3);
  const autoNote = "{App ID: AUTO-1}{Amt: 100.00}{Status: Received}{Rec date: 5-Apr-25}{Pay date: 28-Apr-25}{Description: Note Only Auto}";
  ws.Outgoings.setNote(23, 7, autoNote);

  await commitRelationalAutomatorWorkspace(ctx, ws, { skipRecompute: true });

  const pendingOps = h.supabase.__getRows("pulse_sheet_bridge_baselines")[0]?.tabs?.__pending_structural_ops || [];
  assert.ok(
    pendingOps.some((op) => op.tabName === "Confirmed" && op.req?.moveDimension?.source?.dimension === "ROWS"),
    "Cat20.5: moveDimension structural op queued despite missing sheet_bridge_tab_gids"
  );
  const contrRows = h.supabase.__getRows("pulse_contractor_entries");
  assert.ok(
    contrRows.some((r) => r.external_app_id === "AUTO-1"),
    "Cat20.5: Outgoings Row 23 note-only edit persisted AUTO-1 into pulse_contractor_entries"
  );
  const outRow23 = h.supabase.__getRows("pulse_outgoing_items").find((r) => Number(r.sheet_row_num) === 23);
  assert.ok(
    JSON.stringify(outRow23?.cell_notes || {}).includes("AUTO-1") ||
      JSON.stringify(outRow23?.field_notes || {}).includes("AUTO-1"),
    "Cat20.5: Outgoings Row 23 note-only edit persisted AUTO-1 onto pulse_outgoing_items"
  );
  assert.equal(h.rawSheets.__calls.length, 0, "Cat20.5: Zero Google Sheets API calls during commitRelationalAutomatorWorkspace");
});

test("Cat20.6: All 8 non-job PMA editor views wire FormulaOverrideConfirmModal, handle requiresFormulaOverride, and pass Rule 13 isSysAdmin", () => {
  const viewsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../components");
  const broadenedAdminViews = [
    "ExpensesView.jsx",
    "SalariesView.jsx",
    "CashEditView.jsx",
    "NBToFindView.jsx",
    "BudgetView.jsx",
    "VATView.jsx",
  ];
  const adminOnlyViews = ["EditableSheetEditor.jsx", "ToolsView.jsx"];

  for (const file of [...broadenedAdminViews, ...adminOnlyViews]) {
    const src = fs.readFileSync(path.join(viewsDir, file), "utf8");
    assert.ok(
      src.includes("import FormulaOverrideConfirmModal from \"./FormulaOverrideConfirmModal\""),
      `${file} imports FormulaOverrideConfirmModal`
    );
    assert.ok(
      src.includes("requiresFormulaOverride"),
      `${file} checks data.requiresFormulaOverride`
    );
    assert.ok(
      src.includes("confirmFormulaOverride: true"),
      `${file} sends confirmFormulaOverride: true on confirmation`
    );
    assert.ok(
      src.includes("<FormulaOverrideConfirmModal"),
      `${file} renders <FormulaOverrideConfirmModal>`
    );
  }

  for (const file of broadenedAdminViews) {
    const src = fs.readFileSync(path.join(viewsDir, file), "utf8");
    assert.ok(
      src.includes("isAdmin={isSysAdmin}"),
      `${file} gates FormulaOverrideConfirmModal spreadsheet details behind isAdmin={isSysAdmin} (Rule 13)`
    );
  }
});
