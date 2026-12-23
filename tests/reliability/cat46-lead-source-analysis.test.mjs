import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";
import {
  LEAD_SOURCE_CHART_PALETTE,
  NO_LEAD_SOURCE_KEY,
  NO_LEAD_SOURCE_LABEL,
  buildAvailableEndMonths,
  buildLeadSourceWindowView,
  computePie3DLayout,
  getShortLeadSourceLabel,
  normalizeLeadSourceLabel,
} from "../../utils/leadSourceAnalysisMath.js";

const {
  computeBookingsAndPipelineItemsFromJobs,
  resolveConfiguredLeadSources,
} = await import("../../services/leadSourceAnalysisService.js");
const {
  computeNativeMgmtRepForClient,
} = await import("../../services/mgmtRepEngine.js");
const {
  renderMgmtRepChartsFromGrid,
} = await import("../../services/mgmtRepChartRenderer.js");
const {
  extractTypedKeyInfoFromGrids,
  invalidateTenantKeyInfoCache,
} = await import("../../services/tenantKeyInfoService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
import {
  CLIENT_SETTINGS_SEARCH_INDEX,
  searchClientSettings,
} from "../../config/clientSettingsSearchIndex.js";
const { getClientSettings, saveClientSettings } = await import("../../services/clientSettingsService.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("Cat46: verbatim bookings & pipeline calculations match management report Section J", () => {
  const tenantKeyInfo = {
    revenue_or_income_mode: "Revenue",
    no_end_date_retainer_months: 18,
    standard_lead_sources: [
      "STN - Stretch (non-proactive)",
      "WEB - Direct to website",
      "SEO - SEO",
    ],
    lead_sources: [
      "STN - Stretch (non-proactive)",
      "WEB - Direct to website",
      "SEO - SEO",
      "RET - Referral (tech partner)",
    ],
    date_adjustment_rules: {
      projectStartDate: "5-day adjust",
      projectEndDate: "5-day adjust",
      retainerDates: "10-day min",
      retainerDur: "Raw date rounding",
      moveCrmDatesIfPast: "Yes - to curr month",
      noEndDateRetainerMonths: 18,
    },
  };

  const confirmedJobs = [
    {
      id: "c-proj-1",
      customer_name: "Ucl Partner",
      job_name: "Site build",
      job_type: "Project",
      lead_source: "web - Direct to website", // case-insensitive match
      date_confirmed: "2026-10-15",
      revenue: 12000,
      direct_costs: 2000,
      start_date: "2026-11-01",
      end_date: "2026-12-31",
      no_end_date: false,
    },
    {
      id: "c-ret-1",
      customer_name: "Retainer Co",
      job_name: "Monthly retainer",
      job_type: "Retainer",
      lead_source: "STN - Stretch (non-proactive)",
      date_confirmed: "2026-11-05",
      revenue: 1500,
      direct_costs: 500,
      start_date: "2026-11-01",
      end_date: "2027-02-28", // 4 months
      no_end_date: false,
    },
    {
      id: "c-ret-open",
      customer_name: "Ongoing Ltd",
      job_name: "Open retainer",
      job_type: "Retainer",
      lead_source: "RET - Referral (tech partner)",
      date_confirmed: "2026-11-20",
      revenue: 1000,
      direct_costs: 0,
      start_date: "2026-12-01",
      end_date: "2050-12-31",
      no_end_date: true,
    },
    {
      id: "c-blank-src",
      customer_name: "Blank Source Client",
      job_name: "Blank source job",
      job_type: "Project",
      lead_source: "",
      date_confirmed: "2026-11-10",
      revenue: 5000,
      direct_costs: 0,
      start_date: "2026-11-15",
      end_date: "2026-12-15",
      no_end_date: false,
    },
    {
      id: "c-short-src",
      customer_name: "Short Source Co",
      job_name: "Short label match",
      job_type: "Project",
      lead_source: "Direct to website", // unambiguous short-label match -> WEB - Direct to website
      date_confirmed: "2026-11-18",
      revenue: 2500,
      direct_costs: 500,
      start_date: "2026-11-18",
      end_date: "2026-12-18",
      no_end_date: false,
    },
    {
      id: "c-unrecognised-src",
      customer_name: "Legacy Source Co",
      job_name: "Unrecognised source job",
      job_type: "Project",
      lead_source: "ZZZ - Removed Legacy Source",
      date_confirmed: "2026-11-22",
      revenue: 1000,
      direct_costs: 0,
      start_date: "2026-11-22",
      end_date: "2026-12-22",
      no_end_date: false,
    },
  ];

  // Pipeline additions are UNWEIGHTED by likelihood and INCLUDE copied_to_confirmed === "Yes"
  const pipelineJobs = [
    {
      id: "p-1",
      customer_name: "Pipe Co",
      job_name: "Deal A",
      job_type: "Project",
      lead_source: "SEO - SEO",
      date_confirmed: "2026-11-03",
      revenue: 9000,
      direct_costs: 1000,
      start_date: "2027-01-01",
      end_date: "2027-03-31",
      likelihood_pct: 0,
      copied_to_confirmed: "Yes",
    },
    {
      id: "p-blank",
      customer_name: "Blank Pipe Co",
      job_name: "Deal Blank",
      job_type: "Project",
      lead_source: "   ",
      date_confirmed: "2026-11-12",
      revenue: 4000,
      direct_costs: 0,
      start_date: "2027-01-01",
      end_date: "2027-02-01",
      likelihood_pct: 0.5,
      copied_to_confirmed: "",
    },
  ];

  const revRes = computeBookingsAndPipelineItemsFromJobs({
    confirmedJobs,
    pipelineJobs,
    tenantKeyInfo,
    asOfDate: "2026-12-01",
  });

  assert.equal(revRes.bookings.items.length, 6);
  assert.equal(revRes.bookings.excludedItems.length, 0);
  assert.equal(revRes.pipeline.items.length, 2);
  assert.equal(revRes.pipeline.excludedItems.length, 0);

  const view12 = buildLeadSourceWindowView({
    items: revRes.bookings.items,
    excludedItems: revRes.bookings.excludedItems,
    configuredSources: revRes.configuredSources,
    endYm: "2026-11",
    periodMonths: 12,
  });

  // Grand total = 12000 + (1500*4 = 6000) + (1000*18 = 18000) + 5000 (blank) + 2500 (short) + 1000 (unrecognised) = 44500
  assert.equal(view12.grandTotal, 44500);
  assert.equal(view12.excludedTotalInWindow, 0);
  assert.equal(view12.excludedJobsInWindow.length, 0);
  assert.equal(view12.activeSources.length, 4);

  // "No lead source captured" sits last after configured sources and receives next palette colour
  const noLeadBucket = view12.activeSources[view12.activeSources.length - 1];
  assert.equal(noLeadBucket.key, NO_LEAD_SOURCE_KEY);
  assert.equal(noLeadBucket.displayLabel, NO_LEAD_SOURCE_LABEL);
  assert.equal(noLeadBucket.total, 6000); // 5000 blank + 1000 unrecognised
  assert.equal(noLeadBucket.jobCount, 2);

  // Colors follow active source order from LEAD_SOURCE_CHART_PALETTE
  assert.equal(view12.activeSources[0].color, LEAD_SOURCE_CHART_PALETTE[0]);
  assert.equal(view12.activeSources[1].color, LEAD_SOURCE_CHART_PALETTE[1]);
  assert.equal(view12.activeSources[2].color, LEAD_SOURCE_CHART_PALETTE[2]);
  assert.equal(view12.activeSources[3].color, LEAD_SOURCE_CHART_PALETTE[3]);

  // Pipe additions unweighted total = 9000 + 4000 (blank) = 13000
  const pipeView1 = buildLeadSourceWindowView({
    items: revRes.pipeline.items,
    excludedItems: revRes.pipeline.excludedItems,
    configuredSources: revRes.configuredSources,
    endYm: "2026-11",
    periodMonths: 1,
  });
  assert.equal(pipeView1.grandTotal, 13000);
  assert.equal(pipeView1.excludedTotalInWindow, 0);
  assert.equal(pipeView1.jobsByMonth["2026-11"].length, 2);
  assert.equal(pipeView1.activeSources.find((s) => s.key === NO_LEAD_SOURCE_KEY)?.total, 4000);

  // Breakdown sum invariant for every month and source
  for (const m of view12.months) {
    const monthJobSum = (view12.jobsByMonth[m.ym] || []).reduce((s, j) => s + j.amount, 0);
    assert.equal(monthJobSum, m.total, `Month ${m.ym} job sum must match bar total`);
    for (const seg of m.segments) {
      const segSum = (view12.jobsByMonthAndSource[`${m.ym}::${seg.sourceKey}`] || []).reduce((s, j) => s + j.amount, 0);
      assert.equal(segSum, seg.value, `Segment ${m.ym}::${seg.sourceKey} sum must match bar segment`);
    }
  }

  // Income mode uses revenue - direct_costs
  const incRes = computeBookingsAndPipelineItemsFromJobs({
    confirmedJobs,
    pipelineJobs,
    tenantKeyInfo: { ...tenantKeyInfo, revenue_or_income_mode: "Income" },
    asOfDate: "2026-12-01",
  });
  const incView = buildLeadSourceWindowView({
    items: incRes.bookings.items,
    excludedItems: incRes.bookings.excludedItems,
    configuredSources: incRes.configuredSources,
    endYm: "2026-11",
    periodMonths: 12,
  });
  // Income = (12000-2000) + ((1500-500)*4) + (1000*18) + 5000 + (2500-500) + 1000 = 40000
  assert.equal(incView.grandTotal, 40000);
});

test("Cat46: MgmtRep Section J includes No lead source captured and matches Pulse window view verbatim (0 Sheets calls)", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ clientName: "MgmtParityCo" });
  fixture.tables.clients[0].grid_storage_retired = true;
  fixture.tables.tenant_key_info[0].standard_lead_sources = [
    "STN - Stretch (non-proactive)",
    "WEB - Direct to website",
  ];
  fixture.tables.tenant_key_info[0].lead_sources = [
    "STN - Stretch (non-proactive)",
    "WEB - Direct to website",
  ];
  const masterKeyInfo = Array.from({ length: 75 }, () => new Array(10).fill(""));
  masterKeyInfo[31][6] = "STN - Stretch (non-proactive)";
  masterKeyInfo[32][6] = "WEB - Direct to website";
  fixture.tables.pulse_master_sync_configs = [
    {
      client_id: fixture.clientId,
      client_name: fixture.clientName,
      master_key_info_grid: masterKeyInfo,
      data_chg_alert_grid: [],
      crm_comp_controls: {},
    },
  ];
  fixture.tables.system_config = [
    {
      key: "template_snapshot::master::MgmtRep",
      value: { values_grid: Array.from({ length: 1800 }, () => []) },
    },
  ];
  const baseConf = fixture.tables.pulse_jobs[0];
  const basePipe = fixture.tables.pulse_jobs[1];
  fixture.tables.pulse_jobs = [
    {
      ...baseConf,
      id: "00000000-0000-4000-8000-000000046001",
      sort_order: 2,
      sheet_row_num: 2,
      customer_name: "Alpha Co",
      job_name: "Confirmed Web",
      lead_source: "WEB - Direct to website",
      date_confirmed: "2026-08-10",
      job_type: "Project",
      revenue: 10000,
      direct_costs: 0,
      start_date: "2026-09-01",
      end_date: "2026-09-30",
      raw_scalars: {},
    },
    {
      ...baseConf,
      id: "00000000-0000-4000-8000-000000046002",
      sort_order: 3,
      sheet_row_num: 3,
      customer_name: "Beta Co",
      job_name: "Confirmed Blank Source",
      lead_source: "",
      date_confirmed: "2026-08-18",
      job_type: "Project",
      revenue: 4000,
      direct_costs: 0,
      start_date: "2026-09-01",
      end_date: "2026-09-30",
      raw_scalars: {},
    },
    {
      ...basePipe,
      id: "00000000-0000-4000-8000-000000046003",
      sort_order: 2,
      sheet_row_num: 2,
      customer_name: "Gamma Prospect",
      job_name: "Pipeline Blank Source",
      lead_source: "   ",
      date_confirmed: "2026-08-20",
      job_type: "Project",
      revenue: 7500,
      direct_costs: 0,
      start_date: "2026-10-01",
      end_date: "2026-10-31",
      likelihood_pct: 0.5,
      copied_to_confirmed: "",
      raw_scalars: {},
    },
  ];

  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  const h = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
  h.rawSheets.__failNext({ method: "*", error: new Error("Sheets must not be called") });

  const mgmtRes = await computeNativeMgmtRepForClient({
    sheets: null,
    clientName: fixture.clientName,
    clientId: fixture.clientId,
    clientSheetId: fixture.clientSheetId,
    masterSheetId: fixture.masterSheetId,
    reportMonthKey: "2026-08",
    persistToSupabase: false,
    forceMode: "relational",
  });
  const grid = mgmtRes.mgmtGrid;

  const confJobs = fixture.tables.pulse_jobs.filter((j) => String(j.tab_type || "").toLowerCase() === "confirmed");
  const pipeJobs = fixture.tables.pulse_jobs.filter((j) => String(j.tab_type || "").toLowerCase() === "pipeline");
  const pulseRes = computeBookingsAndPipelineItemsFromJobs({
    confirmedJobs: confJobs,
    pipelineJobs: pipeJobs,
    tenantKeyInfo: fixture.tables.tenant_key_info[0],
    asOfDate: "2026-09-01",
  });
  const pulseBookings12 = buildLeadSourceWindowView({
    items: pulseRes.bookings.items,
    excludedItems: pulseRes.bookings.excludedItems,
    configuredSources: pulseRes.configuredSources,
    endYm: "2026-08",
    periodMonths: 12,
  });
  const pulsePipeline12 = buildLeadSourceWindowView({
    items: pulseRes.pipeline.items,
    excludedItems: pulseRes.pipeline.excludedItems,
    configuredSources: pulseRes.configuredSources,
    endYm: "2026-08",
    periodMonths: 12,
  });

  const parseGbp = (v) => Number(String(v || "").replace(/[^0-9.-]/g, "")) || 0;
  // Bookings 12m filtered table rows (1964..2004, 0-based 1963..2003), TOTAL at row 2005 (idx 2004)
  const mgmtBookingsRows = [];
  for (let r = 1963; r < 2004; r++) {
    const lbl = String(grid[r]?.[0] || "").trim();
    if (lbl) mgmtBookingsRows.push({ lbl, tot: parseGbp(grid[r]?.[13]) });
  }
  assert.deepEqual(
    mgmtBookingsRows.map((x) => x.lbl),
    pulseBookings12.activeSources.map((s) => s.shortLabel)
  );
  assert.ok(mgmtBookingsRows.some((x) => x.lbl === NO_LEAD_SOURCE_LABEL && x.tot === 4000));
  assert.equal(parseGbp(grid[2004]?.[13]), pulseBookings12.grandTotal);
  assert.equal(parseGbp(grid[951]?.[1]), pulseBookings12.grandTotal); // Slide summary [Bookings12]

  // Pipeline 12m filtered table rows (2270..2310, 0-based 2269..2309), TOTAL at row 2311 (idx 2310)
  const mgmtPipeRows = [];
  for (let r = 2269; r < 2310; r++) {
    const lbl = String(grid[r]?.[0] || "").trim();
    if (lbl) mgmtPipeRows.push({ lbl, tot: parseGbp(grid[r]?.[13]) });
  }
  assert.deepEqual(
    mgmtPipeRows.map((x) => x.lbl),
    pulsePipeline12.activeSources.map((s) => s.shortLabel)
  );
  assert.ok(mgmtPipeRows.some((x) => x.lbl === NO_LEAD_SOURCE_LABEL && x.tot === 7500));
  assert.equal(parseGbp(grid[2310]?.[13]), pulsePipeline12.grandTotal);
  assert.equal(parseGbp(grid[1078]?.[1]), pulsePipeline12.grandTotal); // Slide summary [Pipeline12]

  // Rendered Management Report SVGs include "No lead source captured"
  const charts = renderMgmtRepChartsFromGrid(grid);
  const bkChart = charts.find((c) => c.id === "bookings_by_source");
  const plChart = charts.find((c) => c.id === "pipeline_by_source");
  assert.ok(bkChart?.svg.includes("No lead source captured"));
  assert.ok(plChart?.svg.includes("No lead source captured"));
});

test("Cat46: label normalisation, 6-char stripping, and end-month window helper", () => {
  assert.equal(getShortLeadSourceLabel("STN - Stretch (non-proactive)"), "Stretch (non-proactive)");
  assert.equal(getShortLeadSourceLabel("Direct"), "Direct");
  assert.equal(normalizeLeadSourceLabel("Ucl And Nhs Partnership"), "UCL and NHS Partnership");
  assert.equal(normalizeLeadSourceLabel("Natasha'S Foundation"), "Natasha's Foundation");

  const months = buildAvailableEndMonths({
    items: [{ monthYm: "2025-06" }],
    defaultEndYm: "2026-11",
    currentYm: "2026-12",
  });
  assert.equal(months[0].ym, "2026-12");
  assert.equal(months[0].isCurrentMonth, true);
  assert.equal(months[1].ym, "2026-11");
  assert.equal(months[months.length - 1].ym, "2025-06");

  const sources = resolveConfiguredLeadSources({
    standard_lead_sources: ["STN - Stretch", "WEB - Web"],
    lead_sources: ["STN - Stretch", "WEB - Web", "RET - Tech"],
  });
  assert.deepEqual(sources, ["STN - Stretch", "WEB - Web", "RET - Tech"]);
});

test("Cat46: admin-only setting persistence & security boundaries", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture({ clientName: "SecurityTestCo" });
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  const { supabase } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });

  // 1. extractTypedKeyInfoFromGrids preserves existing DB-only showLeadSourceAnalysis flag
  const preserved = extractTypedKeyInfoFromGrids({
    clientKeyInfoGrid: [["", "SecurityTestCo"]],
    existingTenantKeyInfo: {
      portal_feature_flags: {
        showBudget: "Yes",
        showLeadSourceAnalysis: "Yes",
      },
    },
  });
  assert.equal(preserved.portal_feature_flags.showLeadSourceAnalysis, "Yes");

  const defaulted = extractTypedKeyInfoFromGrids({
    clientKeyInfoGrid: [["", "SecurityTestCo"]],
    existingTenantKeyInfo: { portal_feature_flags: { showBudget: "Yes" } },
  });
  assert.equal(defaulted.portal_feature_flags.showLeadSourceAnalysis, "No");

  // 2. Attempting to pass showLeadSourceAnalysis inside settings.main MUST NOT turn it on
  await saveClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    deferMasterRecompute: true,
    settings: {
      main: {
        showLeadSourceAnalysis: "Yes",
      },
    },
  });
  const { data: afterMainSave } = await supabase
    .from("tenant_key_info")
    .select("portal_feature_flags")
    .eq("client_id", fixture.clientId)
    .single();
  assert.notEqual(afterMainSave.portal_feature_flags.showLeadSourceAnalysis, "Yes");

  // 3. Passing settings.pulse without showLeadSourceAnalysis preserves it as "No"
  await saveClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    deferMasterRecompute: true,
    settings: {
      pulse: {
        showStaffCostsRatio: "Yes",
        showCashMenu: "No",
        showBudget: "Yes",
        showCashflowChart: "Yes",
        showLast12MonthsChart: "Yes",
        showTrendlines: "Yes",
      },
    },
  });
  const { data: afterPartialPulseSave } = await supabase
    .from("tenant_key_info")
    .select("portal_feature_flags")
    .eq("client_id", fixture.clientId)
    .single();
  assert.notEqual(afterPartialPulseSave.portal_feature_flags.showLeadSourceAnalysis, "Yes");
  assert.equal(afterPartialPulseSave.portal_feature_flags.showCashMenu, "No");
  const readBackBeforeEnable = await getClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    bypassCache: true,
  });
  assert.equal(readBackBeforeEnable.pulse.showLeadSourceAnalysis, "No");

  // 4. Passing showLeadSourceAnalysis inside admin-only settings.pulse persists it and reads back cleanly
  await saveClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    deferMasterRecompute: true,
    settings: {
      pulse: {
        showLeadSourceAnalysis: "Yes",
      },
    },
  });
  const { data: afterPulseSave } = await supabase
    .from("tenant_key_info")
    .select("portal_feature_flags")
    .eq("client_id", fixture.clientId)
    .single();
  assert.equal(afterPulseSave.portal_feature_flags.showLeadSourceAnalysis, "Yes");
  assert.equal(afterPulseSave.portal_feature_flags.showCashMenu, "No");

  const readBack = await getClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    bypassCache: true,
  });
  assert.equal(readBack.pulse.showLeadSourceAnalysis, "Yes");
  assert.equal(readBack.main.showLeadSourceAnalysis, undefined);

  // 5. API client-settings strips main and pulse on GET and POST for non-admins
  const clientSettingsApiSrc = fs.readFileSync(path.join(ROOT, "pages/api/client-settings.js"), "utf8");
  assert.match(clientSettingsApiSrc, /delete\s+safeSettings\.main\b/);
  assert.match(clientSettingsApiSrc, /delete\s+safeSettings\.pulse\b/);
  assert.match(clientSettingsApiSrc, /delete\s+settings\.main\b/);
  assert.match(clientSettingsApiSrc, /delete\s+settings\.pulse\b/);

  // 6. Search index places showLeadSourceAnalysis in pulse and marks all pulse entries adminOnly
  const pulseIndexItems = CLIENT_SETTINGS_SEARCH_INDEX.filter((item) => item.section === "pulse");
  assert.ok(pulseIndexItems.length >= 7);
  assert.ok(pulseIndexItems.every((item) => item.adminOnly === true));
  assert.equal(
    CLIENT_SETTINGS_SEARCH_INDEX.some((item) => item.id === "setting-main-showLeadSourceAnalysis"),
    false
  );
  assert.equal(
    searchClientSettings("lead source", { isAdmin: false }).some((item) => item.section === "pulse"),
    false
  );
  assert.equal(searchClientSettings("bookings pipeline analysis", { isAdmin: false }).length, 0);
  assert.equal(searchClientSettings("cash menu", { isAdmin: false }).length, 0);
  const adminMatches = searchClientSettings("lead source", { isAdmin: true });
  assert.ok(
    adminMatches.some(
      (item) => item.id === "setting-pulse-showLeadSourceAnalysis" && item.section === "pulse"
    )
  );

  // 7. ClientSettingsView marks pulse section adminOnly and renders toggle inside pulse section
  const clientSettingsViewSrc = readModuleFamilySource(ROOT, "components/ClientSettingsView.jsx");
  assert.match(clientSettingsViewSrc, /\{\s*id:\s*"pulse",\s*label:\s*"Pulse portal",[^}]*adminOnly:\s*true\s*\}/);
  assert.match(clientSettingsViewSrc, /effectiveIsAdmin\s*&&\s*activeSection\s*===\s*"pulse"/);
  assert.match(clientSettingsViewSrc, /setting-pulse-showLeadSourceAnalysis/);
  assert.doesNotMatch(clientSettingsViewSrc, /setting-main-showLeadSourceAnalysis/);

  // 8. Portal API gates on enabled
  const portalEndpointSrc = fs.readFileSync(path.join(ROOT, "pages/api/portal/lead-source-analysis.js"), "utf8");
  assert.match(portalEndpointSrc, /resolveLiveSessionUser/);
  assert.match(portalEndpointSrc, /assertTrustedOrigin/);
  assert.match(portalEndpointSrc, /resolveAuthorizedApiTenant|verifyUserAuthorizedForSheet/);
  assert.match(portalEndpointSrc, /assertClientPortalLive/);
  assert.match(portalEndpointSrc, /res\.status\(403\)/);
  assert.match(portalEndpointSrc, /schemaVersion === 2/);
});

test("Cat46: 3D pie layout computes angled extrusion and guarantees zero overlapping callouts on dense 15-source dataset", () => {
  const denseItems = [
    { key: "k1", label: "Stretch (non-proactive)", value: 80888, color: LEAD_SOURCE_CHART_PALETTE[0] },
    { key: "k2", label: "Stretch (proactive)", value: 1393, color: LEAD_SOURCE_CHART_PALETTE[1] },
    { key: "k3", label: "Referral (client)", value: 65000, color: LEAD_SOURCE_CHART_PALETTE[2] },
    { key: "k4", label: "Referral (other)", value: 73125, color: LEAD_SOURCE_CHART_PALETTE[3] },
    { key: "k5", label: "Partnership", value: 20500, color: LEAD_SOURCE_CHART_PALETTE[4] },
    { key: "k6", label: "Event (IRL)", value: 43236, color: LEAD_SOURCE_CHART_PALETTE[5] },
    { key: "k7", label: "Direct to website", value: 25400, color: LEAD_SOURCE_CHART_PALETTE[6] },
    { key: "k8", label: "Word of mouth / reputation", value: 3610, color: LEAD_SOURCE_CHART_PALETTE[7] },
    { key: "k9", label: "GEO / AI", value: 63850, color: LEAD_SOURCE_CHART_PALETTE[8] },
    { key: "k10", label: "Referral (tech partner)", value: 51750, color: LEAD_SOURCE_CHART_PALETTE[9] },
    { key: "k11", label: "Referral (consultant)", value: 1875, color: LEAD_SOURCE_CHART_PALETTE[10] },
    { key: "k12", label: "Website form", value: 40419, color: LEAD_SOURCE_CHART_PALETTE[11] },
    { key: "k13", label: "Back-link", value: 103152, color: LEAD_SOURCE_CHART_PALETTE[12] },
    { key: "k14", label: "Merger", value: 59634, color: LEAD_SOURCE_CHART_PALETTE[13] },
    { key: NO_LEAD_SOURCE_KEY, label: NO_LEAD_SOURCE_LABEL, value: 62850, color: LEAD_SOURCE_CHART_PALETTE[14] },
  ];
  const total = denseItems.reduce((sum, it) => sum + it.value, 0);
  const layout = computePie3DLayout({ pieItems: denseItems, grandTotal: total });

  assert.ok(layout.rx > layout.ry, "3D pie must be tilted/elliptical (rx > ry)");
  assert.ok(layout.depth > 0, "3D pie must have positive extrusion depth");
  assert.ok(
    layout.slices.some((s) => Array.isArray(s.sidePaths) && s.sidePaths.length > 0),
    "Front-facing slices must emit 3D side extrusion wall paths"
  );

  // Full 3D pie geometry must fit vertically within viewBox
  assert.ok(layout.cy - layout.ry >= layout.vbY);
  assert.ok(layout.cy + layout.ry + layout.depth <= layout.vbY + layout.vbHeight);

  // Zero overlapping or clipped callout labels on both sides
  for (const side of [layout.leftCallouts, layout.rightCallouts]) {
    assert.ok(side.length > 0);
    for (let i = 0; i < side.length; i++) {
      const cur = side[i];
      assert.ok(cur.targetY - cur.topExtent >= layout.vbY, `Callout "${cur.label}" top must fit within viewBox`);
      assert.ok(cur.targetY + cur.bottomExtent <= layout.vbY + layout.vbHeight, `Callout "${cur.label}" bottom must fit within viewBox`);
      if (i > 0) {
        const prev = side[i - 1];
        const gap = (cur.targetY - cur.topExtent) - (prev.targetY + prev.bottomExtent);
        assert.ok(gap >= 4, `Callout "${cur.label}" overlaps "${prev.label}" (gap=${gap.toFixed(2)})`);
      }
    }
  }
});

test("Cat46: LeadSourceAnalysisView obeys Rule 13 (zero spreadsheet awareness), Rule 11, and matches portal header standards", () => {
  const viewSrc = fs.readFileSync(path.join(ROOT, "components/portal/LeadSourceAnalysisView.jsx"), "utf8");
  const forbiddenTerms = [
    /\bKeyInfo\b/i,
    /\bConfCalcs\b/i,
    /\bPipeCalcs\b/i,
    /\bMgmtRep\b/i,
    /\bspreadsheet\b/i,
    /\bsheet_row_num\b/i,
    /\bIMPORTRANGE\b/i,
  ];
  for (const rx of forbiddenTerms) {
    assert.equal(rx.test(viewSrc), false, `LeadSourceAnalysisView.jsx must not expose internal spreadsheet term ${rx}`);
  }
  assert.equal(viewSrc.includes("leadSourceAnalysisService"), false, "Client view must not import server service");
  assert.equal(viewSrc.includes("View excluded jobs"), false, "Excluded jobs banner must not be rendered");
  assert.equal(viewSrc.includes("basis"), false, "Subtitle line must not be rendered");
  assert.match(viewSrc, /className="refresh-btn no-click-spinner"/, "Must use standard portal circular refresh icon button");
  assert.match(viewSrc, /title="Download CSV"/, "Must use standard portal circular CSV icon button");
});
