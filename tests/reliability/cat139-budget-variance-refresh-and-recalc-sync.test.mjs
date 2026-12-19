import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { memoryCache } = await import("../../services/cacheService.js");
const {
  markClientRelationalInputsDirty,
  isClientMetricSeriesDirty,
  recalculateClientPureRelational,
  mergeDirtyDomains_,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");
const { setMakingUpCosZeroDirect } = await import("../../services/relationalWorkspaceService.js");

function excelSerialUtc(year, month1, day = 1) {
  return Math.round((Date.UTC(year, month1 - 1, day) - Date.UTC(1899, 11, 30)) / 86400000);
}

function buildCanonicalOutgoingsHeaderRow0() {
  const row0 = { "0": "Category", "1": "VAT", "2": "Inv", "3": "Pay", "4": "Del%", "5": "COGS" };
  for (let m = 0; m < 36; m++) {
    const col = m < 12 ? 6 + m : m < 24 ? 21 + (m - 12) : 36 + (m - 24);
    row0[String(col)] = excelSerialUtc(2025, 4 + m, 1);
  }
  return row0;
}

function makeStrictHarness(fixture) {
  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalMasterCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();

  return resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });
}

test("Cat139.1: Portal silent refresh, cross-tab sync, manual refresh sibling invalidation, and non-destructive failure banner", () => {
  const src = fs.readFileSync(path.join(rootDir, "pages/portal/index.jsx"), "utf8");

  assert.ok(
    src.includes('["dashboard", "ytd", "perfBreakdown", "scenarios", "viewBudget", "budgetVariance", "nbtofind"].includes(currentView)'),
    "triggerSilentRefreshForCurrentView must refresh performanceData for budgetVariance, viewBudget, and nbtofind"
  );
  assert.ok(
    src.includes('"perfBreakdown", "viewBudget", "budgetVariance"].includes(currentView)'),
    "triggerSilentRefreshForCurrentView must refresh keyData for viewBudget and budgetVariance"
  );
  assert.ok(
    src.includes('["viewBudget", "budgetVariance"].includes(activeView) && Boolean(performanceData && budgetData)'),
    "viewBudget and budgetVariance must both silently preload keyData when missing"
  );
  assert.ok(
    src.includes('activeView === "nbtofind" && s.performanceData && isStale("performance")'),
    "stale-on-view-switch must also refresh performanceData for nbtofind"
  );
  assert.ok(
    src.includes("const shouldBypass = Boolean(options?.forceBypass || pendingCrossTabSyncRef.current);"),
    "triggerSilentRefreshForCurrentView must bypass server cache when triggered by cross-tab mutation"
  );
  assert.ok(
    src.includes('if (currentView === "commissions" && shouldBypass)'),
    "commissions view must reload when cross-tab mutation occurs"
  );
  assert.ok(
    !src.includes('${isSilent ? "&autoRefresh=true" : ""}'),
    "Cat100.4 guard preserved: never attach autoRefresh=true unconditionally to silent fetches"
  );
  assert.ok(
    src.includes("refreshLoadedSiblingDatasets(activeClient, new Set([\"budget\", \"performance\", \"keyData\"]))"),
    "handleRefreshBudget must invalidate/refresh loaded sibling datasets and broadcast sync"
  );
  assert.ok(
    src.includes("refreshLoadedSiblingDatasets(activeClient, new Set([\"performance\", \"keyData\"]))") &&
      src.includes("refreshLoadedSiblingDatasets(activeClient, new Set([\"cashflow\", \"keyData\"]))") &&
      src.includes("refreshLoadedSiblingDatasets(activeClient, new Set([\"payload\", \"keyData\"]))"),
    "handleRefreshPerformance, handleRefreshCashflow, and handleRefreshPayload must refresh loaded sibling datasets"
  );
  assert.ok(
    src.includes("Unable to refresh latest figures") && src.includes("Try again"),
    "Portal must show a sentence-case non-destructive inline failure banner when refresh fails with stale data visible"
  );
});

test("Cat139.2: PMA ViewsScreen and useFocusRevalidate support immediate cross-tab sync, serverBypass, and nbToFind performanceData", () => {
  const viewsSrc = fs.readFileSync(path.join(rootDir, "components/ViewsScreen.jsx"), "utf8");
  const focusSrc = fs.readFileSync(path.join(rootDir, "hooks/useFocusRevalidate.js"), "utf8");

  assert.ok(
    viewsSrc.includes('handleRefreshCurrentView(activeTabRef.current, { silent: true, serverBypass: true })'),
    "ViewsScreen cross-tab resume/sync must pass serverBypass: true"
  );
  assert.ok(
    viewsSrc.includes('activeTab === "scenarios"') && viewsSrc.includes("performanceData={perfData}"),
    "ViewsScreen must load and pass performanceData to ScenariosView"
  );
  assert.ok(
    viewsSrc.includes('activeTab === "budgetVariance"') && viewsSrc.includes("allFYData={perfData}"),
    "ViewsScreen must load and pass allFYData to BudgetVarianceView"
  );
  assert.ok(
    viewsSrc.includes("Unable to refresh latest figures") && viewsSrc.includes("Try again"),
    "ViewsScreen must surface a non-destructive refresh failure banner when stale tab data is shown"
  );
  assert.ok(
    focusSrc.includes("subscribeClientDataChanged") && focusSrc.includes("pendingCrossTabRef"),
    "useFocusRevalidate must listen to cross-tab client mutation events and clear the 30s gate on pending sync"
  );
});

test("Cat139.3: Per-client recalculation dirty/clean tracking and overlapping persist coalescing", async () => {
  assert.deepEqual(mergeDirtyDomains_(["outgoings"], ["salaries"]), ["outgoings", "salaries"]);
  assert.equal(mergeDirtyDomains_(["outgoings"], null), null);
  assert.equal(mergeDirtyDomains_(null, ["budget"]), null);

  const f = buildPureRelationalPhase9TenantFixture();
  makeStrictHarness(f);

  assert.equal(await isClientMetricSeriesDirty(f.clientId), false, "Fresh fixture starts clean");
  const dirtySeq = await markClientRelationalInputsDirty(f.clientId);
  assert.ok(dirtySeq >= 1, "markClientRelationalInputsDirty increments dirty seq");
  assert.equal(await isClientMetricSeriesDirty(f.clientId), true, "Client stays dirty before recalc finishes");

  // Fire 4 concurrent persist recalculations for the same clientId; they must serialize/coalesce cleanly without errors
  const results = await Promise.all([
    recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true, dirtyDomains: ["outgoings"] }),
    recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true, dirtyDomains: ["outgoings"] }),
    recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true, dirtyDomains: ["salaries"] }),
    recalculateClientPureRelational({ clientId: f.clientId, clientName: f.clientName, persist: true, dirtyDomains: ["outgoings"] }),
  ]);

  for (const r of results) {
    assert.equal(r?.ok, true);
    assert.equal(r?.persisted, true);
  }
  assert.equal(await isClientMetricSeriesDirty(f.clientId), false, "Coalesced persist recalculations mark client clean");
});

test("Cat139.4: setMakingUpCosZeroDirect supports batched multi-month updates, concurrent safety, and strips unpaid Row-111 placeholders", async () => {
  const f = buildPureRelationalPhase9TenantFixture();
  f.tables.pulse_nb_to_find[0].outgoings_rollups = {
    rowCount: 305,
    rows: { "0": buildCanonicalOutgoingsHeaderRow0() },
  };
  const r111Id = makeSyntheticUuid(13901);
  const r112Id = makeSyntheticUuid(13902);
  f.tables.pulse_outgoing_items = [
    {
      id: r111Id,
      client_id: f.clientId,
      client_name: f.clientName,
      section: "making_up_cos",
      sort_order: 111,
      sheet_row_num: 111,
      name: "Making up CoS to 53%",
      vat_applicable: "Yes",
      invoice_timing: "Curr",
      payment_timing: "Next",
      delivery_pct: 1,
      is_hidden: false,
      is_system_row: true,
      monthly_amounts: { "6": 1200, "7": 1500, "8": 900, "9": 800 },
      monthly_ym_amounts: { "2025-04": 1200, "2025-05": 1500, "2025-06": 900, "2025-07": 800 },
      fy_totals: {},
      raw_scalars: { "0": "Making up CoS to 53%" },
      custom_formulas: {},
      cell_notes: {
        "6": "{App ID: PLACE-EXP-Apr-25-Makin-1001}{Amt: 1200.00}{Status: }{Rec date: 5-Apr-25}{Pay date: 28-May-25}{Description: Placeholder Entry - Making up CoS}",
        "7": "Manual note prefix\n{App ID: PLACE-EXP-May-25-Makin-1002}{Amt: 1500.00}{Status: }{Rec date: 5-May-25}{Pay date: 28-Jun-25}{Description: Placeholder Entry - Making up CoS}",
        "8": "{App ID: INV-ACTUAL-999}{Amt: 900.00}{Status: Paid}{Rec date: 5-Jun-25}{Pay date: 28-Jul-25}{Description: Actual bill}",
      },
      field_formulas: {},
      field_notes: {
        "ym:2025-04": "{App ID: PLACE-EXP-Apr-25-Makin-1001}{Amt: 1200.00}{Status: }{Rec date: 5-Apr-25}{Pay date: 28-May-25}{Description: Placeholder Entry - Making up CoS}",
        "ym:2025-05": "Manual note prefix\n{App ID: PLACE-EXP-May-25-Makin-1002}{Amt: 1500.00}{Status: }{Rec date: 5-May-25}{Pay date: 28-Jun-25}{Description: Placeholder Entry - Making up CoS}",
        "ym:2025-06": "{App ID: INV-ACTUAL-999}{Amt: 900.00}{Status: Paid}{Rec date: 5-Jun-25}{Pay date: 28-Jul-25}{Description: Actual bill}",
      },
      updated_at: new Date().toISOString(),
    },
    {
      id: r112Id,
      client_id: f.clientId,
      client_name: f.clientName,
      section: "making_up_cos",
      sort_order: 112,
      sheet_row_num: 112,
      name: "53%",
      vat_applicable: "No",
      invoice_timing: "Curr",
      payment_timing: "ZERO? -->",
      delivery_pct: 0,
      is_hidden: false,
      is_system_row: false,
      monthly_amounts: {},
      monthly_ym_amounts: {},
      fy_totals: {},
      raw_scalars: { "0": 0.53, "3": "ZERO? -->" },
      custom_formulas: {},
      cell_notes: {},
      field_formulas: {},
      field_notes: {},
      updated_at: new Date().toISOString(),
    },
  ];
  f.tables.tenant_key_info[0].making_up_cos_pct = 0.53;

  const { supabase } = makeStrictHarness(f);

  // Batch G, H, I + concurrent single J in parallel must preserve all 4 columns + strip unpaid placeholders
  const [batchRes, concRes] = await Promise.all([
    setMakingUpCosZeroDirect({
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      updates: [
        { colLetter: "G", zero: true },
        { colLetter: "H", zero: true },
        { colLetter: "I", zero: true },
      ],
    }),
    setMakingUpCosZeroDirect({
      clientSheetId: f.clientSheetId,
      clientName: f.clientName,
      colLetter: "J",
      zero: true,
    }),
  ]);

  assert.equal(batchRes.handled, true);
  assert.equal(concRes.handled, true);
  assert.equal(batchRes.cells?.G?.isZero, true);
  assert.equal(batchRes.cells?.H?.isZero, true);
  assert.equal(batchRes.cells?.I?.isZero, true);

  const r112 = supabase.__getRows("pulse_outgoing_items").find((it) => it.sheet_row_num === 112);
  assert.equal(r112.payment_timing, "ZERO? -->", "R112 payment_timing preserved");
  assert.equal(r112.monthly_amounts["6"], "Zero");
  assert.equal(r112.monthly_amounts["7"], "Zero");
  assert.equal(r112.monthly_amounts["8"], "Zero");
  assert.equal(r112.monthly_amounts["9"], "Zero");
  assert.equal(r112.monthly_ym_amounts["2025-04"], "Zero");
  assert.equal(r112.monthly_ym_amounts["2025-07"], "Zero");

  const r111 = supabase.__getRows("pulse_outgoing_items").find((it) => it.sheet_row_num === 111);
  assert.equal(r111.cell_notes["6"], undefined, "Unpaid Making up CoS placeholder note on Apr 25 is stripped");
  assert.equal(r111.cell_notes["7"], "Manual note prefix", "Human note prefix is preserved when placeholder stripped");
  assert.ok(
    String(r111.cell_notes["8"] || "").includes("INV-ACTUAL-999"),
    "Paid actual bill note on Jun 25 must NOT be stripped"
  );
  assert.equal(r111.field_notes["ym:2025-04"], undefined, "Unpaid Making up CoS placeholder field_note on 2025-04 is stripped");
  assert.equal(r111.field_notes["ym:2025-05"], "Manual note prefix", "Human note prefix field_note is preserved on 2025-05");
  assert.ok(
    String(r111.field_notes["ym:2025-06"] || "").includes("INV-ACTUAL-999"),
    "Paid actual bill field_note on 2025-06 must NOT be stripped"
  );
});

test("Cat139.5: bypassCache forwards through all Portal series endpoints, cacheService resolves UUIDs, and triage scopes include views/performance/budget", () => {
  const portalDataSrc = fs.readFileSync(path.join(rootDir, "services/portalDataService.js"), "utf8");
  const budgetApiSrc = fs.readFileSync(path.join(rootDir, "pages/api/portal/budget.js"), "utf8");
  const cashApiSrc = fs.readFileSync(path.join(rootDir, "pages/api/portal/cash.js"), "utf8");
  const keyDataApiSrc = fs.readFileSync(path.join(rootDir, "pages/api/portal/key-data.js"), "utf8");
  const cacheSvcSrc = fs.readFileSync(path.join(rootDir, "services/cacheService.js"), "utf8");
  const triageSrc = fs.readFileSync(path.join(rootDir, "pages/api/triage.js"), "utf8");
  const metricSvcSrc = fs.readFileSync(path.join(rootDir, "services/metricSeriesService.js"), "utf8");

  assert.ok(portalDataSrc.includes("loadClientContinuousMetricSeries(sbCtx, { bypassCache })"));
  assert.ok(budgetApiSrc.includes("loadClientContinuousMetricSeries(sbCtx, { bypassCache })"));
  assert.ok(cashApiSrc.includes("loadClientContinuousMetricSeries(sbCtx, { bypassCache })"));
  assert.ok(keyDataApiSrc.includes("loadClientContinuousMetricSeries(sbCtx, { includeInputs: true, bypassCache })"));

  assert.ok(
    metricSvcSrc.includes("isClientMetricSeriesDirty") && metricSvcSrc.includes("recalculateClientPureRelational"),
    "loadClientContinuousMetricSeries must detect dirty relational inputs and self-heal on bypassCache"
  );
  assert.ok(
    cacheSvcSrc.includes("invalidateClientMetricSeriesCache") && cacheSvcSrc.includes("isUuidString"),
    "invalidatePmaClientCache must resolve UUID identifiers and clear _seriesCache"
  );
  assert.ok(
    triageSrc.includes('set_making_up_cos_zero: ["outgoings", "views", "performance", "dashboard", "budget", "cash"]'),
    "triage PMA_MUTATION_SCOPES for set_making_up_cos_zero must include views, performance, dashboard, and budget"
  );
});
