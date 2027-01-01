import test from "node:test";
import assert from "node:assert/strict";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

resetOfflineHarness();

const {
  changeRetainerMonthlyAmountDirect,
  tidyUpRetainersDirect,
} = await import("../../services/relationalRetainersService.js");
const {
  BRIDGE_ALL_SYNCED_TABS,
  CURRENT_NOTE_BOUNDS_VERSION,
  pushSupabaseClientToSheet,
  recordBridgeStructuralRequests,
  waitForPendingOutboundSheetBridge,
} = await import("../../services/clientSheetBridgeService.js");
const { projectRelationalTabsForBridge } = await import("../../services/sheetBridge/sheetBridgeProjector.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { invalidateSheetContextCache, resolveSupabaseSheetContext } = await import("../../services/masterEngineCore.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineService.js");
const { memoryCache } = await import("../../services/cacheService.js");

function buildLiveRetainerSplitSeed({
  clientId,
  clientName,
  realSheetId,
  masterSheetId,
  seedNum = 12400,
}) {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId,
    clientName,
    clientSheetId: realSheetId,
    masterSheetId,
    includeTabHeaders: true,
  });

  f.tables.clients[0].metadata = {
    ...(f.tables.clients[0].metadata || {}),
    sheet_bridge_mode: "live",
    master_compute_mode: "native",
    comparison_exec_mode: "relational",
  };

  const retJobId = makeSyntheticUuid(seedNum + 1);
  const seriesId = makeSyntheticUuid(seedNum + 2);
  const nextJob1Id = makeSyntheticUuid(seedNum + 3);
  const nextJob2Id = makeSyntheticUuid(seedNum + 4);
  const baseJob = f.tables.pulse_jobs[0];

  // Fixed retainer at row 2 with 8 child months (Oct 2026 .. May 2027) -> rows 3..10
  // Following jobs at row 11 (nextJob1) and row 13 (nextJob2, preserving row 12 blank spacer)
  const monthLabels = [
    { ym: "2026-10", sendDate: "28-Oct-26", real: true, ref: "INV-OCT" },
    { ym: "2026-11", sendDate: "28-Nov-26", real: true, ref: "INV-NOV" },
    { ym: "2026-12", sendDate: "28-Dec-26", real: true, ref: "INV-DEC" },
    { ym: "2027-01", sendDate: "28-Jan-27", real: false, ref: "PLACE-INV-Jan-27-1001" },
    { ym: "2027-02", sendDate: "28-Feb-27", real: false, ref: "PLACE-INV-Feb-27-1002" },
    { ym: "2027-03", sendDate: "28-Mar-27", real: false, ref: "PLACE-INV-Mar-27-1003" },
    { ym: "2027-04", sendDate: "28-Apr-27", real: false, ref: "PLACE-INV-Apr-27-1004" },
    { ym: "2027-05", sendDate: "28-May-27", real: false, ref: "PLACE-INV-May-27-1005" },
    { ym: "2027-06", sendDate: "28-Jun-27", real: false, ref: "PLACE-INV-Jun-27-1006" },
  ];

  f.tables.pulse_retainer_series = [
    {
      id: seriesId,
      client_id: clientId,
      client_name: clientName,
      tab_type: "confirmed",
      series_type: "fixed",
      series_key: "fr::r2::kormotech::retainer",
      customer_name: "Kormotech LLC",
      series_name: "Monthly Retainer",
      vat_applicable: "Yes",
      base_revenue: 1500,
      base_direct_costs: 0,
      billing_interval_months: 1,
      invoice_send_day: 28,
      start_date: "1-Oct-26",
      end_date: "30-Jun-27",
      no_end_date: false,
      metadata: {},
    },
  ];

  f.tables.pulse_jobs = [
    {
      ...baseJob,
      id: retJobId,
      tab_type: "confirmed",
      retainer_series_id: seriesId,
      sort_order: 100,
      sheet_row_num: 2,
      sheet_child_row_count: monthLabels.length,
      customer_name: "Kormotech LLC",
      job_name: "Monthly Retainer",
      project_code: "KOR-1",
      lead_source: "Referral",
      product_line: "PL1",
      vat_applicable: "Yes",
      job_type: "Retainer",
      uneven_split: "",
      revenue: 1500,
      direct_costs: 0,
      recharged_expenses: 0,
      start_date: "1-Oct-26",
      end_date: "30-Jun-27",
      no_end_date: false,
      likelihood_pct: 1,
      is_job_costing: false,
      raw_scalars: {},
      custom_formulas: {},
      field_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
      semantic_formulas: {},
    },
    {
      ...baseJob,
      id: nextJob1Id,
      tab_type: "confirmed",
      retainer_series_id: null,
      sort_order: 200,
      sheet_row_num: 12,
      sheet_child_row_count: 0,
      customer_name: "Following Client A",
      job_name: "Project Alpha",
      project_code: "FA-1",
      vat_applicable: "Yes",
      job_type: "Project",
      uneven_split: "",
      revenue: 3000,
      direct_costs: 0,
      recharged_expenses: 0,
      start_date: "1-Nov-26",
      end_date: "30-Nov-26",
      no_end_date: false,
      likelihood_pct: 1,
      is_job_costing: false,
      raw_scalars: {},
      custom_formulas: {},
      field_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
      semantic_formulas: {},
    },
    // Row 13 intentionally left as blank spacer before Row 14
    {
      ...baseJob,
      id: nextJob2Id,
      tab_type: "confirmed",
      retainer_series_id: null,
      sort_order: 300,
      sheet_row_num: 14,
      sheet_child_row_count: 0,
      customer_name: "Following Client B",
      job_name: "Project Beta",
      project_code: "FB-1",
      vat_applicable: "Yes",
      job_type: "Project",
      uneven_split: "",
      revenue: 4200,
      direct_costs: 0,
      recharged_expenses: 0,
      start_date: "1-Dec-26",
      end_date: "31-Dec-26",
      no_end_date: false,
      likelihood_pct: 1,
      is_job_costing: false,
      raw_scalars: {},
      custom_formulas: {},
      field_formulas: {},
      extra_fields: {},
      cell_notes: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];

  f.tables.pulse_retainer_periods = monthLabels.map((m, idx) => ({
    id: makeSyntheticUuid(seedNum + 100 + idx),
    client_id: clientId,
    client_name: clientName,
    job_id: retJobId,
    retainer_series_id: seriesId,
    tab_type: "confirmed",
    period_index: idx,
    period_ym: m.ym,
    customer_name: "Kormotech LLC",
    job_name: "Monthly Retainer",
    vat_applicable: "Yes",
    revenue: 0,
    direct_costs: 0,
    metadata: { sourceRowOffset: idx + 1 },
  }));

  f.tables.pulse_job_invoices = [
    ...monthLabels.map((m, idx) => ({
      id: makeSyntheticUuid(seedNum + 200 + idx),
      client_id: clientId,
      client_name: clientName,
      job_id: retJobId,
      retainer_period_id: f.tables.pulse_retainer_periods[idx].id,
      row_offset: idx + 1,
      slot_index: 0,
      slot_order: idx,
      amount: 1500,
      invoice_ref: m.ref,
      send_date: m.sendDate,
      days_to_pay: 30,
      status: m.real ? "Sent" : "Planned",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: !m.real,
      raw_cells: [1500, m.ref, m.sendDate, 30, m.real ? "Sent" : "Planned", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: idx >= 3 ? { 0: `Note month ${idx}` } : {},
      field_notes: {},
      semantic_formulas: {},
    })),
    {
      id: makeSyntheticUuid(seedNum + 290),
      client_id: clientId,
      client_name: clientName,
      job_id: nextJob1Id,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 3000,
      invoice_ref: "INV-ALPHA",
      send_date: "15-Nov-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: false,
      raw_cells: [3000, "INV-ALPHA", "15-Nov-26", 30, "Sent", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
      semantic_formulas: {},
    },
    {
      id: makeSyntheticUuid(seedNum + 291),
      client_id: clientId,
      client_name: clientName,
      job_id: nextJob2Id,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: 4200,
      invoice_ref: "INV-BETA",
      send_date: "15-Dec-26",
      days_to_pay: 30,
      status: "Sent",
      of_which_recharged: 0,
      cost_month: "",
      is_placeholder: false,
      raw_cells: [4200, "INV-BETA", "15-Dec-26", 30, "Sent", 0, ""],
      custom_formulas: {},
      field_formulas: {},
      cell_notes: {},
      field_notes: {},
      semantic_formulas: {},
    },
  ];

  // Add future direct expenses on split months so batched expense moves are exercised too
  f.tables.pulse_job_expenses = [3, 4, 5, 6, 7, 8].map((rowOffIdx, k) => ({
    id: makeSyntheticUuid(seedNum + 300 + k),
    client_id: clientId,
    client_name: clientName,
    job_id: retJobId,
    retainer_period_id: f.tables.pulse_retainer_periods[rowOffIdx].id,
    row_offset: rowOffIdx + 1,
    slot_index: 0,
    slot_order: k,
    description: `Contractor month ${rowOffIdx + 1}`,
    amount: 250,
    vat_applicable: "Yes",
    received_date: monthLabels[rowOffIdx].sendDate,
    days_to_pay: 30,
    status: "Planned",
    external_app_id: `PLACE-EXP-${k + 1}`,
    is_placeholder: true,
    raw_cells: [`Contractor month ${rowOffIdx + 1}`, 250, "Yes", monthLabels[rowOffIdx].sendDate, 30, "Planned", `PLACE-EXP-${k + 1}`],
    custom_formulas: {},
    field_formulas: {},
    cell_notes: { 1: `Exp note ${k}` },
    field_notes: {},
    semantic_formulas: {},
  }));

  f.tables.pulse_sheet_bridge_layout_map = [
    {
      id: makeSyntheticUuid(seedNum + 400),
      client_id: clientId,
      client_name: clientName,
      tab_name: "Confirmed",
      entity_type: "job",
      entity_id: retJobId,
      parent_entity_id: null,
      sheet_row_num: 2,
      child_row_count: monthLabels.length,
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: {},
      sheet_cell_notes: {},
      needs_repack: false,
      layout_metadata: {},
    },
    {
      id: makeSyntheticUuid(seedNum + 401),
      client_id: clientId,
      client_name: clientName,
      tab_name: "Confirmed",
      entity_type: "job",
      entity_id: nextJob1Id,
      parent_entity_id: null,
      sheet_row_num: 12,
      child_row_count: 0,
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: {},
      sheet_cell_notes: {},
      needs_repack: false,
      layout_metadata: {},
    },
    {
      id: makeSyntheticUuid(seedNum + 402),
      client_id: clientId,
      client_name: clientName,
      tab_name: "Confirmed",
      entity_type: "job",
      entity_id: nextJob2Id,
      parent_entity_id: null,
      sheet_row_num: 14,
      child_row_count: 0,
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: {},
      sheet_cell_notes: {},
      needs_repack: false,
      layout_metadata: {},
    },
  ];

  return { f, retJobId, seriesId, nextJob1Id, nextJob2Id };
}

test("Cat124.1: Mode B mid-retainer split on live bridge tenant skips blocking sheet push, uses surgical 1-row insertDimension, and syncs cleanly via background bridge", async () => {
  const clientId = makeSyntheticUuid(12401);
  const clientName = "Cat124 Fast Split Client";
  const realSheetId = "1Cat124RealGoogleSheetId0000000000000000";
  const masterSheetId = "sb-master-cat124-fast-split";

  const { f, retJobId, nextJob1Id, nextJob2Id } = buildLiveRetainerSplitSeed({
    clientId,
    clientName,
    realSheetId,
    masterSheetId,
    seedNum: 12410,
  });

  // First seed DB + calc engine so we can project initial sheet tabs & baseline before the split
  resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });
  invalidateSheetContextCache(clientName);
  invalidateMasterEngineCache(clientName, "client");
  memoryCache.clear();

  await recalculateClientPureRelational({ clientId, clientName, persist: true });
  const ctx = await resolveSupabaseSheetContext({ clientName });
  const projectedInitial = await projectRelationalTabsForBridge(ctx, BRIDGE_ALL_SYNCED_TABS, {
    includeNotes: true,
  });

  const bookTabs = {};
  const baselineTabs = {};
  BRIDGE_ALL_SYNCED_TABS.forEach((tName, idx) => {
    const rec = projectedInitial[tName] || { values_grid: [[tName]], formulas_grid: [[tName]], notes_grid: {} };
    const values = (rec.values_grid || []).map((r) => [...r]);
    const formulas = (rec.formulas_grid || rec.values_grid || []).map((r) => [...r]);
    const notes = { ...(rec.notes_grid || {}) };
    while (values.length < (tName === "Confirmed" ? 25 : 10)) values.push([]);
    while (formulas.length < (tName === "Confirmed" ? 25 : 10)) formulas.push([]);
    bookTabs[tName] = {
      sheetId: idx + 1,
      title: tName,
      values,
      formulas,
      notes,
      rowCount: Math.max(values.length, 40),
      colCount: 115,
      ...(tName === "Confirmed"
        ? { rowGroups: [{ range: { sheetId: idx + 1, dimension: "ROWS", startIndex: 2, endIndex: 11 }, depth: 1 }] }
        : {}),
    };
    baselineTabs[tName] = {
      values: values.map((r) => [...r]),
      notes: { ...notes },
      noteBoundsVersion: CURRENT_NOTE_BOUNDS_VERSION,
    };
  });
  bookTabs.OutgNotes = {
    sheetId: 99,
    title: "OutgNotes",
    values: Array.from({ length: 120 }, () => []),
    formulas: Array.from({ length: 120 }, () => []),
    notes: {},
    rowCount: 120,
    colCount: 50,
  };

  // Re-attach live Google Sheet book and persisted baseline without resetting DB
  const { createInMemorySheets } = await import("./helpers/in-memory-sheets.mjs");
  const { rawSheets, rawDrive } = createInMemorySheets({ [realSheetId]: { tabs: bookTabs } });
  globalThis.__pulseOfflineSheets = rawSheets;
  globalThis.__pulseOfflineDrive = rawDrive;

  const supabase = (await import("../../services/supabaseClient.js")).getSupabaseAdmin();
  await supabase.from("pulse_sheet_bridge_baselines").upsert({
    client_id: clientId,
    client_name: clientName,
    drive_version: "1",
    note_bounds_version: CURRENT_NOTE_BOUNDS_VERSION,
    tabs: baselineTabs,
    updated_at: new Date().toISOString(),
  });
  await supabase
    .from("clients")
    .update({
      metadata: {
        ...f.tables.clients[0].metadata,
        sheet_bridge_state: {
          lastSyncedDriveVersion: "1",
          lastPulseWrittenVersion: "1",
        },
      },
    })
    .eq("id", clientId);

  const callsBeforeSplit = rawSheets.__calls.length;
  assert.equal(callsBeforeSplit, 0);

  // Split retainer starting Jan 2027 (month index 0 = Jan, offset 4 -> row 2 + 4 = row 6)
  const splitRes = await changeRetainerMonthlyAmountDirect({
    clientSheetId: realSheetId,
    masterSheetId,
    clientName,
    jobUuid: retJobId,
    changeMonth: 0, // Jan (0-indexed)
    changeYear: 2027,
    newMonthlyAmount: 2250,
    isAdmin: true,
  });

  assert.equal(splitRes.handled, true);
  assert.equal(splitRes.success, true);
  assert.equal(splitRes.newParentRowNum, 6);
  assert.equal(splitRes.newJobName, "Monthly Retainer (Jan 2027-)");

  // CRITICAL: Zero synchronous Google Sheets API calls during interactive split save!
  assert.equal(
    rawSheets.__calls.length,
    0,
    "Mid-retainer split must NOT block on synchronous Google Sheets reads/writes"
  );

  // Verify DB state: new split job at row 6, following jobs shifted +1 preserving blank spacer row 14
  const jobsAfter = supabase.__getRows("pulse_jobs");
  const oldJob = jobsAfter.find((j) => j.id === retJobId);
  const newSplitJob = jobsAfter.find((j) => j.job_name === "Monthly Retainer (Jan 2027-)");
  const shiftedJob1 = jobsAfter.find((j) => j.id === nextJob1Id);
  const shiftedJob2 = jobsAfter.find((j) => j.id === nextJob2Id);

  assert.equal(oldJob.sheet_row_num, 2);
  assert.equal(oldJob.sheet_child_row_count, 3);
  assert.equal(newSplitJob.sheet_row_num, 6);
  assert.equal(newSplitJob.sheet_child_row_count, 6);
  assert.equal(shiftedJob1.sheet_row_num, 13, "Following job 12 shifted uniformly by +1 to row 13");
  assert.equal(shiftedJob2.sheet_row_num, 15, "Following job 14 shifted uniformly by +1 to row 15 (preserving spacer row 14)");

  // Verify all 6 child invoices & 6 expenses moved to newSplitJob with preserved notes
  const movedInvs = supabase.__getRows("pulse_job_invoices").filter((i) => i.job_id === newSplitJob.id);
  const movedExps = supabase.__getRows("pulse_job_expenses").filter((e) => e.job_id === newSplitJob.id);
  assert.equal(movedInvs.length, 6);
  assert.equal(movedExps.length, 6);
  assert.ok(movedInvs.every((i) => i.amount === 2250), "All 6 split placeholder invoices updated to new £2,250 rate");
  assert.equal(movedInvs.find((i) => i.row_offset === 1)?.cell_notes?.["0"], "Note month 3");
  assert.equal(movedExps.find((e) => e.row_offset === 1)?.cell_notes?.["1"], "Exp note 0");

  // Verify 3 surgical structural ops queued in baseline (moveDimension from blank pool, deleteDimensionGroup, updateDimensionProperties)
  const baseRows = supabase.__getRows("pulse_sheet_bridge_baselines");
  const pendingOps = baseRows[0]?.tabs?.__pending_structural_ops || [];
  const moveOp = pendingOps.find((op) => op.tabName === "Confirmed" && op.req?.moveDimension);
  const delGrpOp = pendingOps.find((op) => op.tabName === "Confirmed" && op.req?.deleteDimensionGroup);
  const unhideOp = pendingOps.find((op) => op.tabName === "Confirmed" && op.req?.updateDimensionProperties);
  assert.equal(pendingOps.some((op) => op.tabName === "Confirmed" && op.req?.insertDimension), false, "Must never queue mid-sheet insertDimension on Confirmed");
  assert.deepEqual(moveOp?.req?.moveDimension, {
    source: { sheetId: 1, dimension: "ROWS", startIndex: 5000, endIndex: 5001 },
    destinationIndex: 5,
  });
  assert.deepEqual(delGrpOp?.req?.deleteDimensionGroup?.range, {
    sheetId: 1,
    dimension: "ROWS",
    startIndex: 5,
    endIndex: 6,
  });
  assert.deepEqual(unhideOp?.req?.updateDimensionProperties?.range, {
    sheetId: 1,
    dimension: "ROWS",
    startIndex: 5,
    endIndex: 6,
  });

  // Yield briefly so commitDirectRelationalProjectionToEngine_'s lazy import registers the debounced flush,
  // then await the real debounced background flush via waitForPendingOutboundSheetBridge!
  await new Promise((r) => setTimeout(r, 25));
  await waitForPendingOutboundSheetBridge(clientName);

  // Verify the background bridge run synced cleanly with 0 conflicts and without fetching other tabs

  // Assert Phase 2 only touched Confirmed (never fetched Pipeline/Outgoings/Salaries/Budget/etc.)
  const batchGetCalls = rawSheets.__calls.filter((c) => c.method === "values.batchGet");
  const fetchedRanges = batchGetCalls.flatMap((c) => c.params?.ranges || []);
  assert.ok(fetchedRanges.some((r) => String(r).includes("Confirmed")), "Confirmed must be fetched");
  assert.equal(
    fetchedRanges.some((r) => /Pipeline|Outgoings|Salaries|Budget|NBtoFind|Cash|Performance|Delivered|KeyInfo/.test(String(r))),
    false,
    `Incremental bridge sync must ONLY fetch Confirmed, got: ${JSON.stringify(fetchedRanges)}`
  );

  // Assert live Sheet now has the split parent at Row 6 (0-idx 5), children at Rows 7..12, and Project Alpha untouched at Row 13 (0-idx 12)
  const bookAfter = rawSheets.__getBook(realSheetId);
  const confTab = bookAfter.sheets.find((s) => s.properties.title === "Confirmed");
  assert.equal(confTab.values[1][38], "31-Dec-2026");
  assert.equal(confTab.values[5][1], "Monthly Retainer (Jan 2027-)");
  assert.equal(confTab.values[5][32], 2250);
  assert.equal(confTab.values[6][1], "Monthly Retainer (Jan 2027-)");
  assert.equal(confTab.values[6][41], 2250);
  assert.equal(confTab.values[12][0], "Following Client A");
  assert.equal(confTab.values[14][0], "Following Client B");

  // Assert rowGroup was split around Row 6 (0-idx 5) into [2..5] and [6..12]
  // (merge contiguous bands because in-memory-sheets stores addDimensionGroup intervals unmerged)
  const sortedRawBands = (confTab.rowGroups || [])
    .map((g) => [g.range.startIndex, g.range.endIndex])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const groupBands = [];
  for (const [s, e] of sortedRawBands) {
    const prev = groupBands[groupBands.length - 1];
    if (prev && s <= prev[1]) prev[1] = Math.max(prev[1], e);
    else groupBands.push([s, e]);
  }
  assert.equal(
    groupBands.some(([s, e]) => 5 >= s && 5 < e),
    false,
    "New split parent row (index 5 / Row 6) must not remain inside a collapsed/child rowGroup"
  );
  assert.deepEqual(groupBands, [
    [2, 5],
    [6, 12],
  ]);

  // Assert following jobs (rows 13, 15 -> 0-idx 12, 14) were NOT rewritten via values.batchUpdate (they slid down via insertDimension!)
  const valueUpdates = rawSheets.__calls
    .filter((c) => c.method === "values.batchUpdate")
    .flatMap((c) => c.params?.requestBody?.data || [])
    .map((d) => String(d.range || ""));
  assert.equal(
    valueUpdates.some((r) => /!(?:[A-Z]+)(?:13|15)\b/.test(r)),
    false,
    `Shifted following jobs should slide via insertDimension, not be overwritten cell-by-cell: ${JSON.stringify(valueUpdates)}`
  );
});

test("Cat124.2: pushSupabaseClientToSheet({ tabNames: ['Confirmed'] }) scopes reads/writes to Confirmed and preserves other baseline tabs & pending ops", async () => {
  const clientId = makeSyntheticUuid(12402);
  const clientName = "Cat124 Scoped Push Client";
  const realSheetId = "1Cat124ScopedPushSheet0000000000000000";
  const masterSheetId = "sb-master-cat124-scoped";

  const { f } = buildLiveRetainerSplitSeed({
    clientId,
    clientName,
    realSheetId,
    masterSheetId,
    seedNum: 12450,
  });

  resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });
  invalidateSheetContextCache(clientName);
  invalidateMasterEngineCache(clientName, "client");
  memoryCache.clear();

  await recalculateClientPureRelational({ clientId, clientName, persist: true });
  const ctx = await resolveSupabaseSheetContext({ clientName });
  const projected = await projectRelationalTabsForBridge(ctx, BRIDGE_ALL_SYNCED_TABS, { includeNotes: true });

  const bookTabs = {};
  const baselineTabs = {};
  BRIDGE_ALL_SYNCED_TABS.forEach((tName, idx) => {
    const rec = projected[tName] || { values_grid: [[tName]], formulas_grid: [[tName]], notes_grid: {} };
    const values = (rec.values_grid || []).map((r) => [...r]);
    if (tName === "Confirmed" && values[1]) {
      // Introduce a Confirmed-only drift on sheet
      values[1][1] = "Stale Sheet Job Name";
    }
    while (values.length < 20) values.push([]);
    bookTabs[tName] = {
      sheetId: idx + 1,
      title: tName,
      values,
      formulas: values.map((r) => [...r]),
      notes: { ...(rec.notes_grid || {}) },
      rowCount: 40,
      colCount: 115,
    };
    baselineTabs[tName] = {
      values: [[`${tName}-sentinel`]],
      notes: {},
      noteBoundsVersion: CURRENT_NOTE_BOUNDS_VERSION,
    };
  });

  const { createInMemorySheets } = await import("./helpers/in-memory-sheets.mjs");
  const { rawSheets, rawDrive } = createInMemorySheets({ [realSheetId]: { tabs: bookTabs } });
  globalThis.__pulseOfflineSheets = rawSheets;
  globalThis.__pulseOfflineDrive = rawDrive;

  const supabase = (await import("../../services/supabaseClient.js")).getSupabaseAdmin();
  await supabase.from("pulse_sheet_bridge_baselines").upsert({
    client_id: clientId,
    client_name: clientName,
    drive_version: "1",
    note_bounds_version: CURRENT_NOTE_BOUNDS_VERSION,
    tabs: baselineTabs,
    updated_at: new Date().toISOString(),
  });

  // Record a Pipeline structural op + Confirmed structural op beforehand
  await recordBridgeStructuralRequests(
    clientName,
    [
      { insertDimension: { range: { sheetId: 1, dimension: "ROWS", startIndex: 3, endIndex: 4 } } },
      { insertDimension: { range: { sheetId: 2, dimension: "ROWS", startIndex: 6, endIndex: 7 } } },
    ],
    new Map([
      [1, { tab_name: "Confirmed" }],
      [2, { tab_name: "Pipeline" }],
    ])
  );

  const pushRes = await pushSupabaseClientToSheet(clientName, { tabNames: ["Confirmed"] });
  assert.equal(pushRes.success, true);
  assert.equal(pushRes.tabsSyncedCount, 1);

  const fetchedRanges = rawSheets.__calls
    .filter((c) => c.method === "values.batchGet")
    .flatMap((c) => c.params?.ranges || []);
  assert.ok(fetchedRanges.some((r) => String(r).includes("Confirmed")));
  assert.equal(
    fetchedRanges.some((r) => /Pipeline|Outgoings|OutgNotes|Salaries|Budget|NBtoFind|Cash|Performance|Delivered|KeyInfo/.test(String(r))),
    false,
    `Scoped push must only read Confirmed, got: ${JSON.stringify(fetchedRanges)}`
  );

  const baseAfter = supabase.__getRows("pulse_sheet_bridge_baselines")[0];
  assert.deepEqual(baseAfter.tabs.Pipeline.values, [["Pipeline-sentinel"]], "Untouched baseline tabs must be preserved");
  assert.deepEqual(baseAfter.tabs.Outgoings.values, [["Outgoings-sentinel"]], "Untouched Outgoings baseline must be preserved");
  const remainingOps = baseAfter.tabs.__pending_structural_ops || [];
  assert.equal(remainingOps.some((op) => op.tabName === "Confirmed"), false, "Confirmed structural op cleared");
  assert.equal(remainingOps.some((op) => op.tabName === "Pipeline"), true, "Pipeline structural op preserved");
});

test("Cat124.3: tidyUpRetainersDirect on live bridge tenant returns without blocking on synchronous pushSupabaseClientToSheet", async () => {
  const clientId = makeSyntheticUuid(12403);
  const clientName = "Cat124 Fast Tidy Client";
  const realSheetId = "1Cat124FastTidySheet00000000000000000";
  const masterSheetId = "sb-master-cat124-tidy";

  const { f } = buildLiveRetainerSplitSeed({
    clientId,
    clientName,
    realSheetId,
    masterSheetId,
    seedNum: 12480,
  });

  resetOfflineHarness({
    supabaseSeed: f.tables,
    supabaseOptions: { strictSchema: true },
  });
  invalidateSheetContextCache(clientName);
  invalidateMasterEngineCache(clientName, "client");
  memoryCache.clear();

  const { createInMemorySheets } = await import("./helpers/in-memory-sheets.mjs");
  const { rawSheets, rawDrive } = createInMemorySheets({
    [realSheetId]: {
      tabs: {
        Confirmed: { sheetId: 1, title: "Confirmed", values: [["Client", "Job"]], rowCount: 40, colCount: 115 },
      },
    },
  });
  globalThis.__pulseOfflineSheets = rawSheets;
  globalThis.__pulseOfflineDrive = rawDrive;

  const tidyRes = await tidyUpRetainersDirect({
    clientSheetId: realSheetId,
    masterSheetId,
    clientName,
  });

  assert.equal(tidyRes.handled, true);
  assert.equal(tidyRes.success, true);
  assert.equal(
    rawSheets.__calls.length,
    0,
    "tidyUpRetainersDirect must return without synchronously blocking on Google Sheets calls"
  );
  await new Promise((r) => setTimeout(r, 100));
});
