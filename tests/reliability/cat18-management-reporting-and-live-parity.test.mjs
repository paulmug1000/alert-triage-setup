import {
  resetOfflineHarness,
  createMockReqRes,
} from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache, resolveSupabaseSheetContext } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache, computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { invalidateClientNativeCalcCache, loadNativeClientTabRecordsBatch } = await import("../../services/nativeClientCalcService.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { synthesizeMonthlyGrid } = await import("../../services/calcEngine/jobCalcsGridSynthesizer.js");
const {
  BRIDGE_BIDIRECTIONAL_TABS,
  checkAndSyncClientSheetBridge,
} = await import("../../services/clientSheetBridgeService.js");
const { formatCellForDisplay } = await import("../../services/gasRuntime/sheetValueUtils.js");
const {
  parseNumber,
  parseRatioValue,
  parseMonthInfo,
  computeNativeMgmtRepForClient,
  resolveCanonicalChartIdForSlideElement,
  updateGoogleSlidesPresentationNative,
} = await import("../../services/mgmtRepEngine.js");
const {
  renderMgmtRepChartsFromGrid,
} = await import("../../services/mgmtRepChartRenderer.js");
const {
  updateReconTabNative_,
  findSubsetMatchingSum_,
  findRevenueSubsetSum_,
  extractRevenueItemsFromMasterSheet_,
  assertPresentationOwnedByClient_,
  handleEomSaveReportingConfig,
  handleEomSaveChartRef,
  handleEomSaveRevenueCheckNotes,
} = await import("../../services/eomTools.js");
const {
  fetchOverheadTransactionContext_,
  handleEomApplyNarrativeToDeck,
} = await import("../../services/eomNarrativeService.js");

function clearAllCaches() {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientNativeCalcCache();
}

function makeStrictHarness(fixture, extra = {}) {
  clearAllCaches();
  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    ...extra,
  });
}

test("Cat18.1: AST Shadow synthesizeMonthlyGrid emits Monthly!$FW contractor formulas & 37th sentinel month header", async () => {
  const fyCalendar = computeFyCalendar("2025-11-01");
  const m0Breakdown = Array.from({ length: 36 }, (_, idx) =>
    idx === 0
      ? {
        confirmedItems: [{ client: "Acme", job: "Retainer A", type: "Retainer", revenue: 12000 }],
        pipelineItems: [],
      }
      : { confirmedItems: [], pipelineItems: [] }
  );

  const valuesOnlyRes = synthesizeMonthlyGrid({
    monthlyBreakdown: m0Breakdown,
    fyCalendar,
    includeContractorFormulas: false,
  });
  assert.ok(Array.isArray(valuesOnlyRes), "valuesOnly synthesizeMonthlyGrid returns 2D array directly");
  assert.equal(valuesOnlyRes[0].length, 15, "valuesOnly synthesizeMonthlyGrid preserves 15-col layout");

  const withFormulasRes = synthesizeMonthlyGrid({
    monthlyBreakdown: m0Breakdown,
    fyCalendar,
    includeContractorFormulas: true,
  });
  assert.equal(withFormulasRes.valuesGrid[2].length, 180, "includeContractorFormulas emits 180 cols covering FT:FX");
  assert.equal(
    withFormulasRes.valuesGrid[2][175],
    "Contractors paid in the month (notes metadata version)",
    "Monthly Col FT (idx 175) header populated"
  );
  // Month 1 data starts at r0=4; block enforces Math.max(rawRowCount, 70) + 3 trailing blank rows
  const fwFormulaRow5 = String(withFormulasRes.formulasGrid[4]?.[178] || "");
  assert.ok(
    fwFormulaRow5.includes("FILTER(OutgNotes!$GZ$3:$GZ$1002"),
    `Expected Monthly!$FW5 FILTER(OutgNotes!$GZ$3:$GZ$1002,...) formula, got: ${fwFormulaRow5}`
  );
  const nonEmptyRows = withFormulasRes.valuesGrid.filter((r) => Array.isArray(r) && r.length > 0 && r[0] !== "");
  const lastRow = nonEmptyRows[nonEmptyRows.length - 1];
  const month36Start = fyCalendar.months[35].startSerial;
  assert.ok(lastRow[0] > month36Start, "Appends 37th sentinel month header row after month 36");
});

test("Cat18.2: clientSheetBridgeService outbound pass self-heals drifted OutgNotes!G13:AV111 even when Outgoings delta is 0", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(18020),
    clientName: "Bridge OutgNotes Heal Co",
    clientSheetId: "sheet-bridge-heal-18020",
    masterSheetId: "sb-master-heal-18020",
    reconSheetId: "sb-recon-heal-18020",
  });
  f.tables.clients[0].client_mode = "supabase";
  f.tables.clients[0].client_sheet_id = "sheet-bridge-heal-18020";
  f.tables.clients[0].sheet_bridge_mode = "live";
  f.tables.clients[0].metadata = {
    ...(f.tables.clients[0].metadata || {}),
    sheet_bridge_mode: "live",
  };
  f.tables.pulse_client_tab_blueprints = [];

  // Put a contractor outgoing item at sheet_row_num = 23 (r0 = 22) with a populated Outgoings note at Col AM (c0 = 38)
  const expectedNote = "{App ID: PLACE-EXP-Jun-27-HEAL-1}{Amt: 4032.00}{Status: }{Rec date: 10-Jul-26}{Pay date: 14-Aug-26}{Description: Heal test}";
  const targetOutRow = f.tables.pulse_outgoing_items.find((r) => r.sheet_row_num === 23) || {
    ...f.tables.pulse_outgoing_items[0],
    id: makeSyntheticUuid(18029),
    section: "cos",
    sort_order: 23,
    sheet_row_num: 23,
    name: "Contractor Co",
    monthly_amounts: { "38": 4032 },
    monthly_ym_amounts: {},
    fy_totals: {},
    raw_scalars: {},
    custom_formulas: {},
    cell_notes: { "38": expectedNote },
    field_formulas: {},
    field_notes: {},
  };
  if (!f.tables.pulse_outgoing_items.includes(targetOutRow)) {
    targetOutRow.cell_notes = { "38": expectedNote };
    f.tables.pulse_outgoing_items.push(targetOutRow);
  } else {
    targetOutRow.cell_notes = { ...(targetOutRow.cell_notes || {}), "38": expectedNote };
  }

  const h = makeStrictHarness(f);
  await recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true });
  clearAllCaches();

  const ctx = await resolveSupabaseSheetContext({ clientName: f.clientName });
  const initialTabs = [...BRIDGE_BIDIRECTIONAL_TABS, "KeyInfo", "OutgNotes"];
  const recs = await loadNativeClientTabRecordsBatch(ctx, initialTabs, { source: "db", includeNotes: true });

  const baselineTabs = {};
  const sheetTabs = {};
  let gid = 1;
  for (const t of initialTabs) {
    const rec = recs[t] || { values_grid: [], formulas_grid: [], notes_grid: {} };
    const vals = structuredClone(rec.values_grid || []);
    const forms = structuredClone(Array.isArray(rec.formulas_grid) && rec.formulas_grid.length > 0 ? rec.formulas_grid : vals);
    const notes = {};
    for (const [k, v] of Object.entries(rec.notes_grid || {})) {
      if (!k.startsWith("__") && v) notes[k] = String(v);
    }
    baselineTabs[t] = { values: structuredClone(vals), notes: structuredClone(notes), noteBoundsVersion: 3 };
    sheetTabs[t] = {
      sheetId: gid++,
      values: structuredClone(vals),
      formulas: structuredClone(forms),
      notes: structuredClone(notes),
      rowCount: Math.max(vals.length, 310),
      colCount: Math.max(60, vals.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)),
    };
  }

  // Ensure Outgoings note at r0=22, c0=38 matches baseline (0 Outgoings delta!),
  // while simulating drifted empty OutgNotes!AM23 (r0=22, c0=38) on the live Google Sheet
  baselineTabs.Outgoings.notes["22:38"] = expectedNote;
  sheetTabs.Outgoings.notes["22:38"] = expectedNote;
  while (sheetTabs.OutgNotes.values.length <= 22) sheetTabs.OutgNotes.values.push([]);
  while (sheetTabs.OutgNotes.values[22].length <= 38) sheetTabs.OutgNotes.values[22].push("");
  sheetTabs.OutgNotes.values[22][38] = "";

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

  const bridgeRes = await checkAndSyncClientSheetBridge(f.clientName, { force: true, direction: "outbound" });
  assert.equal(Boolean(bridgeRes?.skipped), false, "Bridge outbound pass should execute");
  const outgNotesTab = h.rawSheets.__getBook(f.clientSheetId)?.sheets?.find((s) => s.properties?.title === "OutgNotes");
  const healedVal = outgNotesTab?.values?.[22]?.[38];
  assert.equal(healedVal, expectedNote, "Outbound bridge pass self-healed drifted OutgNotes!AM23 cell");
});

test("Cat18.3: MgmtRep pure-relational parity, Month 12 O2, Section J, QuarterOutcome/Snapshot, chart bounds & Storage cleanup (0 Sheets calls)", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(18030),
    clientName: "MgmtRep Parity 18 Co",
    clientSheetId: "sb-client-mgmt-18030",
    masterSheetId: "sb-master-mgmt-18030",
    reconSheetId: "sb-recon-mgmt-18030",
    includeTabHeaders: false,
  });
  const baseDashStmt = f.tables.pulse_financial_statements.find((s) => s.statement_type === "dashboard" && s.row_index === 15);
  if (baseDashStmt) {
    const mkDashRow = (rowIdx, label, val) => ({
      ...baseDashStmt,
      row_index: rowIdx,
      section: "expenses",
      line_label: label,
      fy1_months: new Array(12).fill(val),
      fy1_total: val * 12,
      fy2_months: new Array(12).fill(val),
      fy2_total: val * 12,
      fy3_months: new Array(12).fill(val),
      fy3_total: val * 12,
      raw_row: [label, "", "", "", "", "", ...new Array(12).fill(val), val * 12],
    });
    f.tables.pulse_financial_statements.push(
      mkDashRow(9, "Total revenue", 5000),
      mkDashRow(18, "Gross profit", 4000),
      mkDashRow(26, "Total non-delivery costs", 1500),
      mkDashRow(30, "Operating profit", 2500)
    );
  }
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.tenant_key_info[0].standard_lead_sources = ["Src01-Referral"];
  f.tables.users = [
    { email: "admin@example.com", full_name: "Admin", role: "Admin", assigned_clients: ["*"], status: "Active", sheet_row_index: 2 },
  ];
  f.tables.pulse_client_tab_blueprints = [];
  const masterKeyInfo = Array.from({ length: 75 }, () => new Array(10).fill(""));
  masterKeyInfo[31][6] = "Src01-Referral"; // KeyInfo!G32 (6-char prefix + short label "Referral")
  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      master_key_info_grid: masterKeyInfo,
      data_chg_alert_grid: [],
      crm_comp_controls: {},
    },
  ];
  // Add Section I + Section J entries (both case variants "Referral" / "referral" in FY Month 12 fyLastYm)
  const fyCal = computeFyCalendar(f.tables.tenant_key_info[0].fy_start_date);
  const fyLastYm = fyCal.months[11].ym;
  const [yLast, mLast] = fyLastYm.split("-").map(Number);
  const mLastAbbr = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][mLast - 1];
  const fyLastStart = `1-${mLastAbbr}-${yLast}`;
  const fyLastMid = `15-${mLastAbbr}-${yLast}`;
  const fyLastEnd = `${new Date(Date.UTC(yLast, mLast, 0)).getUTCDate()}-${mLastAbbr}-${yLast}`;

  const baseConf = f.tables.pulse_jobs[0];
  const basePipe = f.tables.pulse_jobs[1];
  f.tables.pulse_jobs = [
    ...f.tables.pulse_jobs.map((j) => ({ ...j, raw_scalars: {} })),
    {
      ...baseConf,
      id: makeSyntheticUuid(18037),
      sort_order: 4,
      sheet_row_num: 4,
      customer_name: "Alpha M12 Co",
      job_name: "Core Retainer M12",
      project_code: "P18-C1",
      date_confirmed: fyLastMid,
      lead_source: "Direct",
      revenue: 4000,
      direct_costs: 0,
      job_type: "Project",
      start_date: fyLastStart,
      end_date: fyLastEnd,
      raw_scalars: {},
    },
    {
      ...basePipe,
      id: makeSyntheticUuid(18038),
      sort_order: 4,
      sheet_row_num: 4,
      customer_name: "Prospect One",
      job_name: "New Deal A",
      project_code: "P18-P1",
      date_confirmed: fyLastMid,
      lead_source: "Src01-Referral",
      revenue: 5000,
      direct_costs: 0,
      job_type: "Project",
      start_date: fyLastStart,
      end_date: fyLastEnd,
      likelihood_pct: 0.5,
      raw_scalars: {},
    },
    {
      ...basePipe,
      id: makeSyntheticUuid(18039),
      sort_order: 5,
      sheet_row_num: 5,
      customer_name: "Prospect Two",
      job_name: "New Deal B",
      project_code: "P18-P2",
      date_confirmed: fyLastMid,
      lead_source: "src01-referral",
      revenue: 3000,
      direct_costs: 0,
      job_type: "Project",
      start_date: fyLastStart,
      end_date: fyLastEnd,
      likelihood_pct: 0.5,
      raw_scalars: {},
    },
  ];
  f.tables.system_config = [
    {
      key: "template_snapshot::master::MgmtRep",
      value: { values_grid: Array.from({ length: 1800 }, () => []) },
    },
  ];

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called during MgmtRep pure-relational test") });

  // Unit invariants on parsers and cell display formatting
  assert.equal(parseRatioValue(-4.0), -4.0, "parseRatioValue(-4.0) must NOT divide by 100");
  assert.equal(parseNumber("€1,234.50"), 1234.5, "parseNumber handles € and commas");
  assert.deepEqual(parseMonthInfo("01/10/2026"), { year: 2026, month: 10 }, "parseMonthInfo handles UK DD/MM/YYYY");
  assert.equal(formatCellForDisplay("client", "Dashboard", 87, 6, 1234.6), "£1,235", "Dashboard target row 88 formats whole GBP");
  assert.equal(formatCellForDisplay("client", "Budget", 48, 6, 0.246), "25%", "Budget Row 49 (Operating profit %) formats whole %");

  // Run computeNativeMgmtRepForClient targeting month 12 of the FY (fyLastYm) -> verifies O2 + AB27 + QuarterOutcome/Snapshot + Section J
  const res = await computeNativeMgmtRepForClient({
    sheets: null,
    clientName: f.clientName,
    clientId: f.clientId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey: fyLastYm,
    persistToSupabase: false,
    forceMode: "relational",
  });
  const grid = res.mgmtGrid;
  assert.ok(Number(grid?.[1]?.[14]) > 0, `Month 12 report populates O2 nextMonthCol1 (${grid?.[1]?.[14]})`);
  assert.equal(grid?.[26]?.[27], "Total non-delivery costs", "MgmtRep!AB27 copies Dashboard!A26 verbatim");
  assert.ok(String(grid?.[201]?.[20] || "").startsWith("Q4"), `QuarterOutcome U202 header populated (${grid?.[201]?.[20]})`);
  assert.ok(String(grid?.[203]?.[2] || "").startsWith("Q4"), `QuarterSnapshot C204 populated (${grid?.[203]?.[2]})`);
  assert.ok(String(grid?.[1449]?.[0] || "").trim().length > 0, `Client breakdown Section I populates at Row 1450 (${grid?.[1449]?.[0]})`);

  // Section J merges case-insensitive "Referral" + "referral" in Pipeline 12m filtered rows (row 2270+, r0 = 2269..2309)
  let referralMatches = 0;
  for (let r = 2269; r < 2310; r++) {
    if (String(grid[r]?.[0] || "").toLowerCase() === "referral") referralMatches++;
  }
  assert.equal(referralMatches, 1, "Section J merges case-insensitive lead sources into one row");

  // Render charts: Cashflow >= 0 floor (no forced -20k) + Slide 4/9 scan bounds
  grid[830][29] = grid[830][29] || "Apr 26";
  grid[832][29] = 10000;
  grid[833][29] = 15000;
  grid[834][29] = 20000;
  const charts = renderMgmtRepChartsFromGrid(grid);
  assert.ok(Array.isArray(charts) && charts.length >= 6, "renderMgmtRepChartsFromGrid returns full chart set");
  const cfChart = charts.find((c) => c.id === "cashflow_forecast");
  assert.ok(cfChart?.svg && !cfChart.svg.includes("-20k"), "Cashflow chart removes forced -20k floor when all balances >= 0");

  // Chart resolver priority & YTD vs Month Pie check
  const mkSlide = (notesTxt, titleTxt) => ({
    pageElements: [
      { shape: { text: { textElements: [{ textRun: { content: titleTxt } }] } } },
    ],
    slideProperties: {
      notesPage: {
        pageElements: [
          { shape: { text: { textElements: [{ textRun: { content: notesTxt } }] } } },
        ],
      },
    },
  });
  const emptyMap = new Map();
  const noteHit = resolveCanonicalChartIdForSlideElement(
    mkSlide("Data: [Bookings12]", "Bookings per month"),
    { objectId: "e1", sheetsChart: { chartId: 999 } },
    [{ objectId: "e1", sheetsChart: { chartId: 999 } }],
    emptyMap
  );
  assert.equal(noteHit, 854929283, "resolveCanonicalChartIdForSlideElement respects speaker-note priority for [Bookings12]");
  const trendHit = resolveCanonicalChartIdForSlideElement(
    mkSlide("", "Income & profit over time"),
    { objectId: "e2", sheetsChart: { chartId: 998 } },
    [{ objectId: "e2", sheetsChart: { chartId: 998 } }],
    emptyMap
  );
  assert.equal(trendHit, 891278136, "resolveCanonicalChartIdForSlideElement matches 'income & profit over time'");
  const ytdPieHit = resolveCanonicalChartIdForSlideElement(
    mkSlide("", "YTD breakdown by client"),
    { objectId: "e3", sheetsChart: { chartId: 997 } },
    [{ objectId: "e3", sheetsChart: { chartId: 997 } }],
    emptyMap
  );
  assert.equal(ytdPieHit, 2003233270, "resolveCanonicalChartIdForSlideElement routes YTD pie cleanly");
  const monthPieHit = resolveCanonicalChartIdForSlideElement(
    mkSlide("", "Income by client (Month)"),
    { objectId: "e4", sheetsChart: { chartId: 996 } },
    [{ objectId: "e4", sheetsChart: { chartId: 996 } }],
    emptyMap
  );
  assert.equal(monthPieHit, 937912976, "resolveCanonicalChartIdForSlideElement routes Month pie without colliding with YTD pie");

  // updateGoogleSlidesPresentationNative: prevMonthYearText + Storage try...finally cleanup on Slides error
  const removedPaths = [];
  const uploadedPaths = [];
  h.supabase.storage = {
    listBuckets: async () => ({ data: [{ name: "eom-report-charts" }] }),
    from: () => ({
      upload: async (path) => {
        uploadedPaths.push(path);
        return { error: null };
      },
      createSignedUrl: async (path) => ({ data: { signedUrl: `https://example.test/${path}` } }),
      remove: async (paths) => {
        removedPaths.push(...paths);
        return { error: null };
      },
    }),
  };

  let batchCalls = 0;
  const replaceAllRequests = [];
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => ({
        data: {
          title: "Test Deck",
          slides: [
            {
              objectId: "slide1",
              pageElements: [
                {
                  objectId: "chart1",
                  size: { width: { magnitude: 1000000, unit: "EMU" }, height: { magnitude: 600000, unit: "EMU" } },
                  transform: { scaleX: 1, scaleY: 1, translateX: 0, translateY: 0, unit: "EMU" },
                  sheetsChart: { chartId: 999 },
                },
              ],
              slideProperties: {
                notesPage: {
                  pageElements: [{ shape: { text: { textElements: [{ textRun: { content: "[Bookings12]" } }] } } }],
                },
              },
            },
          ],
        },
      }),
      batchUpdate: async ({ requestBody }) => {
        batchCalls++;
        for (const req of requestBody.requests || []) {
          if (req.replaceAllText) replaceAllRequests.push(req.replaceAllText);
        }
        if (batchCalls === 1) {
          throw new Error("Simulated Slides batch failure after upload");
        }
        return { data: {} };
      },
    },
  };

  await assert.rejects(
    () =>
      updateGoogleSlidesPresentationNative({
        presentationId: "1AbCdEfGhIjKlMnOpQrStUvWxYz123456",
        mgmtGrid: grid,
        chartRefsList: [],
        targetMonthKey: "2026-01",
        mode: "GENERATE",
        skipChartRefresh: false,
      }),
    /Simulated Slides batch failure/
  );
  assert.ok(uploadedPaths.length > 0, "Chart PNG uploaded to storage before Slides failure");
  assert.deepEqual(removedPaths, uploadedPaths, "try...finally removed all uploaded Storage PNGs even on Slides error");
  const prevRolloverIdx = replaceAllRequests.findIndex(
    (r) => r.containsText?.text === "December 2025" && r.replaceText === "January 2026"
  );
  const prevPlaceholderIdx = replaceAllRequests.findIndex(
    (r) => r.containsText?.text === "{{Previous Month Year}}" && r.replaceText === "December 2025"
  );
  assert.ok(prevRolloverIdx >= 0, "2026-01 rolls over 'December 2025' -> 'January 2026'");
  assert.ok(prevPlaceholderIdx > prevRolloverIdx, "Substitutes '{{Previous Month Year}}' -> 'December 2025' after rollover");

  assert.equal(h.rawSheets.__calls.length, 0, "MgmtRep tests made strictly zero Sheets calls");
});

test("Cat18.4: EoM tools & narrative security, relational Recon, revenue fail-closed errors & step caps (0 Sheets calls)", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(18040),
    clientName: "EoM Parity Security Co",
    clientSheetId: "sb-client-eom-18040",
    masterSheetId: "sb-master-eom-18040",
    reconSheetId: "sb-recon-eom-18040",
  });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.tenant_key_info[0].standard_lead_sources = ["Src01-Referral"];
  f.tables.users = [
    { email: "admin@example.com", full_name: "Admin", role: "Admin", assigned_clients: ["*"], status: "Active", sheet_row_index: 2 },
  ];
  f.tables.clients[0].metadata = {
    ...(f.tables.clients[0].metadata || {}),
    reconMode: "relational",
    mgmtReportsFolderUrl: "https://drive.google.com/drive/folders/folderAllowed1234567890",
  };
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.bank_recon_periods = [];
  f.tables.bank_recon_items = [];
  f.tables.pulse_recon_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      template_meta: { values_grid: [["Template"]], notes_grid: {} },
    },
  ];
  f.tables.system_config = [
    {
      key: "eom_reporting_control_state",
      value: {
        seededAt: "2026-10-01T00:00:00.000Z",
        configsByClient: {
          "EoM Parity Security Co": {
            folderUrl: "https://drive.google.com/drive/folders/folderAllowed1234567890",
          },
        },
        reportsLogByClient: {
          "EoM Parity Security Co": [
            {
              month: "2026-10",
              reportUrl: "https://docs.google.com/presentation/d/1OwnedPresId123456789012345/edit",
            },
          ],
        },
        narrativeDrafts: {},
      },
    },
    {
      key: "eom_revenue_checks_state",
      value: {
        checks: {
          "EoM Parity Security Co::2026-10": {
            clientName: "EoM Parity Security Co",
            monthKey: "2026-10",
            notes: { "item-1": { reasonTag: "Timing", noteText: "Old note" } },
            comparisonData: {
              clientVariances: [{ id: "item-1", reasonTag: "Timing", noteText: "Old note" }],
              unmatchedAccounting: [],
              unmatchedPulse: [],
            },
          },
        },
      },
    },
  ];
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    rowCount: 305,
    rows: {
      299: {
        6: JSON.stringify([{ d: "2026-10-05", s: "Adobe Systems (CC)", c: "Software", n: 450, g: 540 }]),
      },
    },
  };

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called during EoM pure-relational test") });

  // 1. updateReconTabNative_ runs relationally with empty reconSheetId when clientName is passed
  await updateReconTabNative_(null, "", "2026-10", f.clientName);
  const periods = h.supabase.__getRows("bank_recon_periods");
  assert.ok(periods.some((p) => p.month_key === "2610"), "updateReconTabNative_ created 2610 period relationally without reconSheetId");

  // 2. extractRevenueItemsFromMasterSheet_ propagates missing/failed RevFromApp rather than returning £0 matched silently
  h.supabase.__setRows("pulse_accounting_invoices", []);
  await assert.rejects(
    () =>
      extractRevenueItemsFromMasterSheet_(
        {
          spreadsheets: {
            values: {
              get: async () => {
                throw new Error("Simulated Sheets RevFromApp failure");
              },
            },
          },
        },
        "1RealLegacyMasterSheetId12345",
        "2026-10",
        "1RealLegacyClientSheetId12345",
        "Legacy Unseeded Client"
      ),
    /Simulated Sheets RevFromApp failure/
  );

  // 3. fetchOverheadTransactionContext_ uses nbRecord.outgoings_rollups fallback with 0 Sheets calls
  const startMonthYm = computeFyCalendar(f.tables.tenant_key_info[0].fy_start_date).months[0].ym;
  const ovCtx = await fetchOverheadTransactionContext_(null, {
    clientName: f.clientName,
    masterSheetId: f.masterSheetId,
    clientSheetId: f.clientSheetId,
    reportMonthKey: startMonthYm,
  });
  assert.equal(ovCtx.reconAvailable, true, "fetchOverheadTransactionContext_ loaded row 300 from nbRecord.outgoings_rollups");
  assert.ok(Array.isArray(ovCtx.categoriesMap.Software) && ovCtx.categoriesMap.Software.length === 1);

  // 4. assertPresentationOwnedByClient_ & handleEomApplyNarrativeToDeck fail closed on foreign presentation ID
  const badOwn = await assertPresentationOwnedByClient_({
    clientName: f.clientName,
    presentationId: "1ForeignAttackerDeck9999999999",
  });
  assert.equal(badOwn.ok, false, "Unauthorized presentation fails ownership check");

  const { req: badApplyReq, res: badApplyRes } = createMockReqRes({
    sessionUser: { email: "admin@example.com", isAdmin: true, role: "Admin" },
    body: {
      clientName: f.clientName,
      reportMonthKey: "2026-10",
      presentationId: "1ForeignAttackerDeck9999999999",
      slideUpdates: [{ slideNumber: 1, newText: "Test" }],
    },
  });
  await handleEomApplyNarrativeToDeck(badApplyReq, badApplyRes, null);
  assert.equal(badApplyRes.statusCode, 403, "handleEomApplyNarrativeToDeck returns 403 before Slides write on foreign presentation");

  // 4b. When GAS returns 403 on an owned presentation, handleEomApplyNarrativeToDeck MUST NOT fall back to native Slides write
  const prevSecret = process.env.REPORTING_WEBAPP_SECRET;
  const prevUrl = process.env.REPORTING_WEBAPP_URL;
  const prevFetch = globalThis.fetch;
  let nativeSlidesBatchCalled = 0;
  let gasFetchCalled = 0;
  const prevRawSlides = globalThis._pulseSheetsCredPool[0].rawSlides;
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => ({ data: { slides: [] } }),
      batchUpdate: async () => {
        nativeSlidesBatchCalled++;
        return { data: {} };
      },
    },
  };
  try {
    process.env.REPORTING_WEBAPP_SECRET = "test-secret";
    process.env.REPORTING_WEBAPP_URL = "https://script.google.com/macros/s/LOCKED_TEST/exec";
    globalThis.fetch = async () => {
      gasFetchCalled++;
      return {
        ok: false,
        status: 403,
        text: async () => JSON.stringify({ success: false, error: "Forbidden by GAS" }),
      };
    };
    const { req: gas403Req, res: gas403Res } = createMockReqRes({
      sessionUser: { email: "admin@example.com", isAdmin: true, role: "Admin" },
      body: {
        clientName: f.clientName,
        reportMonthKey: "2026-10",
        presentationId: "1OwnedPresId123456789012345",
        slideUpdates: [{ slideNumber: 1, newText: "Test" }],
      },
    });
    await handleEomApplyNarrativeToDeck(gas403Req, gas403Res, null);
    assert.equal(gasFetchCalled, 1, "Owned presentation reached GAS Web App call");
    assert.equal(gas403Res.statusCode, 403, "handleEomApplyNarrativeToDeck propagates GAS 403 immediately");
    assert.equal(nativeSlidesBatchCalled, 0, "handleEomApplyNarrativeToDeck must NEVER fall back to native Slides write after GAS 403");
  } finally {
    globalThis.fetch = prevFetch;
    globalThis._pulseSheetsCredPool[0].rawSlides = prevRawSlides;
    if (prevSecret === undefined) delete process.env.REPORTING_WEBAPP_SECRET;
    else process.env.REPORTING_WEBAPP_SECRET = prevSecret;
    if (prevUrl === undefined) delete process.env.REPORTING_WEBAPP_URL;
    else process.env.REPORTING_WEBAPP_URL = prevUrl;
  }

  // 5. Revenue Check validation, proto guard, and clearing reasonTag to ""
  const { req: badMonthReq, res: badMonthRes } = createMockReqRes({
    sessionUser: { email: "admin@example.com", isAdmin: true, role: "Admin" },
    body: { clientName: f.clientName, monthKey: "2026-13", notes: {} },
  });
  await handleEomSaveRevenueCheckNotes(badMonthReq, badMonthRes, null);
  assert.equal(badMonthRes.statusCode, 400, "Rejects invalid monthKey");

  const { req: protoNoteReq, res: protoNoteRes } = createMockReqRes({
    sessionUser: { email: "admin@example.com", isAdmin: true, role: "Admin" },
    body: {
      clientName: f.clientName,
      monthKey: "2026-10",
      notes: JSON.parse('{"__proto__":{"reasonTag":"x"}}'),
    },
  });
  await handleEomSaveRevenueCheckNotes(protoNoteReq, protoNoteRes, null);
  assert.equal(protoNoteRes.statusCode, 400, "Rejects __proto__ key in revenue check notes");

  const { req: clearTagReq, res: clearTagRes } = createMockReqRes({
    sessionUser: { email: "admin@example.com", isAdmin: true, role: "Admin" },
    body: {
      clientName: f.clientName,
      monthKey: "2026-10",
      notes: { "item-1": { reasonTag: "", noteText: "" } },
    },
  });
  await handleEomSaveRevenueCheckNotes(clearTagReq, clearTagRes, null);
  assert.equal(clearTagRes.statusCode, 200);
  assert.equal(clearTagRes.body.comparison.comparisonData.clientVariances[0].reasonTag, "", "Allows clearing reasonTag to empty string");

  // 6. Reporting config webAppUrl lock + chart ref A1 validation + subset-sum CPU step caps
  const { req: badUrlReq, res: badUrlRes } = createMockReqRes({
    sessionUser: { email: "admin@example.com", isAdmin: true, role: "Admin" },
    body: { clientName: f.clientName, webAppUrl: "https://script.google.com/macros/s/ATTACKER/exec" },
  });
  await handleEomSaveReportingConfig(badUrlReq, badUrlRes, null);
  assert.equal(badUrlRes.statusCode, 403, "Rejects untrusted webAppUrl on client reporting config");

  const { req: badRefReq, res: badRefRes } = createMockReqRes({
    sessionUser: { email: "admin@example.com", isAdmin: true, role: "Admin" },
    body: { code: "[Bad]", range: "KeyInfo!A1:B2", label: "Bad" },
  });
  await handleEomSaveChartRef(badRefReq, badRefRes, null);
  assert.equal(badRefRes.statusCode, 400, "Rejects non-MgmtRep A1 range in handleEomSaveChartRef");

  const adversarialCands = Array.from({ length: 50 }, (_, idx) => ({
    category: `Cat ${idx}`,
    actualNum: (idx + 1) * 100 + 0.13,
    isDelivery: false,
  }));
  const t0 = Date.now();
  const ovSubset = findSubsetMatchingSum_(adversarialCands, 999999.99);
  const revSubset = findRevenueSubsetSum_(adversarialCands.map((c) => ({ amount: c.actualNum })), 999999.99);
  const elapsed = Date.now() - t0;
  assert.deepEqual(ovSubset, []);
  assert.equal(revSubset, null);
  assert.ok(elapsed < 500, `Bounded subset-sum helpers finish rapidly (${elapsed}ms)`);

  const sheetCalls = h.rawSheets.__calls.filter((c) => !String(c.method || "").startsWith("drive."));
  const driveCalls = h.rawSheets.__calls.filter((c) => String(c.method || "").startsWith("drive."));
  assert.equal(sheetCalls.length, 0, "EoM security & pure-relational tests made strictly zero Sheets calls");
  assert.equal(driveCalls.length, 2, "Only expected Drive ownership verification calls ran for unallowlisted presentation");
});
