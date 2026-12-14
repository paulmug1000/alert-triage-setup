import "./helpers/offline-harness.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInMemorySupabase } from "./helpers/in-memory-supabase.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function readRel(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

const {
  NO_LEAD_SOURCE_KEY,
  NO_PRODUCT_LINE_KEY,
  buildPipelineTrendsWindowView,
  computePipelineWeekMovement,
  normalizeProductLineLabel,
} = await import("../../utils/leadSourceAnalysisMath.js");

const {
  computeOpenPipelineSnapshotFromJobs,
  captureClientWeeklyPipelineSnapshot,
  runWeeklyPipelineSnapshotSweep,
  loadClientPipelineTrendsPayload,
  evaluateWeeklySnapshotDue,
  getLondonDateTimeParts,
  resolveIsoMondayYmd,
} = await import("../../services/pipelineSnapshotsService.js");

const {
  invalidatePipelineSnapshotsSchemaStatusCache,
} = await import("../../services/pipelineSnapshotsSchemaStatus.js");

describe("Cat100 — Weekly Open Pipeline Snapshots & Trends", () => {
  it("computeOpenPipelineSnapshotFromJobs values Projects, fixed Retainers, and ongoing Retainers in Revenue and Income modes while excluding 0% and copied deals", () => {
    const baseJobs = [
      {
        id: "j-proj-1",
        tab_type: "pipeline",
        customer_name: "Acme Ltd",
        job_name: "Brand Refresh",
        project_code: "ACME-01",
        job_type: "Project",
        product_line: "PL1 - Brand Strategy",
        lead_source: "STN - Referral (client)",
        revenue: 20000,
        direct_costs: 4000,
        start_date: "2026-04-01",
        end_date: "2026-06-30",
        no_end_date: false,
        likelihood_pct: 0.5,
        copied_to_confirmed: "",
      },
      {
        id: "j-ret-fixed",
        tab_type: "pipeline",
        customer_name: "Beta Co",
        job_name: "SEO Retainer",
        project_code: "BETA-02",
        job_type: "Retainer",
        product_line: "PL2 - Digital Growth",
        lead_source: "STN - Website form",
        revenue: 2000,
        direct_costs: 500,
        start_date: "2026-04-01",
        end_date: "2026-09-30",
        no_end_date: false,
        likelihood_pct: 0.75,
        copied_to_confirmed: "",
      },
      {
        id: "j-ret-ongoing",
        tab_type: "pipeline",
        customer_name: "Gamma Plc",
        job_name: "Ongoing Advisory",
        project_code: "GAM-03",
        job_type: "Retainer",
        product_line: "PL1 - Brand Strategy",
        lead_source: "STN - Event (IRL)",
        revenue: 1000,
        direct_costs: 0,
        start_date: "2026-04-01",
        end_date: "2050-12-31",
        no_end_date: true,
        likelihood_pct: 0.25,
        copied_to_confirmed: "",
      },
      {
        id: "j-lost-zero",
        tab_type: "pipeline",
        customer_name: "Lost Deal",
        job_name: "Dead Opp",
        job_type: "Project",
        revenue: 50000,
        direct_costs: 0,
        start_date: "2026-04-01",
        end_date: "2026-04-30",
        likelihood_pct: 0,
        copied_to_confirmed: "",
      },
      {
        id: "j-copied",
        tab_type: "pipeline",
        customer_name: "Won Already",
        job_name: "Copied Opp",
        job_type: "Project",
        revenue: 30000,
        direct_costs: 0,
        start_date: "2026-04-01",
        end_date: "2026-04-30",
        likelihood_pct: 1,
        copied_to_confirmed: "Yes",
      },
    ];

    const revRes = computeOpenPipelineSnapshotFromJobs({
      pipelineJobs: baseJobs,
      tenantKeyInfo: {
        revenue_or_income_mode: "Revenue",
        no_end_date_retainer_months: 12,
      },
      asOfDate: "2026-03-16",
    });

    assert.equal(revRes.summary.dealCount, 3);
    assert.equal(revRes.summary.projectCount, 1);
    assert.equal(revRes.summary.retainerCount, 2);
    // Project: 20,000 unw / 10,000 w
    // Fixed Retainer (6m): 12,000 unw / 9,000 w
    // Ongoing Retainer (12m): 12,000 unw / 3,000 w
    assert.equal(revRes.summary.unweightedRevenue, 44000);
    assert.equal(revRes.summary.weightedRevenue, 22000);
    // Income: (20k-4k)=16k*0.5=8k; (2k-500)*6=9k*0.75=6.75k; 1k*12=12k*0.25=3k
    assert.equal(revRes.summary.unweightedIncome, 37000);
    assert.equal(revRes.summary.weightedIncome, 17750);
    assert.equal(revRes.summary.retainerMonthlyUnweightedRevenue, 3000);
    assert.equal(revRes.summary.retainerMonthlyWeightedRevenue, 1750);
  });

  it("evaluateWeeklySnapshotDue honors Monday 02:00-04:00 UK schedule and initial seed rules", () => {
    assert.equal(resolveIsoMondayYmd("2026-12-14"), "2026-12-14"); // Monday
    assert.equal(resolveIsoMondayYmd("2026-12-13"), "2026-12-07"); // Sunday belongs to prior ISO week

    const seed = evaluateWeeklySnapshotDue({
      londonParts: { ymd: "2026-12-13", hour: 22 },
      lastCapturedWeekStart: "",
    });
    assert.equal(seed.due, true);
    assert.equal(seed.captureSource, "initial_seed");
    assert.equal(seed.currentWeekMondayYmd, "2026-12-07");

    const before2am = evaluateWeeklySnapshotDue({
      londonParts: { ymd: "2026-12-14", hour: 1 },
      lastCapturedWeekStart: "2026-12-07",
    });
    assert.equal(before2am.due, false);
    assert.equal(before2am.reason, "before_monday_2am");

    const at2am = evaluateWeeklySnapshotDue({
      londonParts: { ymd: "2026-12-14", hour: 2 },
      lastCapturedWeekStart: "2026-12-07",
    });
    assert.equal(at2am.due, true);
    assert.equal(at2am.captureSource, "weekly_cron");
    assert.equal(at2am.currentWeekMondayYmd, "2026-12-14");

    const alreadyDone = evaluateWeeklySnapshotDue({
      londonParts: { ymd: "2026-12-14", hour: 3 },
      lastCapturedWeekStart: "2026-12-14",
    });
    assert.equal(alreadyDone.due, false);

    const parts = getLondonDateTimeParts(new Date("2026-12-14T02:15:00Z"));
    assert.equal(parts.ymd, "2026-12-14");
    assert.equal(parts.hour, 2);
  });

  it("captureClientWeeklyPipelineSnapshot & runWeeklyPipelineSnapshotSweep persist idempotently against strictSchema in-memory Supabase", async () => {
    invalidatePipelineSnapshotsSchemaStatusCache();
    const clientId = "11111111-1111-4111-8111-111111111111";
    const archivedId = "22222222-2222-4222-8222-222222222222";
    const sb = createInMemorySupabase(
      {
        clients: [
          { id: clientId, client_name: "Alpha Co", client_sheet_id: "sheet-alpha", status: "live", metadata: {} },
          { id: archivedId, client_name: "Old Co", client_sheet_id: "sheet-old", status: "archived", metadata: {} },
        ],
        tenant_key_info: [
          {
            client_id: clientId,
            client_name: "Alpha Co",
            normalized_key: "alpha_co",
            fy_start_date: "2026-04-01",
            fy_count: 3,
            revenue_or_income_mode: "Revenue",
            no_end_date_retainer_months: 18,
            product_lines: ["PL1 - Advisory", "PL2 - Delivery"],
            standard_lead_sources: ["STN - Referral (client)"],
          },
        ],
        pulse_jobs: [
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
            client_id: clientId,
            client_name: "Alpha Co",
            tab_type: "pipeline",
            sheet_row_num: 2,
            customer_name: "Client One",
            job_name: "Project A",
            project_code: "P-A",
            job_type: "Project",
            product_line: "PL1 - Advisory",
            lead_source: "STN - Referral (client)",
            revenue: 10000,
            direct_costs: 2000,
            start_date: "2026-05-01",
            end_date: "2026-06-30",
            no_end_date: false,
            likelihood_pct: 0.6,
            copied_to_confirmed: "",
          },
        ],
        pulse_nb_to_find: [
          { client_id: clientId, client_name: "Alpha Co", use_targets: "Yes", use_budget_for_targets: "Yes" },
        ],
        pulse_metric_series: [
          { id: "m1", client_id: clientId, scenario_id: "base", statement_scope: "dashboard", metric_key: "R5", product_line_key: "", period_ym: "2026-05", numeric_value: 6000 },
          { id: "m2", client_id: clientId, scenario_id: "base", statement_scope: "dashboard", metric_key: "R6", product_line_key: "", period_ym: "2026-05", numeric_value: 14000 },
        ],
      },
      { strictSchema: true }
    );

    const sweep1 = await runWeeklyPipelineSnapshotSweep({
      supabase: sb,
      weekStartDate: "2026-12-07",
      captureSource: "weekly_cron",
    });
    assert.equal(sweep1.success, true);
    assert.equal(sweep1.clientsChecked, 1);
    assert.equal(sweep1.snapshotsCaptured, 1);
    assert.equal(sweep1.skippedExisting, 0);

    // Second sweep for same week skips existing cleanly (idempotent)
    const sweep2 = await runWeeklyPipelineSnapshotSweep({
      supabase: sb,
      weekStartDate: "2026-12-07",
      captureSource: "weekly_cron",
    });
    assert.equal(sweep2.snapshotsCaptured, 0);
    assert.equal(sweep2.skippedExisting, 1);

    // Explicit re-capture updates in place without duplicating snapshot headers or items
    const recRes = await captureClientWeeklyPipelineSnapshot({
      supabase: sb,
      clientId,
      clientName: "Alpha Co",
      weekStartDate: "2026-12-07",
      captureSource: "manual",
    });
    assert.equal(recRes.captured, true);
    const { data: snaps } = await sb.from("pulse_pipeline_snapshots").select("*").eq("client_id", clientId);
    const { data: items } = await sb.from("pulse_pipeline_snapshot_items").select("*").eq("client_id", clientId);
    assert.equal(snaps.length, 1);
    assert.equal(items.length, 1);
    assert.equal(snaps[0].weighted_revenue, 6000);
    assert.equal(snaps[0].unweighted_revenue, 10000);
    assert.equal(snaps[0].nb_to_find_fy_remaining, 14000);

    const payload = await loadClientPipelineTrendsPayload({
      supabase: sb,
      sbCtx: { clientId, clientName: "Alpha Co" },
      confirmedJobs: [],
      pipelineJobs: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
          tab_type: "pipeline",
          customer_name: "Client One",
          job_name: "Project A",
          project_code: "P-A",
          job_type: "Project",
          product_line: "PL1 - Advisory",
          lead_source: "STN - Referral (client)",
          revenue: 10000,
          direct_costs: 2000,
          start_date: "2026-05-01",
          end_date: "2026-06-30",
          no_end_date: false,
          likelihood_pct: 0.8,
          copied_to_confirmed: "",
        },
      ],
      tenantKeyInfo: {
        fy_start_date: "2026-04-01",
        fy_count: 3,
        revenue_or_income_mode: "Revenue",
        product_lines: ["PL1 - Advisory", "PL2 - Delivery"],
        standard_lead_sources: ["STN - Referral (client)"],
      },
      nowDate: new Date("2026-12-10T10:00:00Z"),
    });

    assert.equal(payload.hasStoredSnapshots, true);
    assert.equal(payload.hasProductLines, true);
    assert.equal(payload.points.length, 2); // 2026-12-07 + live Current
    assert.equal(payload.points[0].weightedTotal, 6000);
    assert.equal(payload.points[1].isLiveCurrent, true);
    assert.equal(payload.points[1].weightedTotal, 8000);
    assert.equal(payload.nbToFindCoverage.hasNbToFind, true);
    assert.equal(payload.nbToFindCoverage.nbToFindFyRemaining, 14000);
    assert.equal(payload.nbToFindCoverage.coveredPct, 30);
  });

  it("buildPipelineTrendsWindowView cross-filters by product line & lead source and computePipelineWeekMovement reconciles Won, Lost, Added, and Adjusted deals", () => {
    assert.equal(normalizeProductLineLabel("PL1 - Brand & PR"), "Brand & PR");

    const week1Items = [
      {
        id: "1",
        jobId: "j1",
        dealFingerprint: "id:j1",
        customerName: "Won Client",
        jobName: "Deal 1",
        projectCode: "W-1",
        jobType: "Project",
        isRetainer: false,
        likelihoodPct: 0.5,
        unweightedAmount: 10000,
        weightedAmount: 5000,
        productLineKey: "pl1",
        productLineLabel: "Advisory",
        leadSourceKey: "ref",
        leadSourceLabel: "Referral",
      },
      {
        id: "2",
        jobId: "j2",
        dealFingerprint: "id:j2",
        customerName: "Lost Client",
        jobName: "Deal 2",
        projectCode: "L-2",
        jobType: "Project",
        isRetainer: false,
        likelihoodPct: 0.4,
        unweightedAmount: 10000,
        weightedAmount: 4000,
        productLineKey: "pl2",
        productLineLabel: "Delivery",
        leadSourceKey: "web",
        leadSourceLabel: "Website",
      },
      {
        id: "3",
        jobId: "j3",
        dealFingerprint: "id:j3",
        customerName: "Adjusted Client",
        jobName: "Deal 3",
        projectCode: "A-3",
        jobType: "Retainer",
        isRetainer: true,
        likelihoodPct: 0.5,
        unweightedAmount: 12000,
        weightedAmount: 6000,
        monthlyAmount: 1000,
        productLineKey: "pl1",
        productLineLabel: "Advisory",
        leadSourceKey: "web",
        leadSourceLabel: "Website",
      },
    ];

    const week2Items = [
      {
        id: "3",
        jobId: "j3",
        dealFingerprint: "id:j3",
        customerName: "Adjusted Client",
        jobName: "Deal 3",
        projectCode: "A-3",
        jobType: "Retainer",
        isRetainer: true,
        likelihoodPct: 0.75,
        unweightedAmount: 12000,
        weightedAmount: 9000,
        monthlyAmount: 1000,
        productLineKey: "pl1",
        productLineLabel: "Advisory",
        leadSourceKey: "web",
        leadSourceLabel: "Website",
      },
      {
        id: "4",
        jobId: "j4",
        dealFingerprint: "id:j4",
        customerName: "New Client",
        jobName: "Deal 4",
        projectCode: "N-4",
        jobType: "Project",
        isRetainer: false,
        likelihoodPct: 0.5,
        unweightedAmount: 8000,
        weightedAmount: 4000,
        productLineKey: "pl1",
        productLineLabel: "Advisory",
        leadSourceKey: NO_LEAD_SOURCE_KEY,
        leadSourceLabel: "No lead source captured",
      },
    ];

    const pipelineTrends = {
      hasProductLines: true,
      configuredProductLines: [
        { key: "pl1", displayLabel: "Advisory" },
        { key: "pl2", displayLabel: "Delivery" },
      ],
      hasStoredSnapshots: true,
      points: [
        { pointKey: "2026-12-07", weekStartDate: "2026-12-07", label: "7 Dec 2026", shortLabel: "7 Dec", items: week1Items },
        { pointKey: "current", weekStartDate: "2026-12-14", isLiveCurrent: true, label: "Current", shortLabel: "Current", items: week2Items },
      ],
      confirmedDealMatchers: {
        jobIds: ["j1"],
        projectCodes: ["w-1"],
        customerJobKeys: ["won client::deal 1"],
      },
    };

    // Unfiltered movement reconciliation:
    // Week 1 weighted = 5k + 4k + 6k = 15k; Week 2 weighted = 9k + 4k = 13k -> net -2k
    const fullView = buildPipelineTrendsWindowView({
      pipelineTrends,
      breakdown: "productLine",
      weighting: "weighted",
      weeksWindow: 26,
    });
    assert.equal(fullView.points[0].weightedTotal, 15000);
    assert.equal(fullView.points[1].weightedTotal, 13000);
    assert.equal(fullView.vsLastWeek.weightedDelta, -2000);
    assert.equal(fullView.topLeadSource?.key, "web");
    assert.equal(fullView.topLeadSource?.value, 9000);
    assert.equal(fullView.topLeadSource?.dealCount, 1);

    const mov = computePipelineWeekMovement({
      currentPoint: fullView.points[1],
      priorPoint: fullView.points[0],
      confirmedMatchers: pipelineTrends.confirmedDealMatchers,
      weighting: "weighted",
    });
    assert.equal(mov.won.length, 1);
    assert.equal(mov.removed.length, 1);
    assert.equal(mov.added.length, 1);
    assert.equal(mov.changed.length, 1);
    assert.equal(mov.summary.addedTotal, 4000);
    assert.equal(mov.summary.wonTotal, 5000);
    assert.equal(mov.summary.removedTotal, 4000);
    assert.equal(mov.summary.changedNet, 3000);
    assert.equal(
      mov.summary.addedTotal - mov.summary.wonTotal - mov.summary.removedTotal + mov.summary.changedNet,
      mov.summary.netChange
    );

    // Cross-filter to Advisory (pl1) while breaking down by lead source:
    const plFiltered = buildPipelineTrendsWindowView({
      pipelineTrends,
      breakdown: "leadSource",
      weighting: "weighted",
      plFilter: "pl1",
    });
    assert.equal(plFiltered.points[0].weightedTotal, 11000);
    assert.equal(plFiltered.points[1].weightedTotal, 13000);
    assert.equal(plFiltered.activeCategories.length, 3); // web, no lead source, and ref (from week 1)
    assert.equal(plFiltered.activeCategories.find((c) => c.key === "ref")?.currentValue, 0);
    assert.equal(plFiltered.activeCategories.find((c) => c.key === "ref")?.wowDelta, -5000);
    assert.equal(plFiltered.activeCategories.some((c) => c.key === NO_PRODUCT_LINE_KEY), false);
  });

  it("Portal trend UI files obey Rule 13 (zero spreadsheet awareness), Rule 11, and security boundaries", () => {
    const files = [
      "components/portal/LeadSourceAnalysisView.jsx",
      "components/portal/PipelineTrendsSection.jsx",
    ];
    const forbiddenTerms = [
      /\bKeyInfo\b/i,
      /\bConfCalcs\b/i,
      /\bPipeCalcs\b/i,
      /\bMgmtRep\b/i,
      /\bspreadsheet\b/i,
      /\bsheet_row_num\b/i,
      /\bIMPORTRANGE\b/i,
      /pipelineSnapshotsService/,
    ];
    const emojiRegex = /[\u{1F300}-\u{1FAFF}]/u;

    for (const rel of files) {
      const src = readRel(rel);
      for (const rx of forbiddenTerms) {
        assert.equal(rx.test(src), false, `${rel} must not contain ${rx}`);
      }
      assert.equal(emojiRegex.test(src), false, `${rel} must not contain decorative emojis`);
      assert.equal(src.includes("Sort By"), false, `${rel} must use sentence case`);
    }
  });
});
