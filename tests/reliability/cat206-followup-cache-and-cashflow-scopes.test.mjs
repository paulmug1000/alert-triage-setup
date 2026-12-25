/**
 * Cat 206: Follow-up Fixes — Dead/Missed L1 Cache Invalidations on Backup Restore
 * & Tenant Rename + Cashflow Section Adjustment Scoping (`v3.091`).
 */
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  makeSyntheticUuid,
  makeClientRowRecord,
  makeFormatV2Snapshot,
} from "./fixtures/format-v2-snapshots.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

const {
  memoryCache,
  invalidatePmaClientCache,
  invalidateSheetIdClientMetaCache,
} = await import("../../services/cacheService.js");
const { clearClientMappingCaches } = await import("../../services/userPermissions.js");
const {
  _clientNameByBridgeKey,
  invalidateBridgeClientNameCache,
} = await import("../../services/clientSheetBridgeService.js");
const { restoreClientSnapshot } = await import("../../services/supabaseBackupService.js");
const { loadClientYmLookups_, invalidateClientYmLookupsCache } = await import(
  "../../services/relationalWorkspaceInputsService.js"
);
const {
  doesCashAdjustmentApplyToTableSection,
  computeCashBasisSeries,
  formatCashAdjustmentDisplayMeta,
} = await import("../../utils/cashflowHorizonAndBasisHelper.js");
const { buildCashflowExpansionNodes } = await import("../../services/performanceExpansionHelper.js");
const { buildDeepDiveData } = await import("../../services/deepDiveHelper.js");
const { SYSTEM_VERSION } = await import("../../config/version.js");

test("Cat206.1: Dead cache invalidation calls and dead compare-basis cast are removed and replaced with real invalidations", () => {
  assert.ok(SYSTEM_VERSION >= "3.091", `Expected SYSTEM_VERSION >= 3.091, got ${SYSTEM_VERSION}`);

  const backupSrc = fs.readFileSync(path.join(REPO_ROOT, "services/supabaseBackupService.js"), "utf8");
  const renameSrc = fs.readFileSync(path.join(REPO_ROOT, "services/tenantRenameService.js"), "utf8");
  const cashflowSrc = fs.readFileSync(path.join(REPO_ROOT, "components/portal/CashflowView.jsx"), "utf8");
  const userPermSrc = fs.readFileSync(path.join(REPO_ROOT, "services/userPermissions.js"), "utf8");
  const cacheSrc = fs.readFileSync(path.join(REPO_ROOT, "services/cacheService.js"), "utf8");

  for (const [label, src] of [
    ["supabaseBackupService.js", backupSrc],
    ["tenantRenameService.js", renameSrc],
  ]) {
    assert.doesNotMatch(src, /invalidateClientRelationalJobsCache/, `${label} must not call dead invalidateClientRelationalJobsCache`);
    assert.doesNotMatch(src, /invalidateClientRelationalInputsCache/, `${label} must not call dead invalidateClientRelationalInputsCache`);
    for (const fn of [
      "invalidateClientYmLookupsCache",
      "invalidateClientRelationalDiscrepanciesCache",
      "invalidateMgmtRepCache",
      "invalidateClientMetricSeriesCache",
      "invalidateCustomerPaymentStatsCache",
      "invalidateTaxTransfersAccountingCache",
      "invalidateBankReconStatusCache",
      "invalidatePortalLiveGateCache",
      "invalidateSheetIdClientMetaCache",
      "invalidatePmaClientCache",
    ]) {
      assert.ok(src.includes(fn), `${label} must call ${fn}`);
    }
  }
  assert.ok(renameSrc.includes("invalidateBridgeClientNameCache"), "tenantRenameService.js must clear bridge client name map");
  assert.doesNotMatch(cashflowSrc, /basisKey[\s\S]{0,30}===\s*["']compare["']/, "CashflowView.jsx must not compare basisKey to dead 'compare' literal");
  assert.ok(cashflowSrc.includes("doesCashAdjustmentApplyToTableSection(it, sectionKey)"));
  assert.match(userPermSrc, /function clearClientMappingCaches\(\)\s*\{\s*clearUserPermissionsClientMappingCache\(\);/);
  assert.match(cacheSrc, /await import\("\.\/metricSeriesService\.js"\)/, "invalidatePmaClientCache must await metricSeriesService invalidation");
});

test("Cat206.2: invalidateBridgeClientNameCache, invalidateSheetIdClientMetaCache, and clearClientMappingCaches work cleanly", () => {
  _clientNameByBridgeKey.clear();
  _clientNameByBridgeKey.set("bridge_old", "Old Agency Ltd");
  _clientNameByBridgeKey.set("bridge_other", "Other Agency Ltd");

  invalidateBridgeClientNameCache("old agency ltd");
  assert.equal(_clientNameByBridgeKey.has("bridge_old"), false, "matching clientName entry must be evicted case-insensitively");
  assert.equal(_clientNameByBridgeKey.get("bridge_other"), "Other Agency Ltd", "unrelated tenant entry must remain intact");

  invalidateBridgeClientNameCache();
  assert.equal(_clientNameByBridgeKey.size, 0, "no-arg clear must empty bridge client name map");

  // Smoke-check callable exports
  assert.doesNotThrow(() => invalidateSheetIdClientMetaCache(["id-1", "Old Agency Ltd"]));
  assert.doesNotThrow(() => invalidateSheetIdClientMetaCache());
  assert.doesNotThrow(() => clearClientMappingCaches());
});

test("Cat206.3: restoreClientSnapshot on a pure-relational client (client_sheet_id = null) evicts _ymLookupsCache and portal caches", async () => {
  const clientId = makeSyntheticUuid(2061);
  const clientName = "Pure Rel Cat206 Co";

  const { supabase } = resetOfflineHarness({
    supabaseSeed: {
      clients: [
        makeClientRowRecord({
          clientId,
          clientName,
          clientSheetId: null,
          masterSheetId: null,
          modes: { comparison_exec_mode: "relational", sheet_bridge_mode: "off" },
        }),
      ],
      tenant_key_info: [
        {
          client_id: clientId,
          client_name: clientName,
          fy_start_date: "2026-04-01",
          sheet_fy_start_date: "2026-04-01",
          fy_count: 3,
          updated_at: "2026-04-01T00:00:00.000Z",
        },
      ],
      pulse_nb_to_find: [
        {
          id: makeSyntheticUuid(2062),
          client_id: clientId,
          reconciled_rollups: {},
          outgoings_rollups: { rows: { 0: { 6: "Apr 26" } } },
          salaries_rollups: {},
          budget_rollups: {},
        },
      ],
    },
  });

  invalidateClientYmLookupsCache();
  memoryCache.del(`pulse:portal:payload:${clientId}`);

  // Warm L1 caches before restore
  const beforeLookups = await loadClientYmLookups_({ clientId, clientName }, supabase);
  assert.equal(beforeLookups.Outgoings.colToYm.get(6), "2026-04", "pre-restore Outgoings col 6 should map to 2026-04");
  memoryCache.set(`pulse:portal:payload:${clientId}`, { stale: true }, 60);
  assert.deepEqual(memoryCache.get(`pulse:portal:payload:${clientId}`), { stale: true });

  const snap = makeFormatV2Snapshot({
    clientId,
    clientName,
    tables: {
      pulse_nb_to_find: [
        {
          id: makeSyntheticUuid(2062),
          client_id: clientId,
          reconciled_rollups: {},
          outgoings_rollups: { rows: { 0: { 6: "Jan 27" } } },
          salaries_rollups: {},
          budget_rollups: {},
        },
      ],
      pulse_metric_series: [
        {
          id: makeSyntheticUuid(2063),
          client_id: clientId,
          surface: "portal",
          metric_key: "revenue",
          scenario: "excl_pipeline",
          period_type: "month",
          period_key: "2027-01",
          numeric_value: 0,
        },
      ],
      pulse_calc_dag_states: [
        {
          id: makeSyntheticUuid(2064),
          client_id: clientId,
          engine_version: "pure_relational_v1",
          last_recalc_at: "2027-01-01T00:00:00.000Z",
        },
      ],
    },
  });
  snap.tenant_key_info = {
    client_id: clientId,
    client_name: clientName,
    fy_start_date: "2027-01-01",
    sheet_fy_start_date: "2027-01-01",
    fy_count: 3,
    updated_at: "2027-01-01T00:00:00.000Z",
  };

  await restoreClientSnapshot({
    uploadedPayload: snap,
    createPreRestoreBackup: false,
    skipSheetBridgeSync: true,
  });

  assert.equal(
    memoryCache.get(`pulse:portal:payload:${clientId}`),
    null,
    "restoreClientSnapshot must evict portal payload cache even when client_sheet_id is null"
  );

  const afterLookups = await loadClientYmLookups_({ clientId, clientName }, supabase);
  assert.equal(
    afterLookups.Outgoings.colToYm.get(6),
    "2027-01",
    "restoreClientSnapshot must evict _ymLookupsCache so fresh restored FY headers load immediately"
  );

  // Sanity check awaitable invalidatePmaClientCache on UUID with null client_sheet_id
  await invalidatePmaClientCache(clientId, null, ["all"]);
});

test("Cat206.4: doesCashAdjustmentApplyToTableSection reconciles excl, incl, All 75%+, and NB with zero phantom plug rows", () => {
  const bothItem = { id: "a_both", title: "Both adj", amount: 500, effectMode: "delta", pipelineScope: "both", isActive: true };
  const exclItem = { id: "a_excl", title: "Excl only adj", amount: 1000, effectMode: "delta", pipelineScope: "excl_only", isActive: true };
  const inclItem = { id: "a_incl", title: "Incl only adj", amount: 2500, effectMode: "delta", pipelineScope: "incl_only", isActive: true };
  const nbItem = { id: "a_nb", title: "NB only adj", amount: 4000, effectMode: "delta", pipelineScope: "nb_only", isActive: true };

  // Truth table
  assert.equal(doesCashAdjustmentApplyToTableSection(bothItem, "excl"), true);
  assert.equal(doesCashAdjustmentApplyToTableSection(bothItem, "incl"), true);
  assert.equal(doesCashAdjustmentApplyToTableSection(exclItem, "excl"), true);
  assert.equal(doesCashAdjustmentApplyToTableSection(exclItem, "incl"), false);
  assert.equal(doesCashAdjustmentApplyToTableSection(inclItem, "excl"), false);
  assert.equal(doesCashAdjustmentApplyToTableSection(inclItem, "incl"), true);
  assert.equal(doesCashAdjustmentApplyToTableSection(nbItem, "excl"), false);
  assert.equal(doesCashAdjustmentApplyToTableSection(nbItem, "incl"), false);

  const allItems = [bothItem, exclItem, inclItem, nbItem];
  const exclItems = allItems
    .filter((it) => doesCashAdjustmentApplyToTableSection(it, "excl"))
    .map((it) => ({ ...it, resolvedDelta: it.amount, ...formatCashAdjustmentDisplayMeta(it) }));
  const inclItems = allItems
    .filter((it) => doesCashAdjustmentApplyToTableSection(it, "incl"))
    .map((it) => ({ ...it, resolvedDelta: it.amount, ...formatCashAdjustmentDisplayMeta(it) }));

  // Base category cells baked by cashAdjustmentsCompiler: excl = both + excl_only = 1500; incl = both + incl_only = 3000
  const exclNodes = buildCashflowExpansionNodes({
    ddType: "cashConfInflow",
    rollingMonths: ["Jan-27"],
    parentValues: [1500],
    getAdjustmentItems: () => exclItems,
    parentCategoryLabel: "Confirmed cash incoming",
    keyData: { jobs: {}, outgoings: {} },
    sectionKey: "excl",
  });
  const inclNodes = buildCashflowExpansionNodes({
    ddType: "cashConfInflow",
    rollingMonths: ["Jan-27"],
    parentValues: [3000],
    getAdjustmentItems: () => inclItems,
    parentCategoryLabel: "Confirmed cash incoming",
    keyData: { jobs: {}, outgoings: {} },
    sectionKey: "incl",
  });

  assert.equal(
    exclNodes.some((n) => n.label === "Forecast adjustment"),
    false,
    "excl section must have zero phantom residual 'Forecast adjustment' plug rows"
  );
  assert.equal(
    inclNodes.some((n) => n.label === "Forecast adjustment"),
    false,
    "incl section must have zero phantom residual 'Forecast adjustment' plug rows"
  );
  assert.deepEqual(
    exclNodes.map((n) => n.label),
    ["Both adj", "Excl only adj"]
  );
  assert.deepEqual(
    inclNodes.map((n) => n.label),
    ["Both adj", "Incl only adj"]
  );

  // Popover reconciliation on excl & incl cells (mirrors Incl NB / All 75%+ rendering)
  const exclDd = buildDeepDiveData({
    ddType: "cashConfInflow",
    periodLabel: "Jan-27",
    monthIndex: 0,
    cellValue: 1500,
    yearIndex: 1,
    targetDate: new Date("2027-01-01T00:00:00Z"),
    keyData: { jobs: {}, outgoings: {} },
    adjustmentItems: exclItems,
  });
  const inclDd = buildDeepDiveData({
    ddType: "cashConfInflow",
    periodLabel: "Jan-27",
    monthIndex: 0,
    cellValue: 3000,
    yearIndex: 1,
    targetDate: new Date("2027-01-01T00:00:00Z"),
    keyData: { jobs: {}, outgoings: {} },
    adjustmentItems: inclItems,
  });
  const exclLabels = (exclDd.sections || exclDd.items || []).map((s) => s.title || s.name);
  const inclLabels = (inclDd.sections || inclDd.items || []).map((s) => s.title || s.name);
  assert.equal(exclLabels.includes("Forecast adjustment"), false, "excl popover must have zero phantom plug row");
  assert.equal(inclLabels.includes("Forecast adjustment"), false, "incl popover must have zero phantom plug row");
  assert.equal(exclLabels.includes("NB only adj"), false, "nb_only must not leak into excl category popover");
  assert.equal(inclLabels.includes("NB only adj"), false, "nb_only must not leak into incl category popover");

  // Meanwhile, nb_only still surfaces cleanly in synthetic extraRows under full_plan*
  const fp = computeCashBasisSeries({
    slicedData: {
      rollingMonthKeys: ["2027-01"],
      adjustmentItemsByMonth: { "2027-01": { cashConfInflow: allItems } },
    },
    basisKey: "full_plan",
    pipelineBasisKey: "weighted",
    exclOpeningNums: [0],
    exclNetNums: [1500],
    exclClosingNums: [1500],
    inclOpeningNums: [0],
    inclNetNums: [3000],
    inclClosingNums: [3000],
  });
  assert.equal(fp.closingNums[0], 7000); // 3000 + 4000 nb_only
  assert.ok(fp.extraRows.some((r) => r.label === "New business forecast adjustments" && r.rawValues[0] === 4000));
});
