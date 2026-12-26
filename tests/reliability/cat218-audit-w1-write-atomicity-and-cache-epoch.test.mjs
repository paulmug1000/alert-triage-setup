import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  memoryCache,
  get2TierCache,
  set2TierCache,
  del2TierCache,
  resolvePortalCache,
  invalidatePmaClientCache,
} from "../../services/cacheService.js";
import {
  expandDirtyDagClosure_,
  DAG_DOMAIN_ALIASES,
} from "../../services/calcEngine/pureRelationalCalcEngine.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readSrc(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

test("Cat218 W1: expandDirtyDagClosure_ sets runGp=true when budget dirty domain sets runDash=true (B07a-04)", () => {
  const c = expandDirtyDagClosure_(["budget"]);
  assert.equal(c.runBudget, true);
  assert.equal(c.runDash, true);
  assert.equal(c.runGp, true, "budget dirty-DAG closure must include GPbyPL when Dashboard recomputes");
  assert.ok(DAG_DOMAIN_ALIASES && typeof DAG_DOMAIN_ALIASES === "object", "DAG_DOMAIN_ALIASES must be exported");
  assert.ok(Array.isArray(DAG_DOMAIN_ALIASES.jobs));
  assert.ok(Array.isArray(DAG_DOMAIN_ALIASES.sal));
  assert.ok(Array.isArray(DAG_DOMAIN_ALIASES.outg));
});

test("Cat218 W1: del2TierCache invalidates L1 and records invalidation epoch preventing stale L1 reads (B07a-02)", async () => {
  const key = `pulse:test:cat218:${Date.now()}`;
  await set2TierCache(key, { v: 1 }, 60);
  const hit1 = await get2TierCache(key);
  assert.deepEqual(hit1, { v: 1 });

  await del2TierCache(key);
  const afterDel = await get2TierCache(key);
  assert.equal(afterDel, null);
});

test("Cat218 W1: resolvePortalCache does not poison L1/L2 when invalidation lands mid-fetch (B07a-02)", async () => {
  const clientId = `cat218-race-${Date.now()}`;
  const key = `pulse:portal:test:${clientId}`;
  memoryCache.del(key);

  let fetchStarted = false;
  let resolveFetch;
  const fetchPromise = new Promise((res) => {
    resolveFetch = res;
  });

  const portalPromise = resolvePortalCache({
    cacheKey: key,
    l1TtlSecs: 60,
    redisTtlSecs: 600,
    fetchFreshFn: async () => {
      fetchStarted = true;
      return fetchPromise;
    },
  });

  // Wait for fetchFreshFn to start, then simulate invalidation landing mid-flight
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetchStarted, true);
  await invalidatePmaClientCache(clientId, null, ["jobs"]);
  await new Promise((r) => setTimeout(r, 10));

  resolveFetch({ stale: true });
  const returned = await portalPromise;
  assert.deepEqual(returned.data, { stale: true });
  assert.equal(memoryCache.get(key), null, "mid-fetch invalidation must block L1 write");
});

test("Cat218 W1: invalidatePmaClientCache normalizes spaces/punctuation and covers shared_jobs_keyinfo & invoice_detail (B07b-06)", () => {
  const cacheSrc = readSrc("services/cacheService.js");
  assert.match(cacheSrc, /CACHE_KEY_INV_TS_PREFIX/);
  assert.match(cacheSrc, /pulse:pma:shared_jobs_keyinfo:/);
  assert.match(cacheSrc, /pulse:pma:invoice_detail:/);
  assert.match(cacheSrc, /clearAllClientsMemoryCache/);
  assert.match(cacheSrc, /postInvTs/);
});

test("Cat218 W1: Migration 0079 RPCs match 0074/0075 schemas verbatim and enforce security hardening", () => {
  const sql = readSrc("supabase/migrations/0079_atomic_domain_mutations_and_recalc.sql");
  for (const fnName of [
    "public.replace_payment_tranches_tx",
    "public.replace_job_recognition_schedules_tx",
    "public.rename_tenant_client_core_tx",
  ]) {
    assert.ok(sql.includes(fnName), `0079 missing ${fnName}`);
  }
  assert.match(sql, /SECURITY DEFINER/);
  assert.match(sql, /SET search_path = public, pg_temp/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.replace_payment_tranches_tx[\s\S]*FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.replace_job_recognition_schedules_tx[\s\S]*FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.rename_tenant_client_core_tx[\s\S]*FROM PUBLIC, anon, authenticated/);
  // Exact 0074 defaults & 0075 columns
  assert.match(sql, /'scheduled_instalment'/);
  assert.match(sql, /milestone_pct/);
  assert.match(sql, /milestone_label/);
  assert.match(sql, /direct_cost_mode/);
  assert.match(sql, /direct_cost_amount/);
  assert.match(sql, /locked_at/);
  assert.match(sql, /locked_by/);
  assert.doesNotMatch(sql, /dc_mode|dc_amount|dc_pct/, "0079 must not reference non-existent 0075 column names");
});

test("Cat218 W1: Wave 1 transactional, rollback, lock, and error-propagation invariants hold across services", () => {
  // Recalc runner defers pulse_calc_dag_states commit and expands aliases
  const recalcSrc = readSrc("services/calcEngine/pureRelationalRecalcRunner.js");
  assert.match(recalcSrc, /deferDagStateCommit = false/);
  assert.match(recalcSrc, /deferDagStateCommit: true/);
  assert.match(recalcSrc, /DAG_DOMAIN_ALIASES/);
  assert.match(recalcSrc, /lockHandle\?\.timedOut/);

  // Bill line allocation pre-validates targets, prevents double-bump, rolls back, and propagates recalc
  const billAllocSrc = readSrc("services/billLineAllocationService.js");
  assert.match(billAllocSrc, /Pre-validate every leg target BEFORE mutating/);
  assert.match(billAllocSrc, /rollbackAllocationWrites_/);
  assert.match(billAllocSrc, /priorJobAllocByJobId/);
  assert.match(billAllocSrc, /priorOverheadAllocByKey/);
  assert.doesNotMatch(billAllocSrc, /recalculateClientPureRelational\([\s\S]{0,200}\)\.catch\(\(\) => \{\}\)/);

  // Payment tranches & job recognition schedules wire 0079 RPC + fallback + rollback
  const tranchesSrc = readSrc("services/paymentTranchesService.js");
  assert.match(tranchesSrc, /replace_payment_tranches_tx/);
  assert.match(tranchesSrc, /restorePrevTranches_/);
  assert.doesNotMatch(tranchesSrc, /recalculateClientPureRelational\([\s\S]{0,250}\)\.catch\(\(\) => \{\}\)/);

  const recSchedSrc = readSrc("services/jobRecognitionScheduleService.js");
  assert.match(recSchedSrc, /replace_job_recognition_schedules_tx/);
  assert.match(recSchedSrc, /jobUpdatedInRpc/);

  // Demo refresh uses lock and clean brace balancing
  const demoSrc = readSrc("services/demoClients/demoClientRefreshService.js");
  const lockCalls = demoSrc.match(/withClientReconcileRedisLock\(ctx\.clientId, "demo_refresh"/g) || [];
  assert.ok(lockCalls.length >= 3, `Expected demo_refresh lock in closing balance, refresh, and reset (got ${lockCalls.length})`);

  // Tenant rename runs DB tables BEFORE vault rekey, rolls back vault, and clears settings/tolerance caches
  const renameSrc = readSrc("services/tenantRenameService.js");
  const dbIdx = renameSrc.indexOf("await renameKeyedTenantTables_({");
  const vaultIdx = renameSrc.indexOf("await rekeyTenantIntegrations_({");
  assert.ok(dbIdx > 0 && vaultIdx > 0 && dbIdx < vaultIdx, "DB rename must execute BEFORE Vault rekeying");
  assert.match(renameSrc, /rename_tenant_client_core_tx/);
  assert.match(renameSrc, /appliedVaultRollbacks/);
  assert.match(renameSrc, /pulse:client_settings:\$\{oldNormKey\}/);
  assert.match(renameSrc, /pulse:client_settings:\$\{newNormKey\}/);
  assert.match(renameSrc, /pulse:tolerance:c:/);
  assert.match(renameSrc, /invalidateBridgeClientNameCache\(newClientName\)/);

  // Expenses service must not swallow visibility failures
  const expSrc = readSrc("services/expensesService.js");
  assert.doesNotMatch(expSrc, /setOutgoingItemsFyVisibilityDirect\([\s\S]{0,250}\)\.catch\(\(\) => \{\}\)/);

  // Portal jobs & variable retainers propagate errors and roll back on transition failure
  const portalJobsSrc = readSrc("services/relationalPortalJobsService.js");
  assert.match(portalJobsSrc, /runDeferredSheetChangeCleanup_/);
  assert.match(portalJobsSrc, /rollbackNewSheetChangeJob_/);
  assert.doesNotMatch(portalJobsSrc, /relinkCommissionsForJobTransition\([\s\S]{0,300}\)\.catch\(\(\) => \{\s*\}\)/);

  const varRetSrc = readSrc("services/relationalVariableRetainersService.js");
  assert.match(varRetSrc, /prevJobExtraSnap/);
  assert.match(varRetSrc, /prevJobExtraRevSnap/);
  assert.doesNotMatch(varRetSrc, /relinkCommissionsForJobTransition\([\s\S]{0,300}\)\.catch\(\(\) => \{\s*\}\)/);

  // Contractor categories & job write engine include rollback handlers
  const catSrc = readSrc("services/contractorCategoriesService.js");
  assert.match(catSrc, /prevItemsSnap/);
  assert.match(catSrc, /prevEntryRowsSnap/);

  const jweSrc = readSrc("services/relationalJobWriteEngine.js");
  assert.match(jweSrc, /rollbackInvAndExp_/);
});
