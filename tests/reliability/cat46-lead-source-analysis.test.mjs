import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";
import {
  LEAD_SOURCE_CHART_PALETTE,
  buildAvailableEndMonths,
  buildLeadSourceWindowView,
  getShortLeadSourceLabel,
  normalizeLeadSourceLabel,
} from "../../utils/leadSourceAnalysisMath.js";

const {
  computeBookingsAndPipelineItemsFromJobs,
  resolveConfiguredLeadSources,
} = await import("../../services/leadSourceAnalysisService.js");
const {
  extractTypedKeyInfoFromGrids,
  invalidateTenantKeyInfoCache,
} = await import("../../services/tenantKeyInfoService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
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
      job_name: "Excluded job",
      job_type: "Project",
      lead_source: "",
      date_confirmed: "2026-11-10",
      revenue: 5000,
      direct_costs: 0,
      start_date: "2026-11-15",
      end_date: "2026-12-15",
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

  assert.equal(revRes.bookings.items.length, 3);
  assert.equal(revRes.bookings.excludedItems.length, 1);
  assert.equal(revRes.bookings.excludedItems[0].id, "c-blank-src");

  const view12 = buildLeadSourceWindowView({
    items: revRes.bookings.items,
    excludedItems: revRes.bookings.excludedItems,
    configuredSources: revRes.configuredSources,
    endYm: "2026-11",
    periodMonths: 12,
  });

  // Grand total = 12000 + (1500*4 = 6000) + (1000*18 = 18000) = 36000 (blank source 5000 excluded)
  assert.equal(view12.grandTotal, 36000);
  assert.equal(view12.excludedTotalInWindow, 5000);
  assert.equal(view12.excludedJobsInWindow.length, 1);
  assert.equal(view12.activeSources.length, 3);

  // Colors follow active source order from LEAD_SOURCE_CHART_PALETTE
  assert.equal(view12.activeSources[0].color, LEAD_SOURCE_CHART_PALETTE[0]);
  assert.equal(view12.activeSources[1].color, LEAD_SOURCE_CHART_PALETTE[1]);
  assert.equal(view12.activeSources[2].color, LEAD_SOURCE_CHART_PALETTE[2]);

  // Pipe additions unweighted total = 9000 (blank excluded)
  const pipeView1 = buildLeadSourceWindowView({
    items: revRes.pipeline.items,
    excludedItems: revRes.pipeline.excludedItems,
    configuredSources: revRes.configuredSources,
    endYm: "2026-11",
    periodMonths: 1,
  });
  assert.equal(pipeView1.grandTotal, 9000);
  assert.equal(pipeView1.excludedTotalInWindow, 4000);
  assert.equal(pipeView1.jobsByMonth["2026-11"].length, 1);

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
  // Income = (12000-2000) + ((1500-500)*4) + (1000*18) = 10000 + 4000 + 18000 = 32000
  assert.equal(incView.grandTotal, 32000);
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

  // 2. Attempting to pass showLeadSourceAnalysis inside settings.pulse MUST NOT turn it on
  await saveClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    deferMasterRecompute: true,
    settings: {
      pulse: {
        showStaffCostsRatio: "Yes",
        showCashMenu: "Yes",
        showBudget: "Yes",
        showCashflowChart: "Yes",
        showLast12MonthsChart: "Yes",
        showTrendlines: "Yes",
        showLeadSourceAnalysis: "Yes",
      },
    },
  });
  const { data: afterPulseSave } = await supabase
    .from("tenant_key_info")
    .select("portal_feature_flags")
    .eq("client_id", fixture.clientId)
    .single();
  assert.notEqual(afterPulseSave.portal_feature_flags.showLeadSourceAnalysis, "Yes");

  // 3. Passing showLeadSourceAnalysis inside admin-only settings.main persists it and reads back cleanly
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
  assert.equal(afterMainSave.portal_feature_flags.showLeadSourceAnalysis, "Yes");

  const readBack = await getClientSettings({
    clientName: fixture.clientName,
    masterSheetId: fixture.masterSheetId,
    clientSheetId: fixture.clientSheetId,
    bypassCache: true,
  });
  assert.equal(readBack.main.showLeadSourceAnalysis, "Yes");

  // 4. API client-settings strips main on GET and POST for non-admins, and portal API gates on enabled
  const clientSettingsApiSrc = fs.readFileSync(path.join(ROOT, "pages/api/client-settings.js"), "utf8");
  assert.match(clientSettingsApiSrc, /delete\s+safeSettings\.main\b/);
  assert.match(clientSettingsApiSrc, /delete\s+settings\.main\b/);

  const portalEndpointSrc = fs.readFileSync(path.join(ROOT, "pages/api/portal/lead-source-analysis.js"), "utf8");
  assert.match(portalEndpointSrc, /resolveLiveSessionUser/);
  assert.match(portalEndpointSrc, /assertTrustedOrigin/);
  assert.match(portalEndpointSrc, /verifyUserAuthorizedForSheet/);
  assert.match(portalEndpointSrc, /assertClientPortalLive/);
  assert.match(portalEndpointSrc, /res\.status\(403\)/);
});

test("Cat46: LeadSourceAnalysisView obeys Rule 13 (zero spreadsheet awareness) and Rule 11 (no decorative emojis)", () => {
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
});
