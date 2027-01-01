/**
 * ============================================================================
 * CAT276: STRICT `moveDimension`-ONLY ROW RULE & HEALTH WARNING FIXES (`v3.243`)
 * ============================================================================
 * Regression coverage for:
 *   1. `buildBlankPoolRowMoveRequest` & `normalizeJobTabStructuralOpForPool`:
 *      mid-sheet `insertDimension` / `deleteDimension` on `Confirmed`/`Pipeline`
 *      always convert to `moveDimension` against the trailing blank row pool,
 *      keeping rowCount and the final anchor row stationary, and mirroring 1:1
 *      through baseline shifting.
 *   2. Static guard `MID_SHEET_INSERT_DELETE_DIMENSION_FORBIDDEN`: rejects
 *      mid-sheet `insertDimension` / `deleteDimension` while allowing tail-only
 *      capacity appends (`startIndex: curRows`) and annotated non-job tabs.
 *   3. `deduplicateProactiveJobAlerts_` & `collectSupersedingUninvoicedJobKeys`:
 *      `retainer_invoice` suppresses `uninvoiced_new_job` (without suppressing
 *      `revenue_mismatch`), matching `pulse_alerts` parity.
 *   4. Wave 10 `Confirmed!AH3` / `Confirmed!K2` synthesized default formulas do
 *      not fail inbound formula-clear persistence verification.
 *   5. `deduplicateDesiredRetainerPeriodsByYm` & `extractFixedRetainerPeriodsForJob`:
 *      guarantee unique non-empty `(job_id, period_ym)` payloads.
 * ============================================================================
 */

import test from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import fs from "node:fs";
import path from "node:path";

import {
  buildBlankPoolRowMoveRequest,
  findLastPopulatedRow0,
  normalizeJobTabStructuralOpForPool,
} from "../../services/sheetBridge/sheetBridgeStructuralRowPool.js";
import { scanForbiddenMidSheetInsertDeleteDimension } from "../../scripts/lib/astSweepPreventionGuards.mjs";
import {
  deduplicateProactiveJobAlerts_,
  collectSupersedingUninvoicedJobKeys,
} from "../../services/proactiveChecks.js";
import { deduplicateDesiredRetainerPeriodsByYm } from "../../services/utils/retainerPeriodDeduplication.js";
import { extractFixedRetainerPeriodsForJob } from "../../services/phase8BridgeLayoutService.js";
import { verifyInboundBridgePersistenceDirect } from "../../services/sheetBridge/sheetBridgeInboundCommitter.js";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

test("Cat276.1 — mid-sheet insertDimension/deleteDimension on Confirmed/Pipeline convert to moveDimension keeping rowCount & anchor stationary", () => {
  // 1a. buildBlankPoolRowMoveRequest pulls blank rows from [canonicalRows - 1 - count, canonicalRows - 1)
  const moveReq = buildBlankPoolRowMoveRequest({
    tabName: "Confirmed",
    sheetId: 1,
    destStartIndex0: 45,
    count: 3,
    maxActiveRow1: 300,
    sheetRowCount: 5002,
  });
  assert.deepEqual(moveReq, {
    moveDimension: {
      source: { sheetId: 1, dimension: "ROWS", startIndex: 4998, endIndex: 5001 },
      destinationIndex: 45,
    },
  });
  assert.equal(moveReq.moveDimension.source.endIndex < 5002, true);

  // 1b. findLastPopulatedRow0
  const grid = [["Client", "Job"], ["Acme", "Site"], ["", ""], ["Beta", "SEO"], ["", ""]];
  assert.equal(findLastPopulatedRow0(grid), 3);

  // 1c. Mid-sheet insertDimension converts strictly to moveDimension with constant rowCount
  const insNorm = normalizeJobTabStructuralOpForPool({
    op: {
      opId: "op-ins-1",
      tabName: "Confirmed",
      req: {
        insertDimension: {
          range: { sheetId: 1, dimension: "ROWS", startIndex: 10, endIndex: 12 },
          inheritFromBefore: true,
        },
      },
    },
    rewrittenReq: {
      insertDimension: {
        range: { sheetId: 99, dimension: "ROWS", startIndex: 10, endIndex: 12 },
        inheritFromBefore: true,
      },
    },
    realGid: 99,
    curRows: 5002,
    lastPopulatedRow0: 420,
    calcTabMeta: { sheetId: 88, rowCount: 5010 },
  });
  assert.equal(insNorm.nextCurRows, 5002);
  assert.equal(insNorm.nextCalcRowCount, 5010);
  assert.equal(insNorm.requests.some((r) => Boolean(r.insertDimension)), false);
  assert.equal(insNorm.requests.some((r) => Boolean(r.deleteDimension)), false);
  const moved = insNorm.requests.find((r) => Boolean(r.moveDimension));
  assert.deepEqual(moved.moveDimension, {
    source: { sheetId: 99, dimension: "ROWS", startIndex: 4999, endIndex: 5001 },
    destinationIndex: 10,
  });
  assert.deepEqual(insNorm.formulaSeedRanges, [{ startIndex: 10, endIndex: 12 }]);
  assert.equal(insNorm.baselineOp.req.moveDimension.destinationIndex, 10);

  // 1d. Mid-sheet deleteDimension converts to clear + moveDimension down to trailing pool
  const delNorm = normalizeJobTabStructuralOpForPool({
    op: {
      opId: "op-del-1",
      tabName: "Pipeline",
      req: {
        deleteDimension: {
          range: { sheetId: 2, dimension: "ROWS", startIndex: 15, endIndex: 17 },
        },
      },
    },
    rewrittenReq: {
      deleteDimension: {
        range: { sheetId: 77, dimension: "ROWS", startIndex: 15, endIndex: 17 },
      },
    },
    realGid: 77,
    curRows: 1000,
    lastPopulatedRow0: 120,
    calcTabMeta: { sheetId: 66, rowCount: 1020 },
  });
  assert.equal(delNorm.nextCurRows, 1000);
  assert.equal(delNorm.requests.some((r) => Boolean(r.deleteDimension)), false);
  assert.equal(delNorm.requests.some((r) => Boolean(r.repeatCell)), true);
  const movedDown = delNorm.requests.find((r) => Boolean(r.moveDimension));
  assert.deepEqual(movedDown.moveDimension, {
    source: { sheetId: 77, dimension: "ROWS", startIndex: 15, endIndex: 17 },
    destinationIndex: 999,
  });

  // 1e. Emergency capacity exhaustion grows tail + calcTabMeta together
  const fullNorm = normalizeJobTabStructuralOpForPool({
    op: {
      opId: "op-full-1",
      tabName: "Pipeline",
      req: {
        insertDimension: {
          range: { sheetId: 2, dimension: "ROWS", startIndex: 20, endIndex: 25 },
        },
      },
    },
    rewrittenReq: {
      insertDimension: {
        range: { sheetId: 77, dimension: "ROWS", startIndex: 20, endIndex: 25 },
      },
    },
    realGid: 77,
    curRows: 1000,
    lastPopulatedRow0: 997,
    calcTabMeta: { sheetId: 66, rowCount: 1005 },
  });
  assert.equal(fullNorm.nextCurRows > 1000, true);
  assert.equal(fullNorm.nextCalcRowCount >= fullNorm.nextCurRows + 20, true);
  assert.equal(
    fullNorm.requests.some((r) => r.insertDimension?.range?.sheetId === 66),
    true
  );
  assert.equal(
    fullNorm.requests.some((r) => r.insertDimension?.range?.sheetId === 77 && r.insertDimension.range.startIndex === 999),
    true
  );
});

test("Cat276.2 — MID_SHEET_INSERT_DELETE_DIMENSION_FORBIDDEN static guard blocks mid-sheet job ops and allows tail appends", () => {
  const sampleBad = `
    export function badOps(gid) {
      return [
        { insertDimension: { range: { sheetId: gid, dimension: "ROWS", startIndex: 5, endIndex: 6 }, inheritFromBefore: true } },
        { deleteDimension: { range: { sheetId: gid, dimension: "ROWS", startIndex: 10, endIndex: 12 } } },
      ];
    }
  `;
  const sfBad = ts.createSourceFile("services/sampleBad.js", sampleBad, ts.ScriptTarget.Latest, true);
  const badViols = scanForbiddenMidSheetInsertDeleteDimension(sfBad, sampleBad, "services/sampleBad.js");
  assert.equal(badViols.length, 2);
  assert.equal(badViols[0].rule, "MID_SHEET_INSERT_DELETE_DIMENSION_FORBIDDEN");
  assert.equal(badViols[1].rule, "MID_SHEET_INSERT_DELETE_DIMENSION_FORBIDDEN");

  const sampleGood = `
    export function goodOps(gid, curRows, deleteCount) {
      return [
        { insertDimension: { range: { sheetId: gid, dimension: "ROWS", startIndex: curRows, endIndex: curRows + 10 }, inheritFromBefore: true } },
        { deleteDimension: { range: { sheetId: gid, dimension: "ROWS", startIndex: 1, endIndex: 1 + deleteCount } } }, // non-job-tab-dimension-ok
      ];
    }
  `;
  const sfGood = ts.createSourceFile("services/sampleGood.js", sampleGood, ts.ScriptTarget.Latest, true);
  assert.equal(scanForbiddenMidSheetInsertDeleteDimension(sfGood, sampleGood, "services/sampleGood.js").length, 0);
});

test("Cat276.3 — retainer_invoice suppresses uninvoiced_new_job (but not revenue_mismatch) in proactive checks & legacy sweep", () => {
  const alerts = [
    { clientName: "Thrive", alertType: "retainer_invoice", stableJobKey: "job:ret-1" },
    { clientName: "Thrive", alertType: "uninvoiced_new_job", stableJobKey: "job:ret-1" },
    { clientName: "Thrive", alertType: "revenue_mismatch", stableJobKey: "job:ret-1", totalInvoiced: 100, billableBudget: 500 },
    { clientName: "Thrive", alertType: "uninvoiced_revenue", stableJobKey: "job:proj-2" },
    { clientName: "Thrive", alertType: "uninvoiced_new_job", stableJobKey: "job:proj-2" },
    { clientName: "Thrive", alertType: "revenue_mismatch", stableJobKey: "job:proj-2", totalInvoiced: 100, billableBudget: 500 },
  ];
  const deduped = deduplicateProactiveJobAlerts_(alerts);
  assert.deepEqual(
    deduped.map((a) => `${a.alertType}:${a.stableJobKey}`),
    [
      "retainer_invoice:job:ret-1",
      "revenue_mismatch:job:ret-1",
      "uninvoiced_revenue:job:proj-2",
    ]
  );

  const matcher = {
    normalizeJobSubject: (s) => String(s || "").trim().toLowerCase(),
    getMemoryRowSubject: (_r, snap) => snap?.subject || "",
    getAlertSubject: (_c, _t, a) => a?.subject || "",
  };
  const { revenueJobKeys, retainerJobKeys } = collectSupersedingUninvoicedJobKeys({
    memoryRows: [
      {
        clientName: "Thrive Recruitment Marketing",
        alertType: "retainer_invoice",
        status: "cached",
        dataSnapshot: JSON.stringify({ stableJobKey: "job:21133a1d", subject: "Linnk Group | Marketing Audit & Strategy" }),
      },
    ],
    sweepItems: [
      {
        clientName: "Thrive Recruitment Marketing",
        alertType: "uninvoiced_revenue",
        alerts: [{ stableJobKey: "job:999", subject: "Completed Job" }],
      },
    ],
    proactiveSubjMatcher: matcher,
  });
  assert.equal(retainerJobKeys.has("Thrive Recruitment Marketing:::job:21133a1d"), true);
  assert.equal(retainerJobKeys.has("Thrive Recruitment Marketing:::subj:linnk group | marketing audit & strategy"), true);
  assert.equal(revenueJobKeys.has("Thrive Recruitment Marketing:::job:999"), true);
});

test("Cat276.4 — Wave 10 Confirmed!AH3 & Confirmed!K2 synthesized default formulas pass inbound formula-clear verification", async () => {
  const clientId = makeSyntheticUuid(27604);
  const jobId = makeSyntheticUuid(27605);
  const f = buildPureRelationalPhase9TenantFixture({
    clientId,
    clientName: "APPTEST",
    clientSheetId: "sb-client-apptest_276",
    masterSheetId: "sb-master-apptest_276",
    reconSheetId: "sb-recon-apptest_276",
  });
  f.tables.tenant_key_info[0].use_direct_contractor_costs = "Yes";
  f.tables.tenant_key_info[0].use_direct_passthrough_costs = "Yes";
  f.tables.tenant_key_info[0].job_costing_pct = 0.25;
  f.tables.tenant_key_info[0].key_info_extra = {
    ...(f.tables.tenant_key_info[0].key_info_extra || {}),
    wave10DirectCostsMigrated: true,
    templateVersion: "v10.0",
  };
  f.tables.pulse_jobs = [
    {
      id: jobId,
      client_id: clientId,
      client_name: "APPTEST",
      tab_type: "confirmed",
      sheet_row_num: 2,
      sheet_child_row_count: 0,
      customer_name: "Acme",
      job_name: "Build",
      revenue: 1000,
      jc_contractor_costs: 250,
      jc_external_costs: 0,
      direct_costs: 250,
      custom_formulas: {
        "0:10": '=IF(AG2="","",MAX(0,AG2-N(Q2))*KeyInfo!$D$12)',
        "0:33": '=IF(N(K2)+N(Q2)=0,"",N(K2)+N(Q2))',
      },
      field_formulas: {
        jc_contractor_costs: '=IF(AG2="","",MAX(0,AG2-N(Q2))*KeyInfo!$D$12)',
        direct_costs: '=IF(N(K2)+N(Q2)=0,"",N(K2)+N(Q2))',
      },
    },
  ];
  resetOfflineHarness({ supabaseSeed: f.tables, supabaseOptions: { strictSchema: true } });

  // Confirm verifyInboundBridgePersistenceDirect accepts Wave 10 synthesized default formulas on Confirmed!K2 and Confirmed!AH2
  await verifyInboundBridgePersistenceDirect({
    ctx: {
      clientId,
      clientName: "APPTEST",
      clientSheetId: "sb-client-apptest_276",
      masterSheetId: "sb-master-apptest_276",
      reconSheetId: "sb-recon-apptest_276",
    },
    mergeResults: [
      {
        tabName: "Confirmed",
        merge: {
          inboundCellChanges: [
            { row0: 1, col0: 10, cellA1: "K2", to: 250 },
            { row0: 1, col0: 33, cellA1: "AH2", to: 250 },
          ],
          inboundNoteChanges: [],
          mergedValues: [[], ["Acme", "Build"]],
          mergedFormulas: [[], []],
        },
      },
    ],
    inboundAppliedTabs: ["Confirmed"],
    areBridgeCellsEquivalent: (a, b) => String(a ?? "") === String(b ?? "") || (Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && Math.abs(Number(a) - Number(b)) < 0.01),
    isBridgeTextOnlyCell: () => false,
    isCellInEditableBridgePosition: () => true,
  });
});

test("Cat276.5 — deduplicateDesiredRetainerPeriodsByYm and extractFixedRetainerPeriodsForJob prevent duplicate (job_id, period_ym)", () => {
  const deduped = deduplicateDesiredRetainerPeriodsByYm([
    { job_id: "j1", period_index: 0, period_ym: "2026-10" },
    { job_id: "j1", period_index: 1, period_ym: "2026-10" },
    { job_id: "j1", period_index: 2, period_ym: "2026-11" },
    { job_id: "j1", period_index: 3, period_ym: "bad-ym" },
    { job_id: "j1", period_index: 4, period_ym: "bad-ym" },
    { job_id: "j2", period_index: 0, period_ym: "2026-10" },
  ]);
  const byJob = new Map();
  for (const r of deduped) {
    if (!r.period_ym) continue;
    const key = `${r.job_id}::${r.period_ym}`;
    assert.equal(byJob.has(key), false, `Duplicate non-empty (job_id, period_ym) leaked: ${key}`);
    byJob.set(key, true);
  }
  assert.deepEqual(
    deduped.map((r) => r.period_ym),
    ["2026-10", "2026-11", "2026-12", "bad-ym", "", "2026-10"]
  );

  // Also check extractFixedRetainerPeriodsForJob produces distinct non-empty YMs even with identical start dates
  const { periods } = extractFixedRetainerPeriodsForJob({
    job: {
      id: "j-dup",
      tab_type: "confirmed",
      job_type: "Retainer",
      retainer_series_id: "s-1",
      start_date: "2026-10-01",
      revenue: 1000,
      sheet_child_row_count: 3,
      extra_fields: {
        "1:37": "2026-10-01",
        "2:37": "2026-10-01",
        "3:37": "2026-10-01",
      },
    },
    seriesById: new Map([["s-1", { id: "s-1", series_type: "fixed", billing_interval_months: 1, base_revenue: 1000 }]]),
    invoicesForJob: [],
    expensesForJob: [],
    existingPeriods: [],
  });
  const nonEmptyYms = periods.map((p) => String(p.period_ym || "").trim()).filter(Boolean);
  assert.equal(new Set(nonEmptyYms).size, nonEmptyYms.length);
});
