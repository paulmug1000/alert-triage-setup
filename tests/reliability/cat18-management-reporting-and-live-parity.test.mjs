import {
  resetOfflineHarness,
  createMockReqRes,
} from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache, resolveSupabaseSheetContext } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache, computeFyCalendar } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { projectRelationalTabsForBridge } = await import("../../services/sheetBridge/sheetBridgeProjector.js");
const { recalculateClientPureRelational } = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { synthesizeMonthlyGrid } = await import("../../services/sheetBridge/sheetBridgeCalcsSynthesizer.js");
const {
  BRIDGE_BIDIRECTIONAL_TABS,
  checkAndSyncClientSheetBridge,
} = await import("../../services/clientSheetBridgeService.js");
const { formatCellForDisplay } = await import("../../services/utils/sheetValueUtils.js");
const {
  parseNumber,
  parseRatioValue,
  parseMonthInfo,
  computeNativeMgmtRepForClient,
  buildNativeStyledTables,
  invalidateTemplateStylesCache,
  resolveCanonicalChartIdForSlideElement,
  normalizeChartCrop_,
  parseSavedChartCrop_,
  composeChartCrops_,
  formatChartCropTag_,
  applyCropToChartSvg_,
  readPngDimensions_,
  computeCroppedElementGeometry_,
  updateGoogleSlidesPresentationNative,
  rasterizeSvgToPngBuffer,
} = await import("../../services/mgmtRepEngine.js");
const {
  renderMgmtRepChartsFromGrid,
  buildMgmtRepChartIdMapFromGrid,
  renderSparklineSvg,
  renderPie3DSvg,
  renderRevenueTrendLineSvg,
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
const {
  CHART_SPEAKER_NOTE_CODES,
  parseChartSpeakerNoteCodes,
  stripChartSpeakerNoteCodes,
} = await import("../../config/mgmtRepChartCodes.js");

function clearAllCaches() {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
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
  const initialTabs = [...BRIDGE_BIDIRECTIONAL_TABS, "Budget", "KeyInfo", "OutgNotes"];
  const recs = await projectRelationalTabsForBridge(ctx, initialTabs, { includeNotes: true });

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

  // 4b. handleEomApplyNarrativeToDeck executes 100% natively (never delegates to retired GAS WebApp),
  //     and still rejects untrusted webAppUrl overrides with 403
  const prevSecret = process.env.REPORTING_WEBAPP_SECRET;
  const prevUrl = process.env.REPORTING_WEBAPP_URL;
  const prevFetch = globalThis.fetch;
  let nativeSlidesGetCalled = 0;
  let gasFetchCalled = 0;
  const prevRawSlides = globalThis._pulseSheetsCredPool[0].rawSlides;
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => {
        nativeSlidesGetCalled++;
        return { data: { slides: [] } };
      },
      batchUpdate: async () => ({ data: {} }),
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
    const { req: untrustedUrlReq, res: untrustedUrlRes } = createMockReqRes({
      sessionUser: { email: "admin@example.com", isAdmin: true, role: "Admin" },
      body: {
        clientName: f.clientName,
        reportMonthKey: "2026-10",
        presentationId: "1OwnedPresId123456789012345",
        webAppUrl: "https://script.google.com/macros/s/EVIL/exec",
        slideUpdates: [{ slideNumber: 1, newText: "Test" }],
      },
    });
    await handleEomApplyNarrativeToDeck(untrustedUrlReq, untrustedUrlRes, null);
    assert.equal(untrustedUrlRes.statusCode, 403, "handleEomApplyNarrativeToDeck rejects untrusted webAppUrl with 403");

    const { req: nativeApplyReq, res: nativeApplyRes } = createMockReqRes({
      sessionUser: { email: "admin@example.com", isAdmin: true, role: "Admin" },
      body: {
        clientName: f.clientName,
        reportMonthKey: "2026-10",
        presentationId: "1OwnedPresId123456789012345",
        slideUpdates: [{ slideNumber: 1, newText: "Test" }],
      },
    });
    await handleEomApplyNarrativeToDeck(nativeApplyReq, nativeApplyRes, null);
    assert.equal(gasFetchCalled, 0, "handleEomApplyNarrativeToDeck executes natively without calling GAS WebApp");
    assert.equal(nativeSlidesGetCalled, 1, "handleEomApplyNarrativeToDeck calls native Google Slides API directly");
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

function countNonWhitePngPixelsInRect_(pngBuf, x0, y0, x1, y1) {
  const w = pngBuf.readUInt32BE(16);
  const h = pngBuf.readUInt32BE(20);
  const ct = pngBuf[25];
  const bpp = ct === 6 ? 4 : 3;
  const idats = [];
  for (let off = 8; off < pngBuf.length;) {
    const len = pngBuf.readUInt32BE(off);
    const type = pngBuf.toString("ascii", off + 4, off + 8);
    if (type === "IDAT") idats.push(pngBuf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idats));
  const stride = w * bpp;
  const px = Buffer.alloc(h * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const byte = raw[y * (stride + 1) + 1 + x];
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
      let v = byte;
      if (f === 1) v = (byte + a) & 0xff;
      else if (f === 2) v = (byte + b) & 0xff;
      else if (f === 3) v = (byte + ((a + b) >> 1)) & 0xff;
      else if (f === 4) v = (byte + paeth(a, b, c)) & 0xff;
      px[y * stride + x] = v;
    }
  }
  let count = 0;
  for (let y = Math.max(0, y0); y < Math.min(h, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) {
      const idx = y * stride + x * bpp;
      const isAlphaInk = ct === 6 ? px[idx + 3] > 20 : true;
      const isWhite = px[idx] > 240 && px[idx + 1] > 240 && px[idx + 2] > 240;
      if (isAlphaInk && !isWhite) count++;
    }
  }
  return count;
}

test("Cat18.5: Bundled Resvg chart fonts, sparkline clamping, Year0 fallback, PerfYTD anchored c14, clean BP spacers & Slides formatting", async () => {
  // 1. Bundled Resvg fonts: verify pie & trend-line charts render visible text ink in label & legend zones
  const pieSvg = renderPie3DSvg({
    items: [
      { label: "Client Alpha Ltd", value: 12000 },
      { label: "Client Beta Co", value: 8000 },
    ],
  });
  const piePng = rasterizeSvgToPngBuffer(pieSvg, 2);
  // Left/right callout text margins on 1760x1080 (2x 880x540) — well outside leader lines in text zone
  const leftLabelInk = countNonWhitePngPixelsInRect_(piePng, 35, 100, 150, 950);
  const rightLabelInk = countNonWhitePngPixelsInRect_(piePng, 1610, 100, 1725, 950);
  assert.ok(leftLabelInk > 150 && rightLabelInk > 150, `Pie PNG renders bundled Roboto callout labels (L=${leftLabelInk}, R=${rightLabelInk})`);

  const trendSvg = renderRevenueTrendLineSvg({
    categories: ["Jan 25", "Feb 25", "Mar 25"],
    series: [
      { name: "Total revenue", values: [10000, 15000, 20000] },
      { name: "Gross profit", values: [5000, 7500, 10000] },
      { name: "Operating profit", values: [1000, 2000, 4000] },
    ],
  });
  const trendPng = rasterizeSvgToPngBuffer(trendSvg, 2);
  // Y-axis currency labels reside on x in [10, 145] on 2096x1020
  const yAxisLabelInk = countNonWhitePngPixelsInRect_(trendPng, 10, 40, 148, 860);
  assert.ok(yAxisLabelInk > 200, `Trend-line PNG renders Y-axis currency text (${yAxisLabelInk} ink px)`);

  // 2. Sparkline sizing & Y-clamping matching October proportions
  const sparkSvg = renderSparklineSvg({ values: [0, 100, 0, 120, 10, 90] });
  assert.ok(sparkSvg.includes('stroke-width="3.6"'), "Sparkline uses stroke-width=3.6 matching October weight");
  const pathMatch = sparkSvg.match(/d="([^"]+)"/);
  assert.ok(pathMatch, "Sparkline path generated");
  const yNums = [];
  for (const m of pathMatch[1].matchAll(/[-+]?\d+(?:\.\d+)?\s+([-+]?\d+(?:\.\d+)?)/g)) {
    yNums.push(Number(m[1]));
  }
  assert.ok(yNums.length >= 4);
  for (const yVal of yNums) {
    assert.ok(yVal >= 22 - 0.05 && yVal <= 77 + 0.05, `Sparkline Y=${yVal} clamped within [22, 77]`);
  }

  // 3. Year 0 resolution + PerfYTD anchored c14 + BusinessPerformance clean spacer rows
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(18050),
    clientName: "MgmtRep Year0 & YTD Co",
    clientSheetId: "sb-client-mgmt-18050",
    masterSheetId: "sb-master-mgmt-18050",
    reconSheetId: "sb-recon-mgmt-18050",
    includeTabHeaders: false,
  });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.tenant_key_info[0].fy_start_date = "2026-01-01";
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.users = [
    { email: "admin@example.com", full_name: "Admin", role: "Admin", assigned_clients: ["*"], status: "Active", sheet_row_index: 2 },
  ];

  // Put zero rows in Budget rows 8..9 (indices 7..8 -> dRow 7, 8 spacer rows in Dashboard)
  const baseBud = f.tables.pulse_budget_items[0];
  f.tables.pulse_budget_items.push(
    { ...baseBud, id: makeSyntheticUuid(18051), sheet_row_num: 8, name: "", monthly_amounts: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [String(6 + i), 0])) },
    { ...baseBud, id: makeSyntheticUuid(18052), sheet_row_num: 9, name: "", monthly_amounts: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [String(6 + i), 0])) }
  );

  // Add Dashboard summary rows (9, 16, 18, 20, 26, 28, 30, 32)
  const baseDash = f.tables.pulse_financial_statements.find((s) => s.statement_type === "dashboard" && s.row_index === 15);
  const mkDash = (rowIdx, label, val) => ({
    ...baseDash,
    id: makeSyntheticUuid(18060 + rowIdx),
    row_index: rowIdx,
    line_label: label,
    fy1_months: new Array(12).fill(val),
    fy1_total: val * 12,
    raw_row: [label, "", "", "", "", "", ...new Array(12).fill(val), val * 12],
  });
  f.tables.pulse_financial_statements.push(
    mkDash(9, "Total revenue", 10000),
    mkDash(18, "Gross profit", 6000),
    mkDash(20, "Gross profit margin %", 0.6),
    mkDash(26, "Total overheads", 3000),
    mkDash(28, "Overheads as % of revenue", 0.3),
    mkDash(30, "Operating profit", 3000),
    mkDash(32, "Operating profit %", 0.3)
  );

  // Build 108-row all-zero master_year0_data_grid AND non-zero pulse_year0_lines
  const y0Serials = Array.from({ length: 12 }, (_, m) => Math.round(Date.UTC(2025, m, 1) / 86400000) + 25569);
  const zeroMasterY0 = Array.from({ length: 108 }, () => []);
  zeroMasterY0[0] = ["", "", "", "", "", "", ...y0Serials];
  zeroMasterY0[8] = ["Total revenue", "", "", "", "", "", ...new Array(12).fill(0)];
  zeroMasterY0[17] = ["Gross profit", "", "", "", "", "", ...new Array(12).fill(0)];
  zeroMasterY0[29] = ["Operating profit", "", "", "", "", "", ...new Array(12).fill(0)];

  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      master_key_info_grid: [["", ""], ["", "1-Jan-2026"]],
      master_year0_data_grid: zeroMasterY0,
      data_chg_alert_grid: [],
      crm_comp_controls: {},
    },
  ];
  f.tables.pulse_year0_lines = [
    {
      id: makeSyntheticUuid(18090),
      client_id: f.clientId,
      client_name: f.clientName,
      row_index: 1,
      line_label: "",
      fy0_months: y0Serials,
      raw_row: ["", "", "", "", "", "", ...y0Serials],
    },
    {
      id: makeSyntheticUuid(18091),
      client_id: f.clientId,
      client_name: f.clientName,
      row_index: 9,
      line_label: "Total revenue",
      fy0_months: new Array(12).fill(12345),
      raw_row: ["Total revenue", "", "", "", "", "", ...new Array(12).fill(12345)],
    },
    {
      id: makeSyntheticUuid(18092),
      client_id: f.clientId,
      client_name: f.clientName,
      row_index: 18,
      line_label: "Gross profit",
      fy0_months: new Array(12).fill(7000),
      raw_row: ["Gross profit", "", "", "", "", "", ...new Array(12).fill(7000)],
    },
    {
      id: makeSyntheticUuid(18093),
      client_id: f.clientId,
      client_name: f.clientName,
      row_index: 30,
      line_label: "Operating profit",
      fy0_months: new Array(12).fill(2500),
      raw_row: ["Operating profit", "", "", "", "", "", ...new Array(12).fill(2500)],
    },
  ];
  f.tables.pulse_financial_configs[0].tab_meta = {
    ...(f.tables.pulse_financial_configs[0].tab_meta || {}),
    Year0Data: { present: true, row_count: 35, col_count: 20, notes_grid: {} },
  };
  f.tables.system_config = [
    { key: "template_snapshot::master::MgmtRep", value: { values_grid: Array.from({ length: 1800 }, () => []) } },
  ];

  makeStrictHarness(f);

  // Check Month 1, Month 8, Month 11, Month 12 all anchor Total to col 15 (0-based c14) and leave col 14 (c13) blank
  for (const mKey of ["2026-01", "2026-08", "2026-11", "2026-12"]) {
    const res = await computeNativeMgmtRepForClient({
      sheets: null,
      clientName: f.clientName,
      clientId: f.clientId,
      clientSheetId: f.clientSheetId,
      masterSheetId: f.masterSheetId,
      reportMonthKey: mKey,
      persistToSupabase: false,
      forceMode: "relational",
    });
    const g = res.mgmtGrid;
    assert.equal(g[543][14], "Total", `${mKey}: PerfYTD row 544 anchors Total in Col O (c14)`);
    assert.equal(g[543][13], "", `${mKey}: PerfYTD row 544 leaves narrow spacer Col N (c13) blank`);
    assert.ok(String(g[550][14] || "").startsWith("£"), `${mKey}: PerfYTD row 551 puts Total revenue sum in c14`);
    assert.equal(g[550][13], "", `${mKey}: PerfYTD row 551 leaves c13 blank`);
    // Year 0 fallback populated AC20 (row 20, c0=28) with £12,345 instead of £0
    assert.equal(g[19][28], "£12,345", `${mKey}: Year0Data falls back to pulse_year0_lines when master_year0_data_grid is all zeros`);
    // BusinessPerformance spacer rows (MgmtRep rows 112, 113 -> r0 111, 112) stay blank in Budget col X (c0=23)
    assert.equal(g[111][23], "", `${mKey}: BusinessPerformance spacer dRow 7 leaves Budget col blank`);
    assert.equal(g[112][23], "", `${mKey}: BusinessPerformance spacer dRow 8 leaves Budget col blank`);
  }

  // Stage 6 (0043) consolidated all Year 0 statements onto pulse_year0_lines directly (master_year0_data_grid dropped)
  f.tables.pulse_year0_lines[1].fy0_months = new Array(12).fill(54321);
  f.tables.pulse_year0_lines[1].raw_row = ["Total revenue", "", "", "", "", "", ...new Array(12).fill(54321)];
  makeStrictHarness(f);
  const resMasterY0 = await computeNativeMgmtRepForClient({
    sheets: null,
    clientName: f.clientName,
    clientId: f.clientId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey: "2026-11",
    persistToSupabase: false,
    forceMode: "relational",
  });
  assert.equal(resMasterY0.mgmtGrid[19][28], "£54,321", "Reads populated pulse_year0_lines cleanly in pure relational MgmtRep");

  // 4. Slides table shading, PerfYTD c14 width floor (29.5pt -> 38pt), and row-sibling fontSize inheritance
  const h2 = makeStrictHarness(f);
  h2.supabase.storage = {
    listBuckets: async () => ({ data: [{ name: "eom-report-charts" }] }),
    from: () => ({
      upload: async () => ({ error: null }),
      createSignedUrl: async (p) => ({ data: { signedUrl: `https://example.test/${p}` } }),
      remove: async () => ({ error: null }),
    }),
  };

  const slidesReqs = [];
  // Build a 1x20 PerfYTD-style table + 1x7 BusinessPerformance-style table (plus 1 extra col/row for out-of-range check)
  const ytdRowCells = Array.from({ length: 20 }, (_, c) => {
    if (c >= 1 && c <= 11) {
      return { location: { rowIndex: 0, columnIndex: c }, text: { textElements: [{ textRun: { content: "Jan 26", style: { fontSize: { magnitude: 7, unit: "PT" } } } }] } };
    }
    if (c === 14) {
      // Previously empty or 10pt fallback in c14
      return { location: { rowIndex: 0, columnIndex: c }, text: { textElements: [{ textRun: { content: "", style: { fontSize: { magnitude: 10, unit: "PT" } } } }] } };
    }
    if (c === 16) {
      return { location: { rowIndex: 0, columnIndex: c }, text: { textElements: [{ textRun: { content: "Budget total", style: { fontSize: { magnitude: 7, unit: "PT" } } } }] } };
    }
    return { location: { rowIndex: 0, columnIndex: c }, text: { textElements: [{ textRun: { content: "" } }] } };
  });
  const bpRowCells = Array.from({ length: 7 }, (_, c) => ({
    location: { rowIndex: 0, columnIndex: c },
    text: { textElements: [{ textRun: { content: "" } }] },
  }));

  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => ({
        data: {
          title: "PerfYTD & BP Test Deck",
          slides: [
            {
              objectId: "slide_ytd",
              pageElements: [
                {
                  objectId: "tbl_ytd",
                  table: {
                    rows: 1,
                    columns: 20,
                    tableColumns: Array.from({ length: 20 }, (_, c) => ({
                      columnWidth: { magnitude: Math.round((c === 14 ? 29.5 : 30) * 12700), unit: "EMU" },
                    })),
                    tableRows: [{ tableCells: ytdRowCells }],
                  },
                },
              ],
              slideProperties: {
                notesPage: { pageElements: [{ shape: { text: { textElements: [{ textRun: { content: "[PerfYTD]" } }] } } }] },
              },
            },
            {
              objectId: "slide_bp",
              pageElements: [
                {
                  objectId: "tbl_bp",
                  table: {
                    rows: 1,
                    columns: 7,
                    tableColumns: Array.from({ length: 7 }, () => ({ columnWidth: { magnitude: 500000, unit: "EMU" } })),
                    tableRows: [{ tableCells: bpRowCells }],
                  },
                },
              ],
              slideProperties: {
                notesPage: { pageElements: [{ shape: { text: { textElements: [{ textRun: { content: "[BusinessPerformance]" } }] } } }] },
              },
            },
          ],
        },
      }),
      batchUpdate: async ({ requestBody }) => {
        slidesReqs.push(...(requestBody.requests || []));
        return { data: {} };
      },
    },
  };

  const mockGrid = Array.from({ length: 600 }, () => new Array(30).fill(""));
  // PerfYTD row 544 (index 543): blank spacer at c13, "Total" at c14
  mockGrid[543][1] = "Jan 26";
  mockGrid[543][13] = "";
  mockGrid[543][14] = "Total";
  mockGrid[543][16] = "Budget total";
  // BusinessPerformance row 106 (index 105): "Nov 26", "Actual", "" (blank spacer in blue/grey col W!), "Budget"
  mockGrid[105][20] = "Nov 26";
  mockGrid[105][21] = "Actual";
  mockGrid[105][22] = "";
  mockGrid[105][23] = "Budget";

  const tplStyles = {
    blocks: [
      {
        startRow: 543,
        startCol: 0,
        rows: [Array.from({ length: 20 }, () => ({ bg: "#0000ff", fg: "#ffffff", bold: true, fontSize: 12, align: "RIGHT" }))],
      },
      {
        startRow: 105,
        startCol: 20,
        rows: [[
          { bg: "#0000ff", fg: "#ffffff", bold: true },
          { bg: "#0000ff", fg: "#ffffff", bold: true },
          { bg: "#f3f3f3", fg: "#000000", bold: false }, // blank spacer col W has #f3f3f3 bg
          { bg: "#0000ff", fg: "#ffffff", bold: true },
          { bg: "#f3f3f3", fg: "#000000", bold: false },
          { bg: "#0000ff", fg: "#ffffff", bold: true },
          { bg: "#0000ff", fg: "#ffffff", bold: true },
        ]],
      },
    ],
    conditionalFormats: [],
  };
  h2.supabase.__setRows("system_config", [
    { key: "mgmt_rep_template_styles", value: tplStyles, updated_at: new Date().toISOString() },
  ]);
  const { invalidateTemplateStylesCache } = await import("../../services/mgmtRepEngine.js");
  invalidateTemplateStylesCache();

  await updateGoogleSlidesPresentationNative({
    presentationId: "1AbCdEfGhIjKlMnOpQrStUvWxYz789012",
    mgmtGrid: mockGrid,
    chartRefsList: [
      { code: "[PerfYTD]", range: "A544:T544", label: "PerfYTD" },
      { code: "[BusinessPerformance]", range: "U106:AA106", label: "BusinessPerformance" },
    ],
    targetMonthKey: "2026-11",
    mode: "UPDATE",
    skipChartRefresh: true,
  });

  const colWidthReq = slidesReqs.find((r) => r.updateTableColumnProperties?.objectId === "tbl_ytd");
  assert.ok(colWidthReq, "Emits updateTableColumnProperties when PerfYTD c14 width < 38pt");
  assert.deepEqual(colWidthReq.updateTableColumnProperties.columnIndices, [14]);
  assert.equal(colWidthReq.updateTableColumnProperties.tableColumnProperties.columnWidth.magnitude, Math.round(38 * 12700));

  const totalTextStyleReq = slidesReqs.find(
    (r) =>
      r.updateTextStyle?.objectId === "tbl_ytd" &&
      r.updateTextStyle?.cellLocation?.columnIndex === 14
  );
  assert.equal(
    totalTextStyleReq?.updateTextStyle?.style?.fontSize?.magnitude,
    7,
    "Inherits row sibling 7pt fontSize when writing Total into c14"
  );

  // Blank spacer cell col W (c=2) in [BusinessPerformance] must preserve alpha: 1 solid #f3f3f3 fill!
  const bpBlankSpacerBg = slidesReqs.find(
    (r) =>
      r.updateTableCellProperties?.objectId === "tbl_bp" &&
      r.updateTableCellProperties?.tableRange?.location?.columnIndex === 2
  );
  assert.equal(
    bpBlankSpacerBg?.updateTableCellProperties?.tableCellProperties?.tableCellBackgroundFill?.solidFill?.alpha,
    1,
    "Blank in-range spacer cell preserves solid background fill (alpha: 1)"
  );
});

test("Cat18.6: Overheads trailing border cleanup/restoration, PerfYTD Row 1 5pt Actual/Forecast, FYForecast Var headers & Bookings/Pipeline white subheads", async () => {
  // 1. Verify bundled mgmtRepTemplateStyles.json defaults
  const bundledPath = path.join(process.cwd(), "services", "mgmtRepTemplateStyles.json");
  const bundledStyles = JSON.parse(fs.readFileSync(bundledPath, "utf8"));
  assert.ok(Number(bundledStyles.styleDefaultsVersion) >= 2, "Bundled template styles bumped to styleDefaultsVersion >= 2");

  const fyBlk = bundledStyles.blocks.find((b) => String(b.range || "").trim().toUpperCase() === "A643:T674");
  assert.ok(fyBlk, "Bundled styles include A643:T674 [FYForecast] block");
  for (const colIdx of [17, 18, 19]) {
    assert.equal(fyBlk.rows[0][colIdx].bg, "#0000ff", `Bundled FYForecast row 0 c${colIdx} uses #0000ff header bg`);
    assert.equal(fyBlk.rows[0][colIdx].fg, "#ffffff", `Bundled FYForecast row 0 c${colIdx} uses #ffffff header fg`);
  }

  for (const subRange of ["A954:C954", "A983:B983", "A1016:C1016", "A1081:D1081", "A1112:D1112", "A1143:D1143"]) {
    const blk = bundledStyles.blocks.find((b) => String(b.range || "").trim().toUpperCase() === subRange);
    assert.ok(blk, `Bundled styles include ${subRange}`);
    for (let c = 0; c < blk.rows[0].length; c++) {
      assert.equal(blk.rows[0][c].bg, "#ffffff", `Bundled ${subRange} r0c${c} uses white background #ffffff`);
    }
  }

  // 2. Stale pre-v2 Supabase system_config override should be automatically patched to v2 defaults
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(18060),
    clientName: "Slides Formatting Co",
    clientSheetId: "sb-client-mgmt-18060",
    masterSheetId: "sb-master-mgmt-18060",
    reconSheetId: "sb-recon-mgmt-18060",
    includeTabHeaders: false,
  });
  const stalePreV2Styles = {
    blocks: [
      {
        range: "AB371:AG391",
        startRow: 370,
        startCol: 27,
        rows: Array.from({ length: 6 }, (_, r) =>
          Array.from({ length: 6 }, () => ({
            bg: r === 0 ? "#741b47" : "#f3f3f3",
            fg: r === 0 ? "#ffffff" : "#0047ab",
            bold: r === 0,
            italic: false,
            underline: false,
            fontSize: 10,
            align: r === 0 ? "RIGHT" : "LEFT",
            valign: "MIDDLE",
          }))
        ),
      },
      {
        range: "A544:T574",
        startRow: 543,
        startCol: 0,
        rows: [
          Array.from({ length: 20 }, () => ({ bg: "#0000ff", fg: "#ffffff", bold: true, italic: false, fontSize: 12, align: "RIGHT" })),
          Array.from({ length: 20 }, () => ({ bg: "#f3f3f3", fg: "#0047ab", bold: false, italic: true, fontSize: 8, align: "RIGHT" })),
        ],
      },
      {
        range: "A643:T674",
        startRow: 642,
        startCol: 0,
        rows: [
          Array.from({ length: 20 }, (_, c) => {
            if (c === 17) return { bg: "#f3f3f3", fg: "#000000", bold: false, italic: false, fontSize: 12, align: "" };
            if (c === 18 || c === 19) return { bg: "#f3f3f3", fg: "#0047ab", bold: true, italic: true, fontSize: 10, align: "RIGHT" };
            return { bg: "#0000ff", fg: "#ffffff", bold: true, italic: false, fontSize: 12, align: "RIGHT" };
          }),
          Array.from({ length: 20 }, () => ({ bg: "#f3f3f3", fg: "#0047ab", bold: false, italic: true, fontSize: 8, align: "RIGHT" })),
        ],
      },
      {
        range: "A954:C954",
        startRow: 953,
        startCol: 0,
        rows: [Array.from({ length: 3 }, () => ({ bg: "#f3f3f3", fg: "#0563c1", bold: false, italic: false, fontSize: 14, align: "LEFT" }))],
      },
      {
        range: "A1081:D1081",
        startRow: 1080,
        startCol: 0,
        rows: [Array.from({ length: 4 }, () => ({ bg: "#f3f3f3", fg: "#0563c1", bold: false, italic: false, fontSize: 14, align: "LEFT" }))],
      },
    ],
    conditionalFormats: [],
  };

  f.tables.system_config = [
    { key: "mgmt_rep_template_styles", value: stalePreV2Styles, updated_at: "2026-11-19T09:37:52.561+00:00" },
  ];

  const h = makeStrictHarness(f);
  h.supabase.storage = {
    listBuckets: async () => ({ data: [{ name: "eom-report-charts" }] }),
    from: () => ({
      upload: async () => ({ error: null }),
      createSignedUrl: async (p) => ({ data: { signedUrl: `https://example.test/${p}` } }),
      remove: async () => ({ error: null }),
    }),
  };

  const slidesReqs = [];
  const mkTableSlide = (slideId, objId, noteCode, rowTexts, colCount, cellFontSizeFn = null) => ({
    objectId: slideId,
    pageElements: [
      {
        objectId: objId,
        table: {
          rows: rowTexts.length,
          columns: colCount,
          tableColumns: Array.from({ length: colCount }, () => ({ columnWidth: { magnitude: 500000, unit: "EMU" } })),
          tableRows: rowTexts.map((rArr, r) => ({
            tableCells: Array.from({ length: colCount }, (_, c) => {
              const txt = String(rArr?.[c] ?? "");
              const fs = cellFontSizeFn ? cellFontSizeFn(r, c, txt) : null;
              return {
                location: { rowIndex: r, columnIndex: c },
                text: {
                  textElements: [
                    fs
                      ? { textRun: { content: txt, style: { fontSize: { magnitude: fs, unit: "PT" } } } }
                      : { textRun: { content: txt } },
                  ],
                },
              };
            }),
          })),
        },
      },
    ],
    slideProperties: {
      notesPage: { pageElements: [{ shape: { text: { textElements: [{ textRun: { content: noteCode } }] } } }] },
    },
  });

  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => ({
        data: {
          title: "Round 2 Formatting Deck",
          slides: [
            mkTableSlide("slide_ovh_multi", "tbl_ovh_multi", "[Overheads20]", Array.from({ length: 6 }, () => new Array(6).fill("x")), 6),
            mkTableSlide("slide_ovh_single", "tbl_ovh_single", "[Overheads30]", Array.from({ length: 5 }, () => new Array(6).fill("x")), 6),
            mkTableSlide(
              "slide_ytd_r1",
              "tbl_ytd_r1",
              "[PerfYTD]",
              [new Array(20).fill("H"), new Array(20).fill("Actual")],
              20,
              (r, c) => (r === 1 && c >= 1 && c <= 5 ? 1 : r === 1 && c === 6 ? 5 : null)
            ),
            mkTableSlide("slide_fyf", "tbl_fyf", "[FYForecast]", [new Array(20).fill("H"), new Array(20).fill("Actual")], 20),
            mkTableSlide("slide_bk12", "tbl_bk12", "[Bookings12]", [["Last 12m:", "", "£100"]], 3),
            mkTableSlide("slide_pl12", "tbl_pl12", "[Pipeline12]", [["Last 12m:", "", "", "£200"]], 4),
          ],
        },
      }),
      batchUpdate: async ({ requestBody }) => {
        slidesReqs.push(...(requestBody.requests || []));
        return { data: {} };
      },
    },
  };

  const mockGrid = Array.from({ length: 1120 }, () => new Array(40).fill(""));
  // Overheads populated rows 0..3 (row 3 is Total), trailing rows 4..5 empty
  mockGrid[370][28] = "Nov 26";
  mockGrid[370][29] = "Budget";
  mockGrid[371][27] = "Rent";
  mockGrid[371][28] = "£1,000";
  mockGrid[372][27] = "Software";
  mockGrid[372][28] = "£200";
  mockGrid[373][27] = "Total";
  mockGrid[373][28] = "£1,200";

  // PerfYTD rows 0..1
  mockGrid[543][1] = "Jan 26";
  mockGrid[543][14] = "Total";
  mockGrid[543][16] = "Budget total";
  mockGrid[543][18] = "Var £";
  mockGrid[543][19] = "Var %";
  for (let c = 1; c <= 6; c++) mockGrid[544][c] = "Actual";

  // FYForecast rows 0..1
  mockGrid[642][1] = "Jan 26";
  mockGrid[642][14] = "FY total";
  mockGrid[642][16] = "FY budg. tot.";
  mockGrid[642][17] = "";
  mockGrid[642][18] = "Var £";
  mockGrid[642][19] = "Var %";
  for (let c = 1; c <= 12; c++) mockGrid[643][c] = c <= 11 ? "Actual" : "Forecast";

  // Bookings12 & Pipeline12
  mockGrid[953][0] = "Last 12 months - total booked:";
  mockGrid[953][2] = "£157,340";
  mockGrid[1080][0] = "Last 12 months - total added to pipeline:";
  mockGrid[1080][3] = "£577,565";

  invalidateTemplateStylesCache();
  await updateGoogleSlidesPresentationNative({
    presentationId: "1AbCdEfGhIjKlMnOpQrStUvWxYz789022",
    mgmtGrid: mockGrid,
    chartRefsList: [
      { code: "[Overheads20]", range: "AB371:AG376", label: "Overheads 20" },
      { code: "[Overheads30]", range: "AB371:AG375", label: "Overheads 30" },
      { code: "[PerfYTD]", range: "A544:T545", label: "PerfYTD" },
      { code: "[FYForecast]", range: "A643:T644", label: "FYForecast" },
      { code: "[Bookings12]", range: "A954:C954", label: "Bookings12" },
      { code: "[Pipeline12]", range: "A1081:D1081", label: "Pipeline12" },
    ],
    targetMonthKey: "2026-11",
    mode: "UPDATE",
    skipChartRefresh: true,
  });

  // Assert Slide 1 [Overheads20] borders (2 trailing blank rows r4..r5)
  const ovhMultiBorders = slidesReqs
    .map((r) => r.updateTableBorderProperties)
    .filter((b) => b?.objectId === "tbl_ovh_multi");
  const ovhMultiRestore = ovhMultiBorders.find(
    (b) => b.tableRange?.location?.rowIndex === 1 && b.borderPosition === "ALL"
  );
  assert.ok(ovhMultiRestore, "Overheads20 restores visible borders across populated rows 1..3");
  assert.equal(ovhMultiRestore.tableRange.rowSpan, 3);
  assert.equal(ovhMultiRestore.tableBorderProperties.tableBorderFill.solidFill.alpha, 1);
  assert.equal(ovhMultiRestore.fields, "tableBorderFill.solidFill.color,tableBorderFill.solidFill.alpha");

  const ovhMultiClears = ovhMultiBorders.filter((b) => b.tableRange?.location?.rowIndex === 4);
  assert.deepEqual(
    ovhMultiClears.map((b) => b.borderPosition).sort(),
    ["BOTTOM", "INNER_HORIZONTAL", "INNER_VERTICAL", "LEFT", "RIGHT"],
    "Overheads20 clears all trailing borders except shared Total bottom border (TOP)"
  );
  for (const b of ovhMultiClears) {
    assert.equal(b.tableRange.rowSpan, 2);
    assert.equal(b.tableBorderProperties.tableBorderFill.solidFill.alpha, 0);
  }

  // Assert Slide 2 [Overheads30] borders (1 trailing blank row r4 -> NO INNER_HORIZONTAL)
  const ovhSingleClears = slidesReqs
    .map((r) => r.updateTableBorderProperties)
    .filter((b) => b?.objectId === "tbl_ovh_single" && b.tableRange?.location?.rowIndex === 4);
  assert.deepEqual(
    ovhSingleClears.map((b) => b.borderPosition).sort(),
    ["BOTTOM", "INNER_VERTICAL", "LEFT", "RIGHT"],
    "Overheads30 omits INNER_HORIZONTAL when only 1 trailing blank row exists"
  );

  // Assert Slide 3 [PerfYTD] Row 1 Actual/Forecast 1pt fix -> 5pt (leaving existing 5pt intact)
  const ytdR1C1Style = slidesReqs.find(
    (r) =>
      r.updateTextStyle?.objectId === "tbl_ytd_r1" &&
      r.updateTextStyle?.cellLocation?.rowIndex === 1 &&
      r.updateTextStyle?.cellLocation?.columnIndex === 1
  )?.updateTextStyle;
  assert.equal(ytdR1C1Style?.style?.fontSize?.magnitude, 5, "PerfYTD Row 1 1pt cell repaired to 5pt");

  const ytdR1C6Style = slidesReqs.find(
    (r) =>
      r.updateTextStyle?.objectId === "tbl_ytd_r1" &&
      r.updateTextStyle?.cellLocation?.rowIndex === 1 &&
      r.updateTextStyle?.cellLocation?.columnIndex === 6
  )?.updateTextStyle;
  assert.equal(ytdR1C6Style?.style?.fontSize, undefined, "PerfYTD Row 1 existing 5pt cell does not override fontSize");

  // Assert Slide 4 [FYForecast] Row 0 c17..c19 blue/white headers (even from pre-v2 stale DB row)
  for (const c of [17, 18, 19]) {
    const bgReq = slidesReqs.find(
      (r) =>
        r.updateTableCellProperties?.objectId === "tbl_fyf" &&
        r.updateTableCellProperties?.tableRange?.location?.rowIndex === 0 &&
        r.updateTableCellProperties?.tableRange?.location?.columnIndex === c
    )?.updateTableCellProperties;
    const fill = bgReq?.tableCellProperties?.tableCellBackgroundFill?.solidFill;
    assert.equal(fill?.alpha, 1, `FYForecast r0c${c} has solid background`);
    assert.equal(fill?.color?.rgbColor?.blue, 1, `FYForecast r0c${c} blue channel is 1 (#0000ff)`);
    assert.equal(fill?.color?.rgbColor?.red, 0, `FYForecast r0c${c} red channel is 0 (#0000ff)`);
  }
  for (const c of [18, 19]) {
    const txtReq = slidesReqs.find(
      (r) =>
        r.updateTextStyle?.objectId === "tbl_fyf" &&
        r.updateTextStyle?.cellLocation?.rowIndex === 0 &&
        r.updateTextStyle?.cellLocation?.columnIndex === c
    )?.updateTextStyle;
    const fgRgb = txtReq?.style?.foregroundColor?.opaqueColor?.rgbColor;
    assert.deepEqual(fgRgb, { red: 1, green: 1, blue: 1 }, `FYForecast r0c${c} header text is white (#ffffff)`);
  }

  // Assert Slides 5 & 6 [Bookings12] & [Pipeline12] subhead cells are white/transparent (alpha: 0)
  for (const [objId, colCount] of [["tbl_bk12", 3], ["tbl_pl12", 4]]) {
    for (let c = 0; c < colCount; c++) {
      const bgReq = slidesReqs.find(
        (r) =>
          r.updateTableCellProperties?.objectId === objId &&
          r.updateTableCellProperties?.tableRange?.location?.columnIndex === c
      )?.updateTableCellProperties;
      assert.equal(
        bgReq?.tableCellProperties?.tableCellBackgroundFill?.solidFill?.alpha,
        0,
        `${objId} c${c} subhead clears grey fill (alpha: 0)`
      );
    }
  }

  // 3. Verify explicit styleDefaultsVersion: 2 custom overrides are preserved (not clobbered by baseline patch)
  const customV2Override = {
    styleDefaultsVersion: 2,
    blocks: [
      {
        range: "A643:T674",
        startRow: 642,
        startCol: 0,
        rows: [
          Array.from({ length: 20 }, (_, c) =>
            c === 18
              ? { bg: "#123456", fg: "#abcdef", bold: true, italic: false, fontSize: 10, align: "RIGHT" }
              : { bg: "#0000ff", fg: "#ffffff", bold: true, italic: false, fontSize: 12, align: "RIGHT" }
          ),
        ],
      },
    ],
    conditionalFormats: [],
  };
  const customTables = buildNativeStyledTables(
    mockGrid,
    [{ code: "[FYForecast]", range: "A643:T643", label: "FYForecast" }],
    customV2Override
  );
  assert.equal(customTables[0].rows[0][18].bg, "#123456", "Explicit v2 custom override bg is preserved");
  assert.equal(customTables[0].rows[0][18].fg, "#abcdef", "Explicit v2 custom override fg is preserved");
});

test("Cat18.7: Performance tables hide & collapse New business to find row (1pt font & 1pt minRowHeight) when unused, and restore cleanly when populated", async () => {
  // 1. computeNativeMgmtRepForClient parity with Pulse hasNBToFind across Year0 + FY1-FY3
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(18070),
    clientName: "NB Collapse Test Co",
    clientSheetId: "sb-client-mgmt-18070",
    masterSheetId: "sb-master-mgmt-18070",
    reconSheetId: "sb-recon-mgmt-18070",
    includeTabHeaders: false,
  });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.pulse_client_tab_blueprints = [];

  const baseBud = f.tables.pulse_budget_items[0];
  f.tables.pulse_budget_items.push({
    ...baseBud,
    id: makeSyntheticUuid(18099),
    section: "revenue",
    sort_order: 5,
    sheet_row_num: 5,
    name: "Confirmed revenue",
    monthly_values: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [String(6 + i), 30000])),
    fy_totals: { "1": 360000 },
    raw_scalars: { "0": "Confirmed revenue" },
  });

  const baseDash = f.tables.pulse_financial_statements.find((s) => s.statement_type === "dashboard" && s.row_index === 15);
  const mkDashZeroNb = (rowIdx, label, val) => ({
    ...baseDash,
    id: makeSyntheticUuid(18100 + rowIdx),
    row_index: rowIdx,
    line_label: label,
    fy1_months: new Array(12).fill(val),
    fy1_total: val * 12,
    fy2_months: new Array(12).fill(val),
    fy2_total: val * 12,
    fy3_months: new Array(12).fill(val),
    fy3_total: val * 12,
    raw_row: [
      label, "", "", "", "", "",
      ...new Array(12).fill(val), "", val * 12, "",
      ...new Array(12).fill(val), "", val * 12, "",
      ...new Array(12).fill(val), "", val * 12,
    ],
  });
  f.tables.pulse_financial_statements.push(
    mkDashZeroNb(4, "Confirmed revenue", 10000),
    mkDashZeroNb(5, "Pipeline revenue", 0),
    mkDashZeroNb(6, "New business to find revenue", 0),
    mkDashZeroNb(9, "Total revenue", 10000),
    mkDashZeroNb(18, "Gross profit", 6000),
    mkDashZeroNb(20, "Gross profit margin %", 0.6),
    mkDashZeroNb(26, "Total overheads", 3000),
    mkDashZeroNb(28, "Overheads as % of revenue", 0.3),
    mkDashZeroNb(30, "Operating profit", 3000),
    mkDashZeroNb(32, "Operating profit %", 0.3)
  );

  f.tables.pulse_master_sync_configs = [
    {
      client_id: f.clientId,
      client_name: f.clientName,
      master_key_info_grid: [["", ""], ["", "1-Apr-2025"]],
      master_year0_data_grid: [["", ""], ["", ""], ["", ""], ["", ""], ["", ""], ["New business to find revenue", "", "", "", "", "", ...new Array(12).fill(0)]],
      data_chg_alert_grid: [],
      crm_comp_controls: {},
    },
  ];
  f.tables.system_config = [
    { key: "template_snapshot::master::MgmtRep", value: { values_grid: Array.from({ length: 1800 }, () => []) } },
  ];

  makeStrictHarness(f);
  const resHidden = await computeNativeMgmtRepForClient({
    sheets: null,
    clientName: f.clientName,
    clientId: f.clientId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey: "2025-11",
    persistToSupabase: false,
    forceMode: "relational",
  });
  assert.equal(resHidden.hasNBToFind, false, "All-zero NB across Year0 + FY1-FY3 sets hasNBToFind = false");
  // Cleared in all 5 performance tables (row 6 in Dashboard -> r0 110 BP, r0 506 CurrMonth, r0 548 PerfYTD, r0 647 FYForecast + NextFYForecast)
  assert.equal(resHidden.mgmtGrid[110][20], "", "BusinessPerformance clears New business to find label");
  assert.equal(resHidden.mgmtGrid[110][21], "", "BusinessPerformance clears New business to find value");
  assert.equal(resHidden.mgmtGrid[506][20], "", "CurrMonth clears New business to find label");
  assert.equal(resHidden.mgmtGrid[506][21], "", "CurrMonth clears New business to find value");
  assert.equal(resHidden.mgmtGrid[548][0], "", "PerfYTD clears New business to find label");
  assert.equal(resHidden.mgmtGrid[548][1], "", "PerfYTD clears New business to find month value");
  assert.equal(resHidden.mgmtGrid[548][14], "", "PerfYTD clears New business to find total");
  assert.equal(resHidden.mgmtGrid[647][0], "", "FYForecast clears New business to find label");
  assert.equal(resHidden.mgmtGrid[647][14], "", "FYForecast clears New business to find FY total");
  assert.equal(resHidden.mgmtGrid[647][33], "", "NextFYForecast clears New business to find label");
  assert.equal(resHidden.mgmtGrid[647][47], "", "NextFYForecast clears New business to find FY total");

  // Confirmed revenue (dRow === 4): BusinessPerformance, CurrMonth, and PerfYTD keep Budget/Budget total
  // populated but omit Var £ and Var %; FYForecast still computes Var £ and Var %.
  assert.equal(resHidden.mgmtGrid[108][20], "Confirmed revenue");
  assert.equal(resHidden.mgmtGrid[108][21], "£10,000");
  assert.equal(resHidden.mgmtGrid[108][23], "£30,000");
  assert.equal(resHidden.mgmtGrid[108][25], "", "BusinessPerformance Confirmed revenue omits Var £");
  assert.equal(resHidden.mgmtGrid[108][26], "", "BusinessPerformance Confirmed revenue omits Var %");
  assert.equal(resHidden.mgmtGrid[504][20], "Confirmed revenue");
  assert.equal(resHidden.mgmtGrid[504][23], "£30,000");
  assert.equal(resHidden.mgmtGrid[504][25], "", "CurrMonth Confirmed revenue omits Var £");
  assert.equal(resHidden.mgmtGrid[504][26], "", "CurrMonth Confirmed revenue omits Var %");
  assert.equal(resHidden.mgmtGrid[546][0], "Confirmed revenue");
  assert.equal(resHidden.mgmtGrid[546][16], "£240,000", "PerfYTD Confirmed revenue keeps Budget total");
  assert.equal(resHidden.mgmtGrid[546][18], "", "PerfYTD Confirmed revenue omits Var £");
  assert.equal(resHidden.mgmtGrid[546][19], "", "PerfYTD Confirmed revenue omits Var %");
  assert.equal(resHidden.mgmtGrid[645][0], "Confirmed revenue");
  assert.equal(resHidden.mgmtGrid[645][18], "-£240,000", "FYForecast Confirmed revenue keeps Var £");
  assert.equal(resHidden.mgmtGrid[645][19], "-67%", "FYForecast Confirmed revenue keeps Var %");

  // Also test Income mode label ("New business to find income") when all zero -> cleared identically
  const nbRowObj = f.tables.pulse_financial_statements.find((s) => s.statement_type === "dashboard" && s.row_index === 6);
  nbRowObj.line_label = "New business to find income";
  nbRowObj.raw_row = ["New business to find income", "", "", "", "", "", ...new Array(12).fill(0), 0];
  makeStrictHarness(f);
  const resIncomeHidden = await computeNativeMgmtRepForClient({
    sheets: null,
    clientName: f.clientName,
    clientId: f.clientId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey: "2025-11",
    persistToSupabase: false,
    forceMode: "relational",
  });
  assert.equal(resIncomeHidden.hasNBToFind, false);
  assert.equal(resIncomeHidden.mgmtGrid[110][20], "", "Income mode all-zero NB row is cleared");
  assert.equal(resIncomeHidden.mgmtGrid[647][0], "", "Income mode all-zero FYForecast NB row is cleared");

  // Restore label to Revenue and put non-zero value ONLY in FY2 (FY1 remains zero) -> hasNBToFind === true
  nbRowObj.line_label = "New business to find revenue";
  nbRowObj.fy2_months = [2500, ...new Array(11).fill(0)];
  nbRowObj.fy2_total = 2500;
  nbRowObj.raw_row = [
    "New business to find revenue", "", "", "", "", "",
    ...new Array(12).fill(0), 0, "", "",
    2500, ...new Array(11).fill(0), 2500, "", "",
    ...new Array(12).fill(0), 0,
  ];
  makeStrictHarness(f);
  const resShown = await computeNativeMgmtRepForClient({
    sheets: null,
    clientName: f.clientName,
    clientId: f.clientId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey: "2025-11",
    persistToSupabase: false,
    forceMode: "relational",
  });
  assert.equal(resShown.hasNBToFind, true, "Non-zero FY2 NB value keeps hasNBToFind = true even when FY1 is £0");
  assert.equal(resShown.mgmtGrid[110][20], "New business to find revenue", "BusinessPerformance preserves NB row when FY2 > 0");
  assert.equal(resShown.mgmtGrid[548][0], "New business to find revenue", "PerfYTD preserves NB row when FY2 > 0");
  assert.equal(resShown.mgmtGrid[647][0], "New business to find revenue", "FYForecast preserves NB row when FY2 > 0");
  assert.equal(resShown.mgmtGrid[647][33], "New business to find revenue", "NextFYForecast preserves NB row when FY2 > 0");

  // 2. buildNativeStyledTables marks collapsed r5 with fontSize = 1
  const hiddenStyled = buildNativeStyledTables(
    resHidden.mgmtGrid,
    [
      { code: "[BusinessPerformance]", range: "U106:AA113", label: "BP" },
      { code: "[PerfYTD]", range: "A544:T551", label: "YTD" },
    ],
    f.tables.system_config?.[1]?.value || null
  );
  for (const tbl of hiddenStyled) {
    assert.ok(
      tbl.rows[5].every((cell) => cell.fontSize === 1 && cell.text === ""),
      `${tbl.code} marks collapsed r5 cells with fontSize=1 and empty text`
    );
  }
  // Confirmed revenue Var cells stay base grey #f3f3f3 (no red/green CF fill) when blank
  assert.equal(hiddenStyled[0].rows[3][5].bg, "#f3f3f3", "BP Confirmed revenue Var £ keeps neutral fill");
  assert.equal(hiddenStyled[0].rows[3][6].bg, "#f3f3f3", "BP Confirmed revenue Var % keeps neutral fill");
  assert.equal(hiddenStyled[1].rows[3][18].bg, "#f3f3f3", "PerfYTD Confirmed revenue Var £ keeps neutral fill");
  assert.equal(hiddenStyled[1].rows[3][19].bg, "#f3f3f3", "PerfYTD Confirmed revenue Var % keeps neutral fill");

  // 3. Google Slides Option 2 collapse (minRowHeight=12700 + insert/updateTextStyle(1pt)/delete across ALL cols) & reversibility
  const h2 = makeStrictHarness(f);
  h2.supabase.storage = {
    listBuckets: async () => ({ data: [{ name: "eom-report-charts" }] }),
    from: () => ({
      upload: async () => ({ error: null }),
      createSignedUrl: async (p) => ({ data: { signedUrl: `https://example.test/${p}` } }),
      remove: async () => ({ error: null }),
    }),
  };

  const slidesReqsCollapse = [];
  const mkPerfTableSlide = (slideId, objId, noteCode, colCount, r5HeightEmu, r5CellFs) => ({
    objectId: slideId,
    pageElements: [
      {
        objectId: objId,
        table: {
          rows: 7,
          columns: colCount,
          tableColumns: Array.from({ length: colCount }, () => ({ columnWidth: { magnitude: 500000, unit: "EMU" } })),
          tableRows: Array.from({ length: 7 }, (_, r) => ({
            rowHeight: { magnitude: r === 5 ? r5HeightEmu : 117475, unit: "EMU" },
            tableRowProperties: { minRowHeight: { magnitude: r === 5 ? r5HeightEmu : 117475, unit: "EMU" } },
            tableCells: Array.from({ length: colCount }, (__, c) => {
              const txt = r === 4 ? (c === 0 ? "Pipeline revenue" : c === 1 ? "£0" : "") : r === 5 ? (c === 0 ? "Old NB" : "") : "x";
              const fs = r === 4 ? (colCount >= 15 ? 6 : 7) : r === 5 ? r5CellFs : (colCount >= 15 ? 6 : 7);
              return {
                location: { rowIndex: r, columnIndex: c },
                text: {
                  textElements: txt
                    ? [{ textRun: { content: txt, style: { fontSize: { magnitude: fs, unit: "PT" } } } }]
                    : [],
                },
              };
            }),
          })),
        },
      },
    ],
    slideProperties: {
      notesPage: { pageElements: [{ shape: { text: { textElements: [{ textRun: { content: noteCode } }] } } }] },
    },
  });

  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => ({
        data: {
          title: "NB Row Option 2 Deck",
          slides: [
            mkPerfTableSlide("s_bp", "tbl_bp", "[BusinessPerformance]", 7, 119825, 7),
            mkPerfTableSlide("s_ytd", "tbl_ytd", "[PerfYTD]", 20, 103500, 6),
          ],
        },
      }),
      batchUpdate: async ({ requestBody }) => {
        slidesReqsCollapse.push(...(requestBody.requests || []));
        return { data: {} };
      },
    },
  };

  await updateGoogleSlidesPresentationNative({
    presentationId: "1AbCdEfGhIjKlMnOpQrStUvWxYz789033",
    mgmtGrid: resHidden.mgmtGrid,
    chartRefsList: [
      { code: "[BusinessPerformance]", range: "U106:AA112", label: "BP" },
      { code: "[PerfYTD]", range: "A544:T550", label: "YTD" },
    ],
    targetMonthKey: "2026-11",
    mode: "UPDATE",
    skipChartRefresh: true,
  });

  for (const [objId, colCount] of [["tbl_bp", 7], ["tbl_ytd", 20]]) {
    const rowHeightReq = slidesReqsCollapse.find((r) => r.updateTableRowProperties?.objectId === objId)?.updateTableRowProperties;
    assert.ok(rowHeightReq, `${objId} emits updateTableRowProperties for collapsed row 5`);
    assert.deepEqual(rowHeightReq.rowIndices, [5]);
    assert.equal(rowHeightReq.tableRowProperties.minRowHeight.magnitude, 12700, `${objId} shrinks minRowHeight to 1pt (12700 EMU)`);
    assert.equal(rowHeightReq.fields, "minRowHeight");

    for (let c = 0; c < colCount; c++) {
      const r5Ops = slidesReqsCollapse.filter((r) => {
        const op = r.insertText || r.updateTextStyle || r.deleteText;
        return op?.objectId === objId && op?.cellLocation?.rowIndex === 5 && op?.cellLocation?.columnIndex === c;
      });
      const seq = r5Ops.map((r) => Object.keys(r)[0]);
      // Expect (if pre-existing text -> deleteText), then insertText(" ") -> updateTextStyle(1pt) -> deleteText(ALL)
      assert.deepEqual(
        seq.slice(-3),
        ["insertText", "updateTextStyle", "deleteText"],
        `${objId} r5c${c} executes safe insert(' ')->1pt->delete sequence`
      );
      assert.equal(r5Ops[r5Ops.length - 3].insertText.text, " ");
      assert.equal(r5Ops[r5Ops.length - 2].updateTextStyle.style.fontSize.magnitude, 1);
    }
  }

  // Test reversibility: deck where r5 was previously collapsed (12700 EMU & 1pt) gets non-zero NB data back
  const slidesReqsRestore = [];
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => ({
        data: {
          title: "NB Row Restore Deck",
          slides: [mkPerfTableSlide("s_bp", "tbl_bp", "[BusinessPerformance]", 7, 12700, 1)],
        },
      }),
      batchUpdate: async ({ requestBody }) => {
        slidesReqsRestore.push(...(requestBody.requests || []));
        return { data: {} };
      },
    },
  };

  await updateGoogleSlidesPresentationNative({
    presentationId: "1AbCdEfGhIjKlMnOpQrStUvWxYz789034",
    mgmtGrid: resShown.mgmtGrid,
    chartRefsList: [{ code: "[BusinessPerformance]", range: "U106:AA112", label: "BP" }],
    targetMonthKey: "2026-11",
    mode: "UPDATE",
    skipChartRefresh: true,
  });

  const restoreHeightReq = slidesReqsRestore.find((r) => r.updateTableRowProperties?.objectId === "tbl_bp")?.updateTableRowProperties;
  assert.ok(restoreHeightReq, "Restores row 5 minRowHeight when hasNBToFind flips back to true");
  assert.equal(restoreHeightReq.tableRowProperties.minRowHeight.magnitude, 117475);

  const restoreC0Style = slidesReqsRestore.find(
    (r) =>
      r.updateTextStyle?.objectId === "tbl_bp" &&
      r.updateTextStyle?.cellLocation?.rowIndex === 5 &&
      r.updateTextStyle?.cellLocation?.columnIndex === 0
  )?.updateTextStyle;
  assert.equal(restoreC0Style?.style?.fontSize?.magnitude, 7, "Restores r5c0 fontSize from 1pt back to sibling r4 size (7pt)");
});

test("Cat18.8: Dense 3D pie chart callouts clamp strictly inside canvas bounds, avoid overlaps, and prioritize major slices", async () => {
  const denseItems = [
    { label: "Accelerated Manufacturing Solutions, Inc.", value: 47850 },
    { label: "Alive Publishing Group Inc", value: 16500 },
    { label: "Aura-Soma Products Ltd", value: 500 },
    { label: "By Suzannah Ltd", value: 40813 },
    { label: "Chimney Fire Coffee", value: 20500 },
    { label: "Divertimenti Limited", value: 2500 },
    { label: "Frahm Technical Limited", value: 6250 },
    { label: "Furniture Online Global Ltd", value: 12960 },
    { label: "Glowwa Beauty Ltd", value: 3750 },
    { label: "Hapi Lifestyle", value: 1080 },
    { label: "Health Nag Food Supplements Trading Llc", value: 13000 },
    { label: "Hunter & Gather Foods Ltd", value: 17500 },
    { label: "Jenki Drinks Ltd", value: 2240 },
    { label: "Jika Inc (Skio)", value: 87 },
    { label: "Joonbyrd Limited", value: 25536 },
    { label: "Kickback Coffee Roasters Limited", value: 240 },
    { label: "Kippy Srl", value: 4080 },
    { label: "Kormotech Llc (Dba Optimeal)", value: 1125 },
    { label: "Lousin Apparel Limited", value: 4438 },
    { label: "M A Rapport & Co Ltd", value: 39750 },
    { label: "Magic Scoop", value: 2496 },
    { label: "Marmoris Srl", value: 7125 },
    { label: "Naturally Better Nutrition Ltd", value: 27648 },
    { label: "Necessarygood Ltd", value: 4185 },
    { label: "Number J Limited C/o Hillier Hopkins Llp", value: 4200 },
    { label: "Phizz Ltd", value: 8333 },
    { label: "Plum & Ashby England Limited", value: 1805 },
    { label: "Primal Strength Limited", value: 22800 },
    { label: "Purearth Evolution Ltd", value: 560 },
    { label: "Shopify", value: 6124 },
    { label: "Shopify International Limited", value: 3076 },
    { label: "Space Pets Ltd", value: 16500 },
    { label: "The Dog-G8 Company Ltd", value: 16168 },
    { label: "Trip Drink Ltd", value: 40656 },
    { label: "Vita Coco", value: 2500 },
    { label: "We Are Rise Brands Limited", value: 960 },
    { label: "Ymw Ltd", value: 16000 },
  ];

  const denseSvg = renderPie3DSvg({ items: denseItems, width: 880, height: 540 });
  assert.ok(denseSvg.includes('fill="#0b5394"'), "Pie callout labels default to blue (#0b5394)");
  assert.equal(denseSvg.includes('fill="#1a1a1a"'), false, "Pie callout labels do not use black (#1a1a1a)");
  const textYs = [...denseSvg.matchAll(/<text[^>]*\sy="([^"]+)"/g)].map((m) => Number(m[1]));
  assert.ok(textYs.length > 0, "Renders text elements");
  for (const y of textYs) {
    assert.ok(y >= 10 && y <= 536, `Every <text> y=${y} stays strictly within [10, 536]`);
  }

  const leftLineYs = [];
  const rightLineYs = [];
  for (const m of denseSvg.matchAll(/<polyline points="([^"]+)"/g)) {
    const pts = m[1].trim().split(/\s+/).map((p) => {
      const [px, py] = p.split(",").map(Number);
      return { px, py };
    });
    for (const pt of pts) {
      assert.ok(pt.py >= 10 && pt.py <= 532, `Every leader point y=${pt.py} stays strictly within [10, 532]`);
    }
    const endPt = pts[pts.length - 1];
    if (endPt.px > 440) rightLineYs.push(endPt.py);
    else leftLineYs.push(endPt.py);
  }

  leftLineYs.sort((a, b) => a - b);
  rightLineYs.sort((a, b) => a - b);
  for (let i = 1; i < leftLineYs.length; i++) {
    assert.ok(leftLineYs[i] - leftLineYs[i - 1] >= 32, `Left callout gap >= 32px (${leftLineYs[i] - leftLineYs[i - 1]})`);
  }
  for (let i = 1; i < rightLineYs.length; i++) {
    assert.ok(rightLineYs[i] - rightLineYs[i - 1] >= 32, `Right callout gap >= 32px (${rightLineYs[i] - rightLineYs[i - 1]})`);
  }

  for (const mustShow of ["M A Rapport", "Joonbyrd", "Naturally Better Nutrition", "Accelerated", "By Suzannah", "Trip Drink"]) {
    assert.ok(denseSvg.includes(mustShow), `Dense pie SVG renders callout for major slice: ${mustShow}`);
  }
  assert.equal(denseSvg.includes("Jika Inc"), false, "Dense pie SVG omits tiny £87 slice from overflowing callout slots");
  const topWedgeCount = [...denseSvg.matchAll(/<path d="M 440 260 /g)].length;
  assert.equal(topWedgeCount, denseItems.length, "All 37 pie wedges are still rendered on the 3D pie");

  const densePng = rasterizeSvgToPngBuffer(denseSvg, 2);
  assert.ok(densePng.byteLength > 10000, "Dense pie SVG rasterizes to PNG cleanly");

  // Sparse 4-slice chart with long labels keeps multi-line wrapped labels untruncated
  const sparseSvg = renderPie3DSvg({
    items: [
      { label: "Very Long Client Name Limited With Extra Words", value: 50000 },
      { label: "Another Fairly Long Client Name Holdings Ltd", value: 30000 },
      { label: "Third Enterprise Services Company Ltd", value: 15000 },
      { label: "Fourth Advisory Partners Limited", value: 5000 },
    ],
  });
  assert.equal(sparseSvg.includes("…"), false, "Sparse pie chart wraps long labels cleanly without truncation");
  assert.ok(sparseSvg.includes("Extra") && sparseSvg.includes("Words"), "Sparse pie chart preserves complete long label words");

  // All Management Report pie charts (YTD breakdown, Bookings/Pipeline 12m, 6m, 3m, 1m by source) use #0b5394 labels
  const pieGrid = Array.from({ length: 2450 }, () => []);
  pieGrid[1450] = ["Month Client", "", "", 10000, "", "", "YTD Client", "", "", 25000];
  pieGrid[1962] = ["", "Jan 26"];
  pieGrid[1963] = ["Inbound", 5000, "", "", "", "", "", "", "", "", "", "", "", 5000];
  pieGrid[2056] = ["", "Jan 26", "", "", "", "", "", "", "", "Source 3m", "Jan 26", "", "", "", "", "Source 1m", "Jan 26"];
  pieGrid[2057] = ["Inbound 6m", 5000, "", "", "", "", "", 5000, "", "Inbound 3m", 4000, "", "", 4000, "", "Inbound 1m", 3000, 3000];
  pieGrid[2268] = ["", "Jan 26"];
  pieGrid[2269] = ["Referral", 6000, "", "", "", "", "", "", "", "", "", "", "", 6000];
  pieGrid[2362] = ["", "Jan 26", "", "", "", "", "", "", "", "Source 3m", "Jan 26", "", "", "", "", "Source 1m", "Jan 26"];
  pieGrid[2363] = ["Referral 6m", 6000, "", "", "", "", "", 6000, "", "Referral 3m", 4500, "", "", 4500, "", "Referral 1m", 3500, 3500];
  const allChartsMap = buildMgmtRepChartIdMapFromGrid(pieGrid);
  for (const pieId of [937912976, 2003233270, 1829375263, 1403245524, 1757937705, 612915003]) {
    const svg = allChartsMap.get(pieId)?.svg || "";
    assert.ok(svg.includes('fill="#0b5394"'), `Pie chart ${pieId} uses blue (#0b5394) label text`);
    assert.equal(svg.includes('fill="#1a1a1a"'), false, `Pie chart ${pieId} does not use black (#1a1a1a) label text`);
  }
});

test("Cat18.9: Overheads fallback checks active non-delivery rows when overheadCheckedCategories is absent, and cropped Slides charts preserve viewBox & aspect ratio across updates (0 Sheets calls)", async () => {
  // 1. Overheads default fallback & saved list precedence (Stage 6 pure-relational post-0043 state)
  clearAllCaches();
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(18090),
    clientName: "Overheads Default & Crop Co",
    clientSheetId: "sb-client-mgmt-18090",
    masterSheetId: "sb-master-mgmt-18090",
    reconSheetId: "sb-recon-mgmt-18090",
    includeTabHeaders: false,
  });
  f.tables.clients[0].grid_storage_retired = true;
  f.tables.pulse_client_tab_blueprints = [];
  f.tables.system_config = [
    { key: "template_snapshot::master::MgmtRep", value: { values_grid: Array.from({ length: 1800 }, () => []) } },
    {
      key: "eom_reporting_control_state",
      value: {
        configsByClient: {
          [f.clientName]: {
            overheadFinalisedByMonth: { "2026-10": "2026-11-03T16:48:34.773Z" },
            // Explicitly absent `overheadCheckedCategories` (as after Stage 6 migration 0043)
          },
        },
      },
    },
  ];

  const fyCal = computeFyCalendar(f.tables.tenant_key_info[0].fy_start_date);
  const reportMonthKey = fyCal.months[4].ym; // col0 = 10 in Outgoings & Budget
  const mkOutgoing = (uuidSuffix, rowNum, name, delPct, actAmt, rawCol4 = delPct, isSystem = false) => ({
    id: makeSyntheticUuid(uuidSuffix),
    client_id: f.clientId,
    client_name: f.clientName,
    section: "expense",
    sort_order: rowNum,
    sheet_row_num: rowNum,
    name,
    vat_applicable: "Yes",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: delPct,
    is_hidden: false,
    is_system_row: isSystem,
    monthly_amounts: { 10: actAmt },
    monthly_ym_amounts: { [reportMonthKey]: actAmt },
    fy_totals: {},
    raw_scalars: rawCol4 === null ? { 0: name, 1: "Yes" } : { 0: name, 1: "Yes", 4: rawCol4 },
    custom_formulas: {},
    cell_notes: {},
    field_formulas: {},
    field_notes: {},
  });

  f.tables.pulse_outgoing_items = [
    mkOutgoing(18901, 126, "600 - Office", 0, 500), // Actual & Budget
    mkOutgoing(18902, 127, "620 - Travel", 0, 250), // Actual only (Budget = 0)
    mkOutgoing(18903, 128, "630 - Insurance", 0, 0), // Budget only (Actual = 0)
    mkOutgoing(18904, 129, "640 - Dormant Zero", 0, 0), // Actual = 0 & Budget = 0 -> unchecked
    mkOutgoing(18905, 130, "510 - Delivery Full", 1, 800, 1), // Delivery = 100% -> unchecked
    mkOutgoing(18906, 131, "520 - Delivery Half", 0.5, 400, 0.5), // Delivery = 50% -> unchecked
    mkOutgoing(18907, 132, "Recharged expenses", null, 150, null), // Recharged expenses w/ blank Col E -> delivery -> unchecked
    mkOutgoing(18908, 227, "Total other expenses - delivery", 0, 1350, "", true), // Total row -> unchecked
    mkOutgoing(18909, 228, "Total other expenses - non-del", 0, 750, "", true), // Total row -> unchecked
  ];
  const baseBud = f.tables.pulse_budget_items[0];
  f.tables.pulse_budget_items = [
    {
      ...baseBud,
      id: makeSyntheticUuid(18920),
      section: "expense",
      sort_order: 150,
      sheet_row_num: 150,
      name: "600 - Office",
      monthly_values: { 10: 600 },
      monthly_ym_values: { [reportMonthKey]: 600 },
      raw_scalars: { 0: "600 - Office" },
    },
    {
      ...baseBud,
      id: makeSyntheticUuid(18921),
      section: "expense",
      sort_order: 151,
      sheet_row_num: 151,
      name: "630 - Insurance",
      monthly_values: { 10: 120 },
      monthly_ym_values: { [reportMonthKey]: 120 },
      raw_scalars: { 0: "630 - Insurance" },
    },
    {
      ...baseBud,
      id: makeSyntheticUuid(18922),
      section: "expense",
      sort_order: 152,
      sheet_row_num: 152,
      name: "640 - Dormant Zero",
      monthly_values: { 10: 0 },
      monthly_ym_values: { [reportMonthKey]: 0 },
      raw_scalars: { 0: "640 - Dormant Zero" },
    },
    {
      ...baseBud,
      id: makeSyntheticUuid(18923),
      section: "expense",
      sort_order: 153,
      sheet_row_num: 153,
      name: "510 - Delivery Full",
      monthly_values: { 10: 900 },
      monthly_ym_values: { [reportMonthKey]: 900 },
      raw_scalars: { 0: "510 - Delivery Full" },
    },
  ];

  const h = makeStrictHarness(f);
  h.rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called during Cat18.9 Overheads fallback test") });

  const resDefault = await computeNativeMgmtRepForClient({
    sheets: null,
    clientName: f.clientName,
    clientId: f.clientId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey,
    persistToSupabase: false,
    forceMode: "relational",
  });
  const gDef = resDefault.mgmtGrid;
  // Left rows (r0 = 371..379, Col A = 0, Col F = 5)
  const leftCheckedMap = new Map();
  for (let r0 = 371; r0 <= 385; r0++) {
    const label = String(gDef[r0]?.[0] || "").trim();
    if (label) leftCheckedMap.set(label, gDef[r0]?.[5]);
  }
  assert.equal(leftCheckedMap.get("600 - Office"), "TRUE");
  assert.equal(leftCheckedMap.get("620 - Travel"), "TRUE");
  assert.equal(leftCheckedMap.get("630 - Insurance"), "TRUE");
  assert.equal(leftCheckedMap.get("640 - Dormant Zero"), "FALSE");
  assert.equal(leftCheckedMap.get("510 - Delivery Full"), "FALSE");
  assert.equal(leftCheckedMap.get("520 - Delivery Half"), "FALSE");
  assert.equal(leftCheckedMap.get("Recharged expenses"), "FALSE");
  assert.equal(leftCheckedMap.get("Total other expenses - delivery"), "FALSE");
  assert.equal(leftCheckedMap.get("Total other expenses - non-del"), "FALSE");

  // Right table AB372:AG375 (r0 = 371..374, c0 = 27..32)
  assert.equal(gDef[371][27], "600 - Office");
  assert.equal(gDef[372][27], "620 - Travel");
  assert.equal(gDef[373][27], "630 - Insurance");
  assert.equal(gDef[374][27], "Total");
  assert.equal(gDef[374][28], "£750");
  assert.equal(gDef[374][29], "£720");

  // Explicit saved list strictly overrides defaults
  await h.supabase
    .from("system_config")
    .update({
      value: {
        configsByClient: {
          [f.clientName]: {
            overheadCheckedCategories: ["600 - office"],
          },
        },
      },
    })
    .eq("key", "eom_reporting_control_state");
  clearAllCaches();
  const resSavedOne = await computeNativeMgmtRepForClient({
    sheets: null,
    clientName: f.clientName,
    clientId: f.clientId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey,
    persistToSupabase: false,
    forceMode: "relational",
  });
  assert.equal(resSavedOne.mgmtGrid[371][27], "600 - Office");
  assert.equal(resSavedOne.mgmtGrid[372][27], "Total");
  assert.equal(resSavedOne.mgmtGrid[372][28], "£500");

  // Explicit empty saved list [] strictly yields 0 checked rows
  await h.supabase
    .from("system_config")
    .update({
      value: {
        configsByClient: {
          [f.clientName]: {
            overheadCheckedCategories: [],
          },
        },
      },
    })
    .eq("key", "eom_reporting_control_state");
  clearAllCaches();
  const resSavedEmpty = await computeNativeMgmtRepForClient({
    sheets: null,
    clientName: f.clientName,
    clientId: f.clientId,
    clientSheetId: f.clientSheetId,
    masterSheetId: f.masterSheetId,
    reportMonthKey,
    persistToSupabase: false,
    forceMode: "relational",
  });
  assert.equal(resSavedEmpty.mgmtGrid[371][27], "Total");
  assert.equal(resSavedEmpty.mgmtGrid[371][28], "£0");
  assert.equal(h.rawSheets.__calls.length, 0, "Cat18.9 Overheads checks made 0 Sheets calls");

  // 2. Unit & E2E verification for chart crop preservation across updates
  assert.equal(normalizeChartCrop_({ leftOffset: -1e-7, topOffset: 0.0001 }), null);
  assert.equal(normalizeChartCrop_({ leftOffset: 0.6, rightOffset: 0.4 }), null);
  assert.deepEqual(parseSavedChartCrop_("PULSE_CHART:1403245524|CROP:0,0.070712,0,0.107055"), {
    left: 0,
    top: 0.070712,
    right: 0,
    bottom: 0.107055,
  });
  const composedCrop = composeChartCrops_(
    { left: 0, top: 0.070712, right: 0, bottom: 0.107055 },
    { left: 0, top: 0.05, right: 0, bottom: 0 }
  );
  assert.ok(Math.abs(composedCrop.top - 0.111824) < 0.0001);
  assert.ok(Math.abs(composedCrop.bottom - 0.107055) < 0.0001);
  assert.equal(
    formatChartCropTag_({ left: 0, top: 0.07071206, right: 0, bottom: 0.10705471 }),
    "|CROP:0,0.070712,0,0.107055"
  );

  // resolveCanonicalChartIdForSlideElement matches cropped alt text cleanly
  const chartIdMapTest = new Map([[1403245524, { chartId: 1403245524 }]]);
  assert.equal(
    resolveCanonicalChartIdForSlideElement(
      {},
      { objectId: "p1", title: "PULSE_CHART:1403245524|CROP:0,0.070712,0,0.107055", image: {} },
      [],
      chartIdMapTest
    ),
    1403245524
  );

  // applyCropToChartSvg_ slices viewBox + dimensions accurately
  const sampleSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 880 540" width="880" height="540"></svg>';
  const slicedSvg = applyCropToChartSvg_(sampleSvg, { left: 0, top: 0.1, right: 0, bottom: 0.2 });
  assert.ok(slicedSvg.includes('viewBox="0.000 54.000 880.000 378.000"'), `Sliced viewBox: ${slicedSvg}`);
  assert.ok(slicedSvg.includes('width="880.000" height="378.000"'));

  // Populate client rows in mgmtGrid so 2003233270 & 1403245524 pies render non-empty charts
  const chartTestGrid = Array.from({ length: 2450 }, () => []);
  chartTestGrid[1430] = ["Client A", "", 40000];
  chartTestGrid[1431] = ["Client B", "", 25000];
  chartTestGrid[2167] = ["Inbound", "", "", "", "", "", "", "", "", "", "", "", "", 18000];
  chartTestGrid[2168] = ["Referral", "", "", "", "", "", "", "", "", "", "", "", "", 12000];

  const uploadedPngs = new Map();
  h.supabase.storage = {
    listBuckets: async () => ({ data: [{ name: "eom-report-charts" }] }),
    from: () => ({
      upload: async (storagePath, buffer) => {
        uploadedPngs.set(storagePath, buffer);
        return { error: null };
      },
      createSignedUrl: async (storagePath) => ({ data: { signedUrl: `https://example.test/${storagePath}` } }),
      remove: async () => ({ error: null }),
    }),
  };

  // Pass 1: Initial live cropProperties on Slide 16 + uncropped pie on Slide 8
  const pass1Slide16Pe = {
    objectId: "old_s16_crop",
    size: { width: { magnitude: 44000, unit: "EMU" }, height: { magnitude: 27000, unit: "EMU" } },
    transform: { scaleX: 151.5801, scaleY: 118.0111, translateX: 1200000, translateY: 1400000, unit: "EMU" },
    title: "PULSE_CHART:1403245524",
    description: "PULSE_CHART:1403245524",
    image: {
      imageProperties: {
        cropProperties: { leftOffset: 0, topOffset: 0.07071206, bottomOffset: 0.10705471 },
      },
    },
  };
  const pass1Slide8Pe = {
    objectId: "old_s8_uncrop",
    size: { width: { magnitude: 44000, unit: "EMU" }, height: { magnitude: 27000, unit: "EMU" } },
    transform: { scaleX: 139.3909, scaleY: 139.3907, translateX: 1000000, translateY: 1200000, unit: "EMU" },
    title: "PULSE_CHART:2003233270",
    description: "PULSE_CHART:2003233270",
    image: { imageProperties: {} },
  };

  const pass1Reqs = [];
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => ({
        data: {
          title: "Cropped Charts Pass 1",
          slides: [
            { objectId: "slide_8", pageElements: [pass1Slide8Pe] },
            { objectId: "slide_16", pageElements: [pass1Slide16Pe] },
          ],
        },
      }),
      batchUpdate: async ({ requestBody }) => {
        pass1Reqs.push(...(requestBody.requests || []));
        return { data: {} };
      },
    },
  };

  await updateGoogleSlidesPresentationNative({
    presentationId: "1AbCdEfGhIjKlMnOpQrStUvWxYz789040",
    mgmtGrid: chartTestGrid,
    chartRefsList: [],
    targetMonthKey: "2026-11",
    mode: "UPDATE",
  });

  const p1CreateS16 = pass1Reqs.find((r) => r.createImage?.elementProperties?.pageObjectId === "slide_16")?.createImage;
  const p1AltS16 = pass1Reqs.find((r) => r.updatePageElementAltText?.objectId === p1CreateS16?.objectId)?.updatePageElementAltText;
  const p1CreateS8 = pass1Reqs.find((r) => r.createImage?.elementProperties?.pageObjectId === "slide_8")?.createImage;
  const p1AltS8 = pass1Reqs.find((r) => r.updatePageElementAltText?.objectId === p1CreateS8?.objectId)?.updatePageElementAltText;
  assert.ok(p1CreateS16 && p1CreateS8, "Emits createImage for both cropped and uncropped charts");

  const s16Path1 = String(p1CreateS16.url).replace("https://example.test/", "");
  const s8Path1 = String(p1CreateS8.url).replace("https://example.test/", "");
  const s16Dims1 = readPngDimensions_(uploadedPngs.get(s16Path1));
  const s8Dims1 = readPngDimensions_(uploadedPngs.get(s8Path1));
  assert.deepEqual(s16Dims1, { width: 1760, height: 888 }, "Cropped PNG rasterizes cleanly at 1760x888");
  assert.deepEqual(s8Dims1, { width: 1760, height: 1080 }, "Uncropped PNG stays full 1760x1080");

  // Aspect ratio of elementProperties.size matches PNG dimensions AND visible bounding box matches original cropped box
  const s16SizeRatio1 = p1CreateS16.elementProperties.size.width.magnitude / p1CreateS16.elementProperties.size.height.magnitude;
  assert.ok(Math.abs(s16SizeRatio1 - s16Dims1.width / s16Dims1.height) < 0.002, "Slides size aspect matches cropped PNG 1:1");
  const origBoxW = pass1Slide16Pe.size.width.magnitude * pass1Slide16Pe.transform.scaleX;
  const origBoxH = pass1Slide16Pe.size.height.magnitude * pass1Slide16Pe.transform.scaleY;
  const newBoxW1 = p1CreateS16.elementProperties.size.width.magnitude * p1CreateS16.elementProperties.transform.scaleX;
  const newBoxH1 = p1CreateS16.elementProperties.size.height.magnitude * p1CreateS16.elementProperties.transform.scaleY;
  assert.ok(Math.abs(newBoxW1 - origBoxW) / origBoxW < 0.001, "Preserves exact visible width");
  assert.ok(Math.abs(newBoxH1 - origBoxH) / origBoxH < 0.001, "Preserves exact visible cropped height");
  assert.equal(p1AltS16.title, "PULSE_CHART:1403245524|CROP:0,0.070712,0,0.107055");
  assert.equal(p1AltS16.description, "PULSE_CHART:1403245524|CROP:0,0.070712,0,0.107055");
  assert.equal(p1AltS8.title, "PULSE_CHART:2003233270");

  // Pass 2: Subsequent Update where Slides cropProperties is now null (persisted via alt text)
  uploadedPngs.clear();
  const pass2Slide16Pe = {
    objectId: p1CreateS16.objectId,
    size: p1CreateS16.elementProperties.size,
    transform: p1CreateS16.elementProperties.transform,
    title: p1AltS16.title,
    description: p1AltS16.description,
    image: { imageProperties: {} },
  };
  const pass2Reqs = [];
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => ({
        data: {
          title: "Cropped Charts Pass 2",
          slides: [{ objectId: "slide_16", pageElements: [pass2Slide16Pe] }],
        },
      }),
      batchUpdate: async ({ requestBody }) => {
        pass2Reqs.push(...(requestBody.requests || []));
        return { data: {} };
      },
    },
  };
  await updateGoogleSlidesPresentationNative({
    presentationId: "1AbCdEfGhIjKlMnOpQrStUvWxYz789040",
    mgmtGrid: chartTestGrid,
    chartRefsList: [],
    targetMonthKey: "2026-11",
    mode: "UPDATE",
  });
  const p2CreateS16 = pass2Reqs.find((r) => r.createImage)?.createImage;
  const p2AltS16 = pass2Reqs.find((r) => r.updatePageElementAltText)?.updatePageElementAltText;
  const s16Dims2 = readPngDimensions_(uploadedPngs.get(String(p2CreateS16.url).replace("https://example.test/", "")));
  assert.deepEqual(s16Dims2, { width: 1760, height: 888 }, "Pass 2 retains exact cropped 1760x888 PNG");
  assert.equal(p2AltS16.title, "PULSE_CHART:1403245524|CROP:0,0.070712,0,0.107055", "Pass 2 preserves CROP alt tag");

  // Pass 3: User adds another 5% top crop on top of Pass 2's already-cropped chart
  uploadedPngs.clear();
  const pass3Slide16Pe = {
    objectId: p2CreateS16.objectId,
    size: p2CreateS16.elementProperties.size,
    transform: {
      ...p2CreateS16.elementProperties.transform,
      scaleY: p2CreateS16.elementProperties.transform.scaleY * 0.95,
    },
    title: p2AltS16.title,
    description: p2AltS16.description,
    image: { imageProperties: { cropProperties: { topOffset: 0.05 } } },
  };
  const pass3Reqs = [];
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => ({
        data: {
          title: "Cropped Charts Pass 3",
          slides: [{ objectId: "slide_16", pageElements: [pass3Slide16Pe] }],
        },
      }),
      batchUpdate: async ({ requestBody }) => {
        pass3Reqs.push(...(requestBody.requests || []));
        return { data: {} };
      },
    },
  };
  await updateGoogleSlidesPresentationNative({
    presentationId: "1AbCdEfGhIjKlMnOpQrStUvWxYz789040",
    mgmtGrid: chartTestGrid,
    chartRefsList: [],
    targetMonthKey: "2026-11",
    mode: "UPDATE",
  });
  const p3CreateS16 = pass3Reqs.find((r) => r.createImage)?.createImage;
  const p3AltS16 = pass3Reqs.find((r) => r.updatePageElementAltText)?.updatePageElementAltText;
  const s16Dims3 = readPngDimensions_(uploadedPngs.get(String(p3CreateS16.url).replace("https://example.test/", "")));
  assert.equal(s16Dims3.width, 1760);
  assert.ok(s16Dims3.height >= 842 && s16Dims3.height <= 846, `Pass 3 further reduces PNG height (~844, got ${s16Dims3.height})`);
  const parsedP3Crop = parseSavedChartCrop_(p3AltS16.title);
  assert.ok(Math.abs(parsedP3Crop.top - 0.111824) < 0.0001 && Math.abs(parsedP3Crop.bottom - 0.107055) < 0.0001);
});

test("Cat18.10: Explicit [Chart:...] speaker-note codes, FYxx/by-client heuristics & unmatchedCharts reporting", async () => {
  const mkSlide = (notes, titleText = "") => ({
    slideProperties: {
      notesPage: {
        pageElements: notes ? [{ shape: { text: { textElements: [{ textRun: { content: notes } }] } } }] : [],
      },
    },
    pageElements: titleText ? [{ shape: { text: { textElements: [{ textRun: { content: titleText } }] } } }] : [],
  });

  const emptyMap = new Map();

  // 1. Every single non-sparkline entry in CHART_SPEAKER_NOTE_CODES resolves to its exact chartId,
  //    including lowercase/mixed-case variants and when combined with table codes in any order.
  const singleEntries = CHART_SPEAKER_NOTE_CODES.filter((e) => Number.isFinite(e.chartId));
  assert.equal(singleEntries.length, 22, "Expected 22 single-chart codes + 2 sparkline group codes");
  for (const entry of singleEntries) {
    const stalePe = {
      objectId: `el_${entry.key}`,
      title: "PULSE_CHART:999999",
      description: "PULSE_CHART:999999",
      image: {},
    };
    const copiedSheetPe = {
      objectId: `el_sheet_${entry.key}`,
      sheetsChart: { chartId: 111222333 },
    };
    assert.equal(
      resolveCanonicalChartIdForSlideElement(mkSlide(entry.code, "Unrelated slide title"), stalePe, [stalePe], emptyMap),
      entry.chartId,
      `${entry.code} overrides stale PULSE_CHART`
    );
    assert.equal(
      resolveCanonicalChartIdForSlideElement(
        mkSlide(`[Cashflow]\n${entry.code.toLowerCase()}`, "Random title"),
        copiedSheetPe,
        [copiedSheetPe],
        emptyMap
      ),
      entry.chartId,
      `Lowercase ${entry.code} after table code resolves to ${entry.chartId}`
    );
    assert.equal(
      resolveCanonicalChartIdForSlideElement(
        mkSlide(`${entry.code}\n[Targets]`, "Random title"),
        copiedSheetPe,
        [copiedSheetPe],
        emptyMap
      ),
      entry.chartId,
      `${entry.code} before table code resolves to ${entry.chartId}`
    );
  }

  // 2. [Chart:MonthSparklines] and [Chart:QuarterSparklines] route all 5 sparklines by X/Y geometry
  const sparkEls = [
    { objectId: "sp_left", transform: { translateX: 100, translateY: 100 }, sheetsChart: { chartId: 1 } },
    { objectId: "sp_mid_top", transform: { translateX: 200, translateY: 100 }, sheetsChart: { chartId: 2 } },
    { objectId: "sp_mid_bot", transform: { translateX: 200, translateY: 300 }, sheetsChart: { chartId: 3 } },
    { objectId: "sp_right_top", transform: { translateX: 300, translateY: 100 }, sheetsChart: { chartId: 4 } },
    { objectId: "sp_right_bot", transform: { translateX: 300, translateY: 300 }, sheetsChart: { chartId: 5 } },
  ];
  assert.deepEqual(
    sparkEls.map((el) => resolveCanonicalChartIdForSlideElement(mkSlide("[Chart:MonthSparklines]"), el, sparkEls, emptyMap)),
    [1308389059, 207153163, 223244050, 1552264321, 135522675]
  );
  assert.deepEqual(
    sparkEls.map((el) => resolveCanonicalChartIdForSlideElement(mkSlide("[Chart:QuarterSparklines]"), el, sparkEls, emptyMap)),
    [531345867, 478763476, 1246520464, 717707403, 1026686269]
  );

  // 3. Explicit [Chart:YtdRevenueByClient] overrides stale PULSE_CHART:2003233270 even when chartIdMap has both
  const bothMap = new Map([
    [2003233270, { chartId: 2003233270 }],
    [218419526, { chartId: 218419526 }],
  ]);
  assert.equal(
    resolveCanonicalChartIdForSlideElement(
      mkSlide("[Chart:YtdRevenueByClient]", "FY26 revenue breakdown"),
      { objectId: "override_pe", title: "PULSE_CHART:2003233270", description: "PULSE_CHART:2003233270", image: {} },
      [],
      bothMap
    ),
    218419526
  );

  // 4. Multi-chart slide with two [Chart:...] tags routes left-to-right by translateX
  const multiElLeft = { objectId: "m_left", transform: { translateX: 100, translateY: 200 }, sheetsChart: { chartId: 11 } };
  const multiElRight = { objectId: "m_right", transform: { translateX: 500, translateY: 200 }, sheetsChart: { chartId: 22 } };
  const multiSlide = mkSlide("[Chart:YtdRevenuePie]\n[Chart:YtdRevenueByClient]");
  assert.equal(
    resolveCanonicalChartIdForSlideElement(multiSlide, multiElLeft, [multiElRight, multiElLeft], emptyMap),
    2003233270
  );
  assert.equal(
    resolveCanonicalChartIdForSlideElement(multiSlide, multiElRight, [multiElRight, multiElLeft], emptyMap),
    218419526
  );

  // 5. Improved fallback heuristics (no speaker notes, unknown sheetsChartId)
  const pieAspectPe = {
    objectId: "pie_aspect",
    size: { width: { magnitude: 38550 }, height: { magnitude: 23700 } },
    transform: { scaleX: 169.46, scaleY: 169.46 },
    sheetsChart: { chartId: 1219967547 },
  };
  const barAspectPe = {
    objectId: "bar_aspect",
    size: { width: { magnitude: 51200 }, height: { magnitude: 27175 } },
    transform: { scaleX: 149.66, scaleY: 149.66 },
    sheetsChart: { chartId: 1893546611 },
  };
  const unknownPe = { objectId: "unk_pe", sheetsChart: { chartId: 987654321 } };
  assert.equal(
    resolveCanonicalChartIdForSlideElement(mkSlide("", "FY26 revenue breakdown"), pieAspectPe, [pieAspectPe], emptyMap),
    2003233270
  );
  assert.equal(
    resolveCanonicalChartIdForSlideElement(mkSlide("", "FY26 revenue breakdown by client"), barAspectPe, [barAspectPe], emptyMap),
    218419526
  );
  assert.equal(
    resolveCanonicalChartIdForSlideElement(mkSlide("", "YTD revenue breakdown"), unknownPe, [unknownPe], emptyMap),
    2003233270
  );
  assert.equal(
    resolveCanonicalChartIdForSlideElement(mkSlide("", "YTD revenue breakdown by client"), unknownPe, [unknownPe], emptyMap),
    218419526
  );
  assert.equal(
    resolveCanonicalChartIdForSlideElement(mkSlide("", "FY27 income breakdown by client"), unknownPe, [unknownPe], emptyMap),
    218419526
  );

  // 6. stripChartSpeakerNoteCodes isolates table/narrative [Code] cleanly without ReDoS or collisions
  assert.equal(parseChartSpeakerNoteCodes("[Chart:YtdRevenuePie]\n[Cashflow]").length, 1);
  assert.equal(
    stripChartSpeakerNoteCodes("[Chart:CashflowForecast]\n[Cashflow]").match(/\[[A-Za-z0-9_]+\]/)?.[0],
    "[Cashflow]"
  );
  assert.equal(stripChartSpeakerNoteCodes("[Chart:YtdRevenuePie]").match(/\[[A-Za-z0-9_]+\]/), null);

  // 7. End-to-end updateGoogleSlidesPresentationNative:
  //    - resets stale crop when [Chart:...] changes chart type
  //    - returns unmatchedCharts for unrecognised sheetsCharts
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(18100),
    clientName: "Chart Routing Co",
    clientSheetId: "sb-client-mgmt-18100",
    masterSheetId: "sb-master-mgmt-18100",
    reconSheetId: "sb-recon-mgmt-18100",
    includeTabHeaders: false,
  });
  const h = makeStrictHarness(f);
  const uploadedPaths = [];
  h.supabase.storage = {
    listBuckets: async () => ({ data: [{ name: "eom-report-charts" }] }),
    from: () => ({
      upload: async (p) => {
        uploadedPaths.push(p);
        return { error: null };
      },
      createSignedUrl: async (p) => ({ data: { signedUrl: `https://example.test/${p}` } }),
      remove: async () => ({ error: null }),
    }),
  };

  const mgmtGrid = Array.from({ length: 1800 }, () => []);
  // Populate YTD pie (G1450:J1650 -> r0=1449, c0=6,9) & YTD stacked bar (A1679:M1709 -> r0=1678..)
  mgmtGrid[1449] = ["", "", "", "", "", "", "Client Alpha", "", "", "£40,000"];
  mgmtGrid[1678] = ["", "Nov 26"];
  mgmtGrid[1679] = ["Client Alpha", "£40,000"];

  const batchReqs = [];
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => ({
        data: {
          title: "Chart Override & Unmatched Test",
          slides: [
            {
              objectId: "slide_override",
              slideProperties: {
                notesPage: {
                  pageElements: [{ shape: { text: { textElements: [{ textRun: { content: "[Chart:YtdRevenueByClient]" } }] } } }],
                },
              },
              pageElements: [
                {
                  objectId: "old_pie_cropped",
                  size: { width: { magnitude: 44000, unit: "EMU" }, height: { magnitude: 27000, unit: "EMU" } },
                  transform: { scaleX: 140, scaleY: 140, translateX: 500000, translateY: 500000, unit: "EMU" },
                  title: "PULSE_CHART:2003233270|CROP:0,0.1,0,0.1",
                  description: "PULSE_CHART:2003233270|CROP:0,0.1,0,0.1",
                  image: { imageProperties: { cropProperties: { topOffset: 0.05 } } },
                },
              ],
            },
            {
              objectId: "slide_unmatched",
              slideProperties: { notesPage: { pageElements: [] } },
              pageElements: [
                {
                  shape: { text: { textElements: [{ textRun: { content: "Unlinked custom chart\nSubtitle" } }] } },
                },
                {
                  objectId: "unmatched_el_1",
                  sheetsChart: { chartId: 555555 },
                },
              ],
            },
          ],
        },
      }),
      batchUpdate: async ({ requestBody }) => {
        batchReqs.push(...(requestBody.requests || []));
        return { data: {} };
      },
    },
  };

  const slideRes = await updateGoogleSlidesPresentationNative({
    presentationId: "1AbCdEfGhIjKlMnOpQrStUvWxYz789050",
    mgmtGrid,
    chartRefsList: [],
    targetMonthKey: "2026-11",
    mode: "UPDATE",
  });

  assert.equal(slideRes.chartsUpdated, 1);
  const altUpdate = batchReqs.find((r) => r.updatePageElementAltText)?.updatePageElementAltText;
  assert.equal(altUpdate?.title, "PULSE_CHART:218419526", "Chart type override resets stale |CROP: tag");
  assert.deepEqual(slideRes.unmatchedCharts, [
    {
      slideNumber: 2,
      slideTitle: "Unlinked custom chart",
      elementId: "unmatched_el_1",
      sheetsChartId: 555555,
    },
  ]);
});

test("Cat18.11: Apply narrative and Update/Generate preserve exact text box and table positions & sizes", async () => {
  const f = buildPureRelationalPhase9TenantFixture({
    clientId: makeSyntheticUuid(18110),
    clientName: "Geometry Preserve Co",
    clientSheetId: "sb-client-mgmt-18110",
    masterSheetId: "sb-master-mgmt-18110",
    reconSheetId: "sb-recon-mgmt-18110",
    includeTabHeaders: false,
  });
  const ownedPresId = "1GeomPres_123456789012345";
  f.tables.clients[0].metadata = { mgmtReportsFolderUrl: "https://drive.google.com/drive/folders/folderGeom18110" };
  f.tables.users = [
    { email: "admin@test.com", full_name: "Admin", role: "Admin", assigned_clients: ["*"], status: "Active", sheet_row_index: 2 },
  ];
  f.tables.system_config = [
    {
      key: "eom_reporting_control_state",
      value: {
        seededAt: "2026-11-01T00:00:00.000Z",
        configsByClient: { [f.clientName]: { folderUrl: "https://drive.google.com/drive/folders/folderGeom18110" } },
        reportsLogByClient: {
          [f.clientName]: [
            { month: "2026-11", reportUrl: `https://docs.google.com/presentation/d/${ownedPresId}/edit` },
          ],
        },
        narrativeDrafts: {},
      },
    },
  ];
  const h = makeStrictHarness(f);
  h.supabase.storage = {
    listBuckets: async () => ({ data: [{ name: "eom-report-charts" }] }),
    from: () => ({
      upload: async () => ({ error: null }),
      createSignedUrl: async (p) => ({ data: { signedUrl: `https://example.test/${p}` } }),
      remove: async () => ({ error: null }),
    }),
  };
  globalThis._pulseSheetsCredPool[0].rawDrive = {
    files: {
      list: async () => ({ data: { files: [] } }),
      get: async ({ fileId }) => ({ data: { id: fileId, trashed: false, parents: ["folderGeom18110"] } }),
    },
  };

  // 1. Apply narrative: wide-chart bottom caption box (31.5pt tall, leftPt < 480) & Takeaways in-place box
  const captionTransform = {
    scaleX: 2.5678,
    scaleY: 0.1334,
    translateX: Math.round(44.7 * 12700),
    translateY: Math.round(343.4 * 12700),
    unit: "EMU",
  };
  const takeawaysTransform = {
    scaleX: 1.3342,
    scaleY: 1.3128,
    translateX: Math.round(269.1 * 12700),
    translateY: Math.round(55.2 * 12700),
    unit: "EMU",
  };

  const narrativeBatchReqs = [];
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => ({
        data: {
          title: "Geometry Narrative Test",
          slides: [
            // Slide 1: Bottom caption box under a wide chart + top-right logo
            {
              objectId: "s_caption",
              pageElements: [
                {
                  objectId: "top_logo",
                  size: { width: { magnitude: 86 * 12700, unit: "EMU" }, height: { magnitude: 36.9 * 12700, unit: "EMU" } },
                  transform: { scaleX: 1, scaleY: 1, translateX: 615.4 * 12700, translateY: 9.5 * 12700, unit: "EMU" },
                  image: {},
                },
                {
                  objectId: "wide_chart_img",
                  size: { width: { magnitude: 530 * 12700, unit: "EMU" }, height: { magnitude: 260 * 12700, unit: "EMU" } },
                  transform: { scaleX: 1, scaleY: 1, translateX: 49.9 * 12700, translateY: 65 * 12700, unit: "EMU" },
                  image: {},
                },
                {
                  objectId: "bottom_caption_box",
                  size: { width: { magnitude: 3000000, unit: "EMU" }, height: { magnitude: 3000000, unit: "EMU" } },
                  transform: captionTransform,
                  shape: {
                    text: {
                      textElements: [
                        {
                          startIndex: 0,
                          endIndex: 25,
                          paragraphMarker: { bullet: { listId: "Lcap", nestingLevel: 0 } },
                          textRun: { content: "Prior bottom caption line\n", style: { fontFamily: "Manrope", fontSize: { magnitude: 9, unit: "PT" } } },
                        },
                      ],
                    },
                  },
                },
              ],
            },
            // Slide 2: Takeaways in-place Section 1 / Section 2 box
            {
              objectId: "s_takeaways",
              pageElements: [
                {
                  objectId: "takeaways_box",
                  size: { width: { magnitude: 3000000, unit: "EMU" }, height: { magnitude: 3000000, unit: "EMU" } },
                  transform: takeawaysTransform,
                  shape: {
                    text: {
                      textElements: [
                        { startIndex: 0, endIndex: 16, paragraphMarker: {}, textRun: { content: "Month in review\n" } },
                        { startIndex: 16, endIndex: 31, paragraphMarker: { bullet: { listId: "Lt1" } }, textRun: { content: "Old rev bullet\n" } },
                        { startIndex: 31, endIndex: 60, paragraphMarker: {}, textRun: { content: "Key takeaways from this report\n" } },
                        { startIndex: 60, endIndex: 76, paragraphMarker: { bullet: { listId: "Lt2" } }, textRun: { content: "Old key bullet\n" } },
                      ],
                    },
                  },
                },
              ],
            },
          ],
        },
      }),
      pages: { getThumbnail: async () => ({ data: { contentUrl: "" } }) },
      batchUpdate: async ({ requestBody }) => {
        narrativeBatchReqs.push(...(requestBody.requests || []));
        return { data: {} };
      },
    },
  };

  const { req: appReq, res: appRes } = createMockReqRes({
    sessionUser: { email: "admin@test.com", isAdmin: true, role: "Admin" },
    body: {
      clientName: f.clientName,
      reportMonthKey: "2026-11",
      presentationId: ownedPresId,
      slideUpdates: [
        {
          slideNumber: 1,
          shapeName: "Google Shape;42;bottom_caption_box",
          newText: "• Updated caption text for November.",
          isTakeawaysSlide: false,
        },
        {
          slideNumber: 2,
          newText: "Month in review\n• Strong November revenue.\nKey takeaways from this report\n• Pipeline remains healthy.",
          isTakeawaysSlide: true,
        },
      ],
    },
  });
  await handleEomApplyNarrativeToDeck(appReq, appRes, null);
  assert.equal(appRes.statusCode, 200, `Unexpected status ${appRes.statusCode}: ${JSON.stringify(appRes.body)}`);

  // Caption box: never deleted or recreated, autofit locked to NONE before insertText, ABSOLUTE transform restored after
  assert.equal(narrativeBatchReqs.some((r) => r.deleteObject?.objectId === "bottom_caption_box"), false);
  assert.equal(narrativeBatchReqs.some((r) => r.createShape), false);
  const capAutofitIdx = narrativeBatchReqs.findIndex(
    (r) => r.updateShapeProperties?.objectId === "bottom_caption_box" && r.updateShapeProperties?.shapeProperties?.autofit?.autofitType === "NONE"
  );
  const capInsertIdx = narrativeBatchReqs.findIndex((r) => r.insertText?.objectId === "bottom_caption_box");
  const capTransformIdx = narrativeBatchReqs.findIndex(
    (r) => r.updatePageElementTransform?.objectId === "bottom_caption_box" && r.updatePageElementTransform?.applyMode === "ABSOLUTE"
  );
  assert.ok(capAutofitIdx >= 0 && capInsertIdx > capAutofitIdx && capTransformIdx > capInsertIdx, "Caption box autofit(NONE) -> insert -> ABSOLUTE transform");
  assert.deepEqual(narrativeBatchReqs[capTransformIdx].updatePageElementTransform.transform, {
    ...captionTransform,
    shearX: 0,
    shearY: 0,
  });

  // Takeaways box: autofit locked to NONE before edits, ABSOLUTE transform restored after
  const tkAutofitIdx = narrativeBatchReqs.findIndex(
    (r) => r.updateShapeProperties?.objectId === "takeaways_box" && r.updateShapeProperties?.shapeProperties?.autofit?.autofitType === "NONE"
  );
  const tkInsertIdx = narrativeBatchReqs.findIndex((r) => r.insertText?.objectId === "takeaways_box");
  const tkTransformIdx = narrativeBatchReqs.findIndex(
    (r) => r.updatePageElementTransform?.objectId === "takeaways_box" && r.updatePageElementTransform?.applyMode === "ABSOLUTE"
  );
  assert.ok(tkAutofitIdx >= 0 && tkInsertIdx > tkAutofitIdx && tkTransformIdx > tkInsertIdx, "Takeaways box autofit(NONE) -> insert -> ABSOLUTE transform");
  assert.deepEqual(narrativeBatchReqs[tkTransformIdx].updatePageElementTransform.transform, {
    ...takeawaysTransform,
    shearX: 0,
    shearY: 0,
  });

  // 2. Update & Generate: preserve rollover text box transforms (GENERATE) and small summary table transforms + sibling font size (UPDATE)
  const coverBoxTransform = {
    scaleX: 2.7953,
    scaleY: 0.6554,
    translateX: 334525,
    translateY: 2646850,
    unit: "EMU",
  };
  const bookingsTableTransform = {
    scaleX: 1,
    scaleY: 1,
    translateX: 679350,
    translateY: 807175,
    unit: "EMU",
  };

  const mgmtGrid = Array.from({ length: 1000 }, () => []);
  mgmtGrid[953] = ["12m Bookings", "£120,000", "£15,000"];

  const genReqs = [];
  globalThis._pulseSheetsCredPool[0].rawSlides = {
    presentations: {
      get: async () => ({
        data: {
          title: "Generate Geometry Test",
          slides: [
            {
              objectId: "s_cover",
              pageElements: [
                {
                  objectId: "cover_title_box",
                  size: { width: { magnitude: 3000000, unit: "EMU" }, height: { magnitude: 3000000, unit: "EMU" } },
                  transform: coverBoxTransform,
                  shape: { text: { textElements: [{ textRun: { content: "Client\nOctober 2026" } }] } },
                },
              ],
            },
            {
              objectId: "s_bookings",
              slideProperties: {
                notesPage: {
                  pageElements: [{ shape: { text: { textElements: [{ textRun: { content: "[Bookings12]" } }] } } }],
                },
              },
              pageElements: [
                {
                  objectId: "tbl_bookings_1x3",
                  size: { width: { magnitude: 3000000, unit: "EMU" }, height: { magnitude: 3000000, unit: "EMU" } },
                  transform: bookingsTableTransform,
                  table: {
                    rows: 1,
                    columns: 3,
                    tableRows: [
                      {
                        tableCells: [
                          {
                            location: { rowIndex: 0, columnIndex: 0 },
                            text: { textElements: [{ textRun: { content: "12m Bookings\n", style: { fontSize: { magnitude: 8, unit: "PT" } } } }] },
                          },
                          {
                            location: { rowIndex: 0, columnIndex: 1 },
                            text: { textElements: [{ textRun: { content: "£100,000\n", style: { fontSize: { magnitude: 8, unit: "PT" } } } }] },
                          },
                          {
                            location: { rowIndex: 0, columnIndex: 2 },
                            text: { textElements: [] }, // Previously blank cell must inherit 8pt sibling font size!
                          },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      }),
      batchUpdate: async ({ requestBody }) => {
        genReqs.push(...(requestBody.requests || []));
        return { data: {} };
      },
    },
  };

  await updateGoogleSlidesPresentationNative({
    presentationId: "1GeomGen_1234567890123456",
    mgmtGrid,
    chartRefsList: [{ code: "[Bookings12]", range: "A954:C954", label: "Bookings 12m" }],
    targetMonthKey: "2026-11",
    sourceMonthKey: "2026-10",
    mode: "GENERATE",
    skipChartRefresh: true,
  });

  const covAutofitIdx = genReqs.findIndex(
    (r) => r.updateShapeProperties?.objectId === "cover_title_box" && r.updateShapeProperties?.shapeProperties?.autofit?.autofitType === "NONE"
  );
  const replaceIdx = genReqs.findIndex((r) => r.replaceAllText?.containsText?.text === "October 2026");
  const covTransformIdx = genReqs.findIndex(
    (r) => r.updatePageElementTransform?.objectId === "cover_title_box" && r.updatePageElementTransform?.applyMode === "ABSOLUTE"
  );
  assert.ok(covAutofitIdx >= 0 && replaceIdx > covAutofitIdx && covTransformIdx > replaceIdx, "GENERATE rollover locks autofit and restores ABSOLUTE transform");
  assert.deepEqual(genReqs[covTransformIdx].updatePageElementTransform.transform, {
    ...coverBoxTransform,
    shearX: 0,
    shearY: 0,
  });

  // Small 1x3 summary table restores ABSOLUTE transform and inherits 8pt font size into previously blank col 2
  const tblTransformReq = genReqs.find(
    (r) => r.updatePageElementTransform?.objectId === "tbl_bookings_1x3" && r.updatePageElementTransform?.applyMode === "ABSOLUTE"
  );
  assert.ok(tblTransformReq, "Small summary table emits ABSOLUTE updatePageElementTransform");
  assert.deepEqual(tblTransformReq.updatePageElementTransform.transform, {
    ...bookingsTableTransform,
    shearX: 0,
    shearY: 0,
  });
  const col2StyleReq = genReqs.find(
    (r) => r.updateTextStyle?.objectId === "tbl_bookings_1x3" && r.updateTextStyle?.cellLocation?.columnIndex === 2
  );
  assert.equal(col2StyleReq?.updateTextStyle?.style?.fontSize?.magnitude, 8, "Previously blank cell in 1x3 summary box inherits 8pt sibling font size");
});
