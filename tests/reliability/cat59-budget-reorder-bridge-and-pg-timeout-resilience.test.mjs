import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { buildPureRelationalPhase9TenantFixture } from "./fixtures/format-v2-snapshots.mjs";

const {
  packDomainVectorsForStorage_,
  unpackDomainVectorsFromStorage_,
  serializeDomainVectorsForDag_,
  runPureRelationalCalculation,
  recalculateClientPureRelational,
} = await import("../../services/calcEngine/pureRelationalCalcEngine.js");

const {
  detectOutboundRowShiftHazard_,
  recordAuthorizedBridgeRowReorder,
  loadAuthorizedRowReordersByTab_,
  clearConsumedAuthorizedRowReorders_,
} = await import("../../services/clientSheetBridgeService.js");

const {
  createBoundedSupabaseFetch_,
  isRetryableSupabasePgErrorBody_,
} = await import("../../services/supabaseClient.js?bypassHarness=1");

const appRoot = path.resolve(process.cwd());

function buildBudgetShiftFixture({ includeOutsideSalaryShift = false, protectedFormulas = 0 } = {}) {
  const supaValues = Array.from({ length: 165 }, () => ["", ""]);
  const sheetValues = Array.from({ length: 165 }, () => ["", ""]);

  supaValues[58] = ["Alice", "Salary"];
  supaValues[59] = ["Bob", "Salary"];
  sheetValues[58] = ["Alice", "Salary"];
  sheetValues[59] = ["Bob", "Salary"];

  if (includeOutsideSalaryShift) {
    supaValues[59] = ["Charlie", "Salary"];
    supaValues[60] = ["Bob", "Salary"];
  }

  for (let i = 0; i < 6; i++) {
    const r0 = 149 + i;
    supaValues[r0] = [`Expense ${i + 1}`, "Expense"];
    const oldSheetIdx = 149 + ((i + 3) % 6);
    sheetValues[oldSheetIdx] = [`Expense ${i + 1}`, "Expense"];
  }

  const outboundCellChanges = [];
  for (let r0 = 149; r0 < 155; r0++) {
    outboundCellChanges.push({ row0: r0, col0: 0, oldVal: sheetValues[r0][0], newVal: supaValues[r0][0] });
  }
  if (includeOutsideSalaryShift) {
    outboundCellChanges.push({ row0: 59, col0: 0, oldVal: "Bob", newVal: "Charlie" });
    outboundCellChanges.push({ row0: 60, col0: 0, oldVal: "", newVal: "Bob" });
  }

  return {
    outboundCellChanges,
    formulaCellsProtectedCount: protectedFormulas,
    supaValues,
    sheetValues,
    executedPreDiffCoreCount: 0,
  };
}

function createMockClientsSupabase(initialMetadata = {}) {
  const row = { id: "client-uuid-adv", metadata: structuredClone(initialMetadata) };
  return {
    _row: row,
    from(table) {
      assert.equal(table, "clients");
      let pendingUpdate = null;
      return {
        select() {
          return this;
        },
        update(patch) {
          pendingUpdate = patch;
          return this;
        },
        eq(col, val) {
          assert.equal(col, "id");
          assert.equal(val, row.id);
          if (pendingUpdate) {
            row.metadata = structuredClone(pendingUpdate.metadata);
            pendingUpdate = null;
            return Promise.resolve({ error: null });
          }
          return this;
        },
        maybeSingle() {
          return Promise.resolve({ data: { metadata: structuredClone(row.metadata) }, error: null });
        },
      };
    },
  };
}

test("Cat59.1: detectOutboundRowShiftHazard_ honours active scoped Budget reorder permit while keeping out-of-band, expired, unpermitted, and formula-protected shifts blocked", () => {
  resetOfflineHarness();

  const futureIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const pastIso = new Date(Date.now() - 60 * 1000).toISOString();

  const baseFixture = buildBudgetShiftFixture();
  const withoutPermit = detectOutboundRowShiftHazard_("Budget", baseFixture);
  assert.equal(withoutPermit.tripped, true, "Unpermitted Budget shift must trip breaker");
  assert.equal(withoutPermit.authorizedReorderUsed, false);

  const expiredPermit = detectOutboundRowShiftHazard_("Budget", {
    ...baseFixture,
    authorizedRowReorder: { tabName: "Budget", minRow0: 148, maxRow0: 250, expiresAt: pastIso },
  });
  assert.equal(expiredPermit.tripped, true, "Expired reorder permit must still trip breaker");
  assert.equal(expiredPermit.authorizedReorderUsed, false);

  const validPermit = detectOutboundRowShiftHazard_("Budget", {
    ...baseFixture,
    authorizedRowReorder: { tabName: "Budget", minRow0: 148, maxRow0: 250, expiresAt: futureIso },
  });
  assert.equal(validPermit.tripped, false, "Valid permit covering all shifted Budget expense rows must allow write");
  assert.equal(validPermit.authorizedReorderUsed, true);
  assert.equal(validPermit.reason, "");

  const outOfBandFixture = buildBudgetShiftFixture({ includeOutsideSalaryShift: true });
  const outOfBandRes = detectOutboundRowShiftHazard_("Budget", {
    ...outOfBandFixture,
    authorizedRowReorder: { tabName: "Budget", minRow0: 148, maxRow0: 250, expiresAt: futureIso },
  });
  assert.equal(outOfBandRes.tripped, true, "Shift affecting rows outside permitted band must still trip breaker");
  assert.equal(outOfBandRes.authorizedReorderUsed, false);

  const formulaProtectedFixture = buildBudgetShiftFixture({ protectedFormulas: 1 });
  const formulaProtectedRes = detectOutboundRowShiftHazard_("Budget", {
    ...formulaProtectedFixture,
    authorizedRowReorder: { tabName: "Budget", minRow0: 148, maxRow0: 250, expiresAt: futureIso },
  });
  assert.equal(formulaProtectedRes.tripped, true, "Shift with formulaCellsProtectedCount > 0 must still trip breaker");
  assert.equal(formulaProtectedRes.authorizedReorderUsed, false);
});

test("Cat59.2: record/load/clearAuthorizedRowReorders lifecycle widens ranges, rejects disallowed tabs, preserves newer permits, and is wired before projection in budgetPmaService", async () => {
  resetOfflineHarness();

  const mockSb = createMockClientsSupabase({
    bridge_authorized_row_reorders: {
      Salaries: { minRow0: 3, maxRow0: 52, authorizedAt: "2026-12-09T00:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z" },
    },
  });

  const disallowed = await recordAuthorizedBridgeRowReorder(mockSb, "client-uuid-adv", {
    tabName: "Confirmed",
    minRow0: 1,
    maxRow0: 20,
  });
  assert.equal(disallowed.ok, false);

  const protoAttempt = await recordAuthorizedBridgeRowReorder(mockSb, "client-uuid-adv", {
    tabName: "__proto__",
    minRow0: 1,
    maxRow0: 5,
  });
  assert.equal(protoAttempt.ok, false);

  const rec1 = await recordAuthorizedBridgeRowReorder(mockSb, "client-uuid-adv", {
    tabName: "Budget",
    minRow0: 150,
    maxRow0: 210,
    reason: "drag_1",
  });
  assert.equal(rec1.ok, true);
  assert.equal(rec1.permit.minRow0, 150);
  assert.equal(rec1.permit.maxRow0, 210);

  const rec2 = await recordAuthorizedBridgeRowReorder(mockSb, "client-uuid-adv", {
    tabName: "Budget",
    minRow0: 148,
    maxRow0: 250,
    reason: "drag_2",
  });
  assert.equal(rec2.ok, true);
  assert.equal(rec2.permit.minRow0, 148);
  assert.equal(rec2.permit.maxRow0, 250);
  assert.notEqual(rec2.permit.authorizedAt, rec1.permit.authorizedAt);

  const loaded = await loadAuthorizedRowReordersByTab_(mockSb, "client-uuid-adv");
  assert.ok(loaded.activeByTab.Budget, "Active Budget permit must load");
  assert.equal(loaded.activeByTab.Salaries, undefined, "Non-allowlisted tabs must not load as permits");

  // Stale consume attempt with rec1's older authorizedAt must preserve rec2's newer permit
  await clearConsumedAuthorizedRowReorders_(mockSb, "client-uuid-adv", [
    { tabName: "Budget", authorizedAt: rec1.permit.authorizedAt },
  ]);
  assert.ok(mockSb._row.metadata.bridge_authorized_row_reorders?.Budget, "Stale clear must NOT erase newer mid-flight permit");

  // Matching consume attempt removes the Budget permit cleanly
  await clearConsumedAuthorizedRowReorders_(mockSb, "client-uuid-adv", [
    { tabName: "Budget", authorizedAt: rec2.permit.authorizedAt },
  ]);
  assert.equal(mockSb._row.metadata.bridge_authorized_row_reorders?.Budget, undefined);

  const budgetSrc = fs.readFileSync(path.join(appRoot, "services/budgetPmaService.js"), "utf8");
  const fnStart = budgetSrc.indexOf("export async function reorderBudgetExpenseRows");
  const fnSlice = budgetSrc.slice(fnStart, fnStart + 2500);
  const recIdx = fnSlice.indexOf("recordAuthorizedBridgeRowReorder(");
  const projIdx = fnSlice.indexOf("commitDirectRelationalProjectionToEngine_(");
  assert.ok(recIdx > 0 && projIdx > recIdx, "reorderBudgetExpenseRows must record permit BEFORE scheduling outbound bridge projection");
});

test("Cat59.3: createBoundedSupabaseFetch_ retries guaranteed-rolled-back Postgres errors safely without double-committing ambiguous write failures", async () => {
  resetOfflineHarness();

  assert.deepEqual(isRetryableSupabasePgErrorBody_('{"code":"57014","message":"canceling statement due to statement timeout"}'), {
    retryable: true,
    code: "57014",
  });
  assert.deepEqual(isRetryableSupabasePgErrorBody_('{"code":"40P01","message":"deadlock detected"}'), {
    retryable: true,
    code: "40P01",
  });
  assert.deepEqual(isRetryableSupabasePgErrorBody_('{"code":"23505","message":"duplicate key"}'), {
    retryable: false,
    code: "",
  });

  // 1. POST upsert retries on HTTP 500 57014 statement timeout and succeeds on attempt 2
  let postTimeoutCalls = 0;
  const fetchPostTimeout = createBoundedSupabaseFetch_(15000, {
    baseDelayMs: 5,
    sleepFn: async () => {},
    baseFetch: async () => {
      postTimeoutCalls++;
      if (postTimeoutCalls === 1) {
        return new Response(JSON.stringify({ code: "57014", message: "canceling statement due to statement timeout" }), { status: 500 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  const resTimeout = await fetchPostTimeout("https://example.supabase.co/rest/v1/pulse_calc_dag_states", { method: "POST", body: "{}" });
  assert.equal(resTimeout.status, 200);
  assert.equal(postTimeoutCalls, 2);

  // 2. POST retries on 40P01 deadlock, GET retries on 503
  let deadlockCalls = 0;
  const fetchDeadlock = createBoundedSupabaseFetch_(15000, {
    baseDelayMs: 5,
    sleepFn: async () => {},
    baseFetch: async () => {
      deadlockCalls++;
      if (deadlockCalls === 1) {
        return new Response('{"code":"40P01","message":"deadlock detected"}', { status: 500 });
      }
      return new Response("[]", { status: 200 });
    },
  });
  assert.equal((await fetchDeadlock("https://example.supabase.co/rest/v1/t", { method: "POST" })).status, 200);
  assert.equal(deadlockCalls, 2);

  let get503Calls = 0;
  const fetchGet503 = createBoundedSupabaseFetch_(15000, {
    baseDelayMs: 5,
    sleepFn: async () => {},
    baseFetch: async () => {
      get503Calls++;
      return get503Calls === 1 ? new Response("Service Unavailable", { status: 503 }) : new Response("[]", { status: 200 });
    },
  });
  assert.equal((await fetchGet503("https://example.supabase.co/rest/v1/t", { method: "GET" })).status, 200);
  assert.equal(get503Calls, 2);

  // 3. POST must NEVER retry on 502/503/504 gateway errors or TypeError (prevents duplicate mutations)
  let post503Calls = 0;
  const fetchPost503 = createBoundedSupabaseFetch_(15000, {
    baseDelayMs: 5,
    sleepFn: async () => {},
    baseFetch: async () => {
      post503Calls++;
      return new Response("Bad Gateway", { status: 503 });
    },
  });
  assert.equal((await fetchPost503("https://example.supabase.co/rest/v1/t", { method: "POST" })).status, 503);
  assert.equal(post503Calls, 1);

  let postNetErrCalls = 0;
  const fetchPostNetErr = createBoundedSupabaseFetch_(15000, {
    baseDelayMs: 5,
    sleepFn: async () => {},
    baseFetch: async () => {
      postNetErrCalls++;
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(() => fetchPostNetErr("https://example.supabase.co/rest/v1/t", { method: "POST" }), /fetch failed/);
  assert.equal(postNetErrCalls, 1);

  // 4. 4xx never retries; maxRetries caps attempts at 3 (1 initial + 2 retries); aborted signal never retries
  let err409Calls = 0;
  const fetch409 = createBoundedSupabaseFetch_(15000, {
    baseDelayMs: 5,
    sleepFn: async () => {},
    baseFetch: async () => {
      err409Calls++;
      return new Response('{"code":"23505"}', { status: 409 });
    },
  });
  assert.equal((await fetch409("https://example.supabase.co/rest/v1/t", { method: "POST" })).status, 409);
  assert.equal(err409Calls, 1);

  let maxCapCalls = 0;
  const fetchMaxCap = createBoundedSupabaseFetch_(15000, {
    maxRetries: 2,
    baseDelayMs: 5,
    sleepFn: async () => {},
    baseFetch: async () => {
      maxCapCalls++;
      return new Response('{"code":"57014"}', { status: 500 });
    },
  });
  assert.equal((await fetchMaxCap("https://example.supabase.co/rest/v1/t", { method: "GET" })).status, 500);
  assert.equal(maxCapCalls, 3);

  const ac = new AbortController();
  ac.abort();
  let abortedCalls = 0;
  const fetchAborted = createBoundedSupabaseFetch_(15000, {
    baseDelayMs: 5,
    sleepFn: async () => {},
    baseFetch: async () => {
      abortedCalls++;
      return new Response('{"code":"57014"}', { status: 500 });
    },
  });
  assert.equal((await fetchAborted("https://example.supabase.co/rest/v1/t", { method: "GET", signal: ac.signal })).status, 500);
  assert.equal(abortedCalls, 1);
});

test("Cat59.4: Contention smoothing contracts in pureRelationalCalcEngine, relationalProactiveService, and cron", () => {
  resetOfflineHarness();

  const calcSrc = readModuleFamilySource(appRoot, "services/calcEngine/pureRelationalCalcEngine.js");
  const persistIdx = calcSrc.indexOf("async function persistStage5ContinuousArtifacts_");
  const persistEnd = calcSrc.indexOf("export async function recalculateClientPureRelational", persistIdx);
  const persistBlock = calcSrc.slice(persistIdx, persistEnd);
  const seriesWriteIdx = persistBlock.search(/upsertInChunks_\(\s*supabase,\s*"pulse_metric_series"/);
  const dagWriteIdx = persistBlock.search(/upsertInChunks_\(\s*supabase,\s*"pulse_calc_dag_states"/);
  assert.ok(seriesWriteIdx > 0 && dagWriteIdx > seriesWriteIdx, "pulse_calc_dag_states must persist sequentially AFTER pulse_metric_series");
  assert.match(calcSrc, /CHUNK_SIZE\s*=\s*300/, "upsertInChunks_ must use bounded 300-row chunks");

  const proSrc = fs.readFileSync(path.join(appRoot, "services/relationalProactiveService.js"), "utf8");
  const proFnStart = proSrc.indexOf("export async function preloadClientRelationalProactiveBundle");
  const proBlock = proSrc.slice(proFnStart, proFnStart + 6500);
  assert.match(proBlock, /Wave 1/);
  assert.match(proBlock, /Wave 2/);
  assert.match(proBlock, /Wave 3/);

  const cronSrc = fs.readFileSync(path.join(appRoot, "pages/api/cron.js"), "utf8");
  const helperStart = cronSrc.indexOf("async function waitForQuietWindowBeforeIntegrity_");
  const helperBlock = cronSrc.slice(helperStart, helperStart + 900);
  assert.match(helperBlock, /MASTER_SYNC_INFLIGHT_KEY/);
  assert.match(helperBlock, /SHEET_BRIDGE_INFLIGHT_KEY/);
  assert.match(helperBlock, /PARITY_MONITOR_INFLIGHT_KEY/);
  const intStart = cronSrc.indexOf("if (integrityInflightAcquired)");
  const intBlock = cronSrc.slice(intStart, intStart + 1500);
  assert.match(intBlock, /waitForQuietWindowBeforeIntegrity_/);
  assert.match(cronSrc.slice(cronSrc.indexOf("if (onlyIntegrityCheck)"), cronSrc.indexOf("if (onlyIntegrityCheck)") + 600), /waitForQuietWindowBeforeIntegrity_/);
});

test("Cat59.5: packDomainVectorsForStorage_ and unpackDomainVectorsFromStorage_ losslessly compress domain_vectors with backward-compatible pass-through across readers", () => {
  resetOfflineHarness();

  const plain = {
    v: 2,
    totalMonths: 36,
    fyStartIso: "2025-04-01",
    windowOffsetMonths: 0,
    allowRunRateContinuation: false,
    sheetBridgeMode: "live",
    confirmedVectors: Array.from({ length: 400 }, (_, i) => ({
      jobId: `job-${i}`,
      customerName: `Client ${(i % 15) + 1}`,
      jobName: `Retainer Project ${(i % 10) + 1}`,
      revenue: 12000 + (i % 7) * 500,
      directCosts: 3000 + (i % 5) * 250,
      splitMapObj: { "apr-25": 1000, "may-25": 1000, "jun-25": 1000 },
      invoiceStreams: [{ amount: 12000, invoice_ref: `INV-${1000 + i}`, send_date: "2025-04-15" }],
    })),
    outgoingsResult: {
      rowValuesBySheetNumObj: { 12: [100, 200, 300] },
    },
  };

  const plainJsonLen = JSON.stringify(plain).length;
  const packed = packDomainVectorsForStorage_(plain);
  const packedJsonLen = JSON.stringify(packed).length;

  assert.equal(packed.v, 2, "Top-level schema version v must remain readable directly from JSONB");
  assert.equal(packed.encoding, "gzip+base64");
  assert.equal(typeof packed.gz, "string");
  assert.ok(
    packedJsonLen < plainJsonLen * 0.3,
    `Expected >70% size reduction for packed domain_vectors (plain=${plainJsonLen}, packed=${packedJsonLen})`
  );

  // Simulate DB JSONB round-trip & verify 100% lossless unpack + idempotent re-pack
  const roundTrippedPacked = JSON.parse(JSON.stringify(packed));
  const unpacked = unpackDomainVectorsFromStorage_(roundTrippedPacked);
  assert.deepEqual(unpacked, plain, "Unpacked domain_vectors must match original 100% losslessly");
  assert.strictEqual(packDomainVectorsForStorage_(roundTrippedPacked), roundTrippedPacked, "Packing an already-packed object must be a no-op");

  // Backward compatibility: legacy uncompressed objects pass through untouched; corrupt envelopes return null
  assert.deepEqual(unpackDomainVectorsFromStorage_(plain), plain);
  assert.equal(unpackDomainVectorsFromStorage_({ v: 2, encoding: "gzip+base64", gz: "not-valid-gzip!!!" }), null);
  assert.equal(unpackDomainVectorsFromStorage_(null), null);

  // Verify runPureRelationalCalculation consumes packed _dagState.domain_vectors transparently
  const fixture = buildPureRelationalPhase9TenantFixture();
  const baseInputs = {
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    clientRow: fixture.tables.clients[0],
    tenantKeyInfo: fixture.tables.tenant_key_info[0],
    jobs: fixture.tables.pulse_jobs,
    invoices: fixture.tables.pulse_job_invoices,
    expenses: fixture.tables.pulse_job_expenses,
    employees: fixture.tables.pulse_employees,
    outgoingItems: fixture.tables.pulse_outgoing_items,
    budgetItems: fixture.tables.pulse_budget_items,
    nbToFindRow: fixture.tables.pulse_nb_to_find[0],
    plLines: fixture.tables.accounting_pl_lines || [],
    statementInputs: {},
    cashAdjustments: [],
    vatPeriodActuals: [],
  };
  const fullCalc = runPureRelationalCalculation(baseInputs);
  const packedCalcDv = JSON.parse(
    JSON.stringify(packDomainVectorsForStorage_(serializeDomainVectorsForDag_({ inputs: baseInputs, result: fullCalc })))
  );
  const partialFromPacked = runPureRelationalCalculation(
    { ...baseInputs, _dagState: { domain_vectors: packedCalcDv } },
    { dirtyDomains: ["pipeline"] }
  );
  assert.deepEqual(partialFromPacked.calcsRollups, fullCalc.calcsRollups, "Packed gzip DAG envelope must hydrate identically in runPureRelationalCalculation");

  // Verify all server readers decode via unpackDomainVectorsFromStorage_
  for (const relPath of [
    "services/calcEngine/pureRelationalCalcEngine.js",
    "services/metricSeriesService.js",
    "services/profitShareContextHelper.js",
  ]) {
    const src = fs.readFileSync(path.join(appRoot, relPath), "utf8");
    assert.match(src, /unpackDomainVectorsFromStorage_\(/, `${relPath} must use unpackDomainVectorsFromStorage_`);
  }
});

test("Cat59.6: pulse_calc_dag_states 57014 statement timeout is non-fatal after core metric series persist, while other DB errors still reject", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const harness = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
  });

  // Inject Postgres 57014 statement timeout ONLY on pulse_calc_dag_states upsert
  harness.supabase.__failNext({
    table: "pulse_calc_dag_states",
    op: "upsert",
    remaining: 1,
    error: { code: "57014", message: "canceling statement due to statement timeout" },
  });

  const timeoutRes = await recalculateClientPureRelational({
    clientId: fixture.clientId,
    clientName: fixture.clientName,
    persist: true,
    forceFull: true,
  });
  assert.equal(timeoutRes.persisted, true);
  assert.equal(timeoutRes.counts.dagStateUpdated, false, "57014 DAG cache timeout must degrade gracefully to dagStateUpdated=false");
  assert.ok(harness.supabase.__getRows("pulse_metric_series").length > 0, "Core pulse_metric_series rows must still be persisted");

  // Non-timeout DB error (e.g. 42501 permission denied) must still reject loudly
  harness.supabase.__failNext({
    table: "pulse_calc_dag_states",
    op: "upsert",
    remaining: 1,
    error: { code: "42501", message: "permission denied for table pulse_calc_dag_states" },
  });

  await assert.rejects(
    () =>
      recalculateClientPureRelational({
        clientId: fixture.clientId,
        clientName: fixture.clientName,
        persist: true,
        forceFull: true,
      }),
    /permission denied for table pulse_calc_dag_states/
  );
});
