import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file:") &&
      !context.parentURL.includes("/node_modules/")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const jsCandidate = path.resolve(parentDir, `${specifier}.js`);
      if (fs.existsSync(jsCandidate)) {
        return nextResolve(pathToFileURL(jsCandidate).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { resetOfflineHarness, createMockReqRes } = await import("./helpers/offline-harness.mjs");
const { buildPureRelationalPhase9TenantFixture, makeSyntheticUuid } = await import("./fixtures/format-v2-snapshots.mjs");

const { redisClient, withRedisTimeout } = await import("../../services/redisClient.js");
const { checkRateLimit, _resetMemoryRateLimitForTest } = await import("../../services/authService.js");
const {
  ASSIGNED_EXPENSE_TTL_MS,
  filterActiveAssignedEntries_,
  removeAssignedExpensesFromState_,
  handleGetAssignedExpenses,
  handlePruneAssignedExpenses,
  handleRemoveAssignedExpense,
} = await import("../../services/workspacesShared.js");
const { reopenUnassignedAlertsInMemory } = await import("../../services/alertState.js");
const { reconcileJobPureEntityAdapter_ } = await import("../../services/relationalJobWriteEngine.js");
const { resolveSupabaseSheetContext, invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");

function makeHarness({ controlPlaneSource = "supabase", supabaseSeed = {} } = {}) {
  invalidateSheetContextCache();
  invalidateTenantKeyInfoCache();
  invalidateClientRelationalFinancialsCache();
  invalidateClientYmLookupsCache();
  const h = resetOfflineHarness({ controlPlaneSource, supabaseSeed });
  return h;
}

test("Cat36 (1): filterActiveAssignedEntries_ and handleGetAssignedExpenses enforce 15m TTL and self-clean stale entries", async () => {
  const now = Date.now();
  const freshIso = new Date(now - 2 * 60 * 1000).toISOString();
  const expiredIso = new Date(now - ASSIGNED_EXPENSE_TTL_MS - 60 * 1000).toISOString();

  const filtered = filterActiveAssignedEntries_(
    [
      { clientName: "Incredibble", appId: "#7566", assignedAt: expiredIso },
      { clientName: "Incredibble", appId: "#7556-L0001", assignedAt: freshIso },
      { clientName: "The Anteroom", appId: "0008", assignedAt: "bad-date" },
    ],
    now
  );
  assert.deepEqual(filtered, [
    { clientName: "Incredibble", appId: "7556-L0001", assignedAt: freshIso },
  ]);

  const { supabase } = makeHarness({
    supabaseSeed: {
      system_config: [
        {
          key: "assigned_expenses_state",
          value: {
            entries: [
              { clientName: "Incredibble", appId: "7566", assignedAt: expiredIso },
              { clientName: "Incredibble", appId: "7556-L0001", assignedAt: freshIso },
              { clientName: "The Anteroom", appId: "0008", assignedAt: expiredIso },
            ],
            seededAt: expiredIso,
            updatedAt: expiredIso,
          },
        },
      ],
    },
  });

  const { req, res } = createMockReqRes({
    body: { bypassCache: true },
  });
  await handleGetAssignedExpenses(req, res, null);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.deepEqual(res.body.assignedByClient, {
    Incredibble: ["7556-L0001"],
  });

  const persisted = supabase.__tables.get("system_config").find((r) => r.key === "assigned_expenses_state");
  assert.equal(persisted.value.entries.length, 1);
  assert.equal(persisted.value.entries[0].appId, "7556-L0001");
});

test("Cat36 (2): handlePruneAssignedExpenses drops expired entries even when ID still appears in validAppIds", async () => {
  const now = Date.now();
  const expiredIso = new Date(now - ASSIGNED_EXPENSE_TTL_MS - 10_000).toISOString();
  const freshIso = new Date(now - 60_000).toISOString();

  const { supabase } = makeHarness({
    supabaseSeed: {
      system_config: [
        {
          key: "assigned_expenses_state",
          value: {
            entries: [
              { clientName: "Incredibble", appId: "7566", assignedAt: expiredIso },
              { clientName: "Incredibble", appId: "7556-L0001", assignedAt: freshIso },
            ],
            seededAt: expiredIso,
            updatedAt: expiredIso,
          },
        },
      ],
    },
  });

  const { req, res } = createMockReqRes({
    body: {
      clientName: "Incredibble",
      validAppIds: ["7566", "7556-L0001"],
    },
  });
  await handlePruneAssignedExpenses(req, res, null);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.removed, 1);

  const persisted = supabase.__tables.get("system_config").find((r) => r.key === "assigned_expenses_state");
  assert.deepEqual(persisted.value.entries.map((e) => e.appId), ["7556-L0001"]);
});

test("Cat36 (3): handleRemoveAssignedExpense & reopenUnassignedAlertsInMemory clear assigned_expenses_state and enforce auth", async () => {
  const now = Date.now();
  const freshIso = new Date(now - 30_000).toISOString();

  const { supabase } = makeHarness({
    supabaseSeed: {
      system_config: [
        {
          key: "assigned_expenses_state",
          value: {
            entries: [
              { clientName: "Incredibble", appId: "7566", assignedAt: freshIso },
              { clientName: "ANRPR", appId: "4155", assignedAt: freshIso },
            ],
            seededAt: freshIso,
            updatedAt: freshIso,
          },
        },
      ],
    },
  });

  // Unauthorized client access rejected
  const unauth = createMockReqRes({
    body: { clientName: "Incredibble", appIds: ["7566"] },
    sessionUser: { email: "cm@example.com", isAdmin: false, assignedClients: ["OtherClient"] },
  });
  await handleRemoveAssignedExpense(unauth.req, unauth.res, null);
  assert.equal(unauth.res.statusCode, 403);

  // Batch size bound enforced
  const tooMany = createMockReqRes({
    body: { clientName: "Incredibble", appIds: Array.from({ length: 101 }, (_, i) => `id-${i}`) },
  });
  await handleRemoveAssignedExpense(tooMany.req, tooMany.res, null);
  assert.equal(tooMany.res.statusCode, 400);

  // Authorized removal clears Incredibble 7566 immediately
  const ok = createMockReqRes({
    body: { clientName: "Incredibble", appIds: ["#7566"] },
    sessionUser: { email: "admin@example.com", isAdmin: true, assignedClients: "*" },
  });
  await handleRemoveAssignedExpense(ok.req, ok.res, null);
  assert.equal(ok.res.statusCode, 200);
  assert.equal(ok.res.body.removed, 1);

  let persisted = supabase.__tables.get("system_config").find((r) => r.key === "assigned_expenses_state");
  assert.deepEqual(persisted.value.entries.map((e) => `${e.clientName}:${e.appId}`), ["ANRPR:4155"]);

  // Reopening an alert on ANRPR 4155 clears it from assigned_expenses_state too
  await reopenUnassignedAlertsInMemory(null, {
    clientName: "ANRPR",
    expenseIds: ["4155"],
  });
  persisted = supabase.__tables.get("system_config").find((r) => r.key === "assigned_expenses_state");
  assert.equal(persisted.value.entries.length, 0);

  const directRemove = await removeAssignedExpensesFromState_({
    clientName: "ANRPR",
    appIds: ["nonexistent"],
  });
  assert.equal(directRemove.removed, 0);
});

test("Cat36 (4): withRedisTimeout fails fast on stalled Redis sockets and checkRateLimit falls back to memory", async () => {
  await assert.rejects(
    withRedisTimeout(new Promise(() => {}), 60, "stalled_op"),
    /timed out after 60ms/i
  );

  _resetMemoryRateLimitForTest();
  redisClient.__reset({ isOpen: true });
  const origEval = redisClient.eval;
  const origIncr = redisClient.incr;
  try {
    // Force eval to return 0 so incr path runs, and make incr throw timeout-like error
    redisClient.eval = async () => 0;
    redisClient.incr = async () => {
      throw new Error("Redis rate_limit_incr timed out after 2500ms");
    };
    const r1 = await checkRateLimit("cat36_timeout_rl", "127.0.0.1", 1, 60);
    const r2 = await checkRateLimit("cat36_timeout_rl", "127.0.0.1", 1, 60);
    assert.equal(r1.allowed, true);
    assert.equal(r2.allowed, false);
  } finally {
    redisClient.eval = origEval;
    redisClient.incr = origIncr;
    _resetMemoryRateLimitForTest();
    redisClient.__reset({ isOpen: true });
  }
});

test("Cat36 (5): reconcileJobPureEntityAdapter_ shifts row-anchored formulas (=AG54) before compiling and restores real row coordinates", async () => {
  const fixture = buildPureRelationalPhase9TenantFixture();
  const baseClient = fixture.tables.clients[0];
  const row54JobId = makeSyntheticUuid(9054);
  const invId = makeSyntheticUuid(9154);
  const expId = makeSyntheticUuid(9254);

  const clonedTables = JSON.parse(JSON.stringify(fixture.tables));
  clonedTables.clients = [
    {
      ...baseClient,
      stage2_write_mode: "pure_entity",
      metadata: {
        ...(baseClient.metadata || {}),
        stage1_read_mode: "pure_entity",
        phase8_mode: "pure_relational",
        phase9_calc_mode: "pure_relational",
        jobs_write_mode: "relational_direct",
        grid_storage_retired: true,
        sheet_bridge_mode: "off",
      },
    },
  ];
  const row54Job = {
    id: row54JobId,
    client_id: baseClient.id,
    client_name: baseClient.client_name,
    tab_type: "confirmed",
    retainer_series_id: null,
    retainer_period_ym: "2026-12",
    sort_order: 5400,
    sheet_row_num: 54,
    sheet_child_row_count: 0,
    customer_name: "Yondr | Editorial",
    job_name: "Editorial work - Dec 2026",
    project_code: "",
    lead_owner: "",
    date_confirmed: "",
    lead_source: "",
    uneven_split: "[VarRetainer] Editorial work | baseRev:4170 | baseDC:2250 | end:31-Dec-2050 | day:28",
    revenue: 2140,
    direct_costs: 800,
    recharged_expenses: 0,
    vat_applicable: "Yes",
    job_type: "Retainer",
    product_line: "",
    start_date: "1-Dec-26",
    end_date: "31-Dec-26",
    no_end_date: false,
    likelihood_pct: null,
    copied_to_confirmed: "",
    is_job_costing: false,
    raw_scalars: { 0: "Yondr | Editorial", 1: "Editorial work - Dec 2026", 32: 2140, 33: 800, 34: "Yes", 35: "Retainer", 37: 46357, 38: 46387 },
    custom_formulas: {},
    field_formulas: {},
    semantic_formulas: {},
    extra_fields: {},
    cell_notes: {},
    field_notes: {},
  };
  const row54Inv = {
    id: invId,
    client_id: baseClient.id,
    client_name: baseClient.client_name,
    job_id: row54JobId,
    accounting_invoice_id: null,
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    amount: 2140,
    invoice_ref: "",
    send_date: "28-Dec-26",
    days_to_pay: 30,
    status: "",
    of_which_recharged: 0,
    cost_month: "",
    description: "",
    is_placeholder: true,
    raw_cells: [2140, "", 46384, 30, "", "", ""],
    custom_formulas: { 0: "=AG54" },
    field_formulas: {},
    semantic_formulas: { amount: "=@{job.revenue}" },
    cell_notes: {},
    field_notes: {},
  };
  const row54Exp = {
    id: expId,
    client_id: baseClient.id,
    client_name: baseClient.client_name,
    job_id: row54JobId,
    accounting_direct_cost_id: null,
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    description: "Placeholder Entry - Project Direct Cost",
    amount: 800,
    vat_applicable: "No",
    received_date: "15-Dec-26",
    days_to_pay: 30,
    status: "",
    external_app_id: "PLACE-EXP-Dec-26-9670",
    is_placeholder: true,
    raw_cells: ["Placeholder Entry - Project Direct Cost", 800, "No", 46371, 30, "", "PLACE-EXP-Dec-26-9670"],
    custom_formulas: {},
    field_formulas: {},
    semantic_formulas: {},
    cell_notes: {},
    field_notes: {},
  };

  clonedTables.pulse_jobs = [row54Job];
  clonedTables.pulse_job_invoices = [row54Inv];
  clonedTables.pulse_job_expenses = [row54Exp];
  clonedTables.pulse_sheet_bridge_layout_map = [
    {
      id: makeSyntheticUuid(9354),
      client_id: baseClient.id,
      client_name: baseClient.client_name,
      tab_name: "Confirmed",
      entity_type: "job",
      entity_id: row54JobId,
      parent_entity_id: null,
      sheet_row_num: 54,
      child_row_count: 0,
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: {},
      sheet_cell_notes: {},
    },
  ];

  const { supabase } = makeHarness({ supabaseSeed: clonedTables });
  const sbCtx = await resolveSupabaseSheetContext({ clientName: baseClient.client_name });

  await reconcileJobPureEntityAdapter_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    job: row54Job,
    normalizeKind: "expense",
    tolerances: { expenseMonthsTolerance: 2, defaultDaysToPay: 30, expenseLogicMode: "50-50", retainerExpenseDay: 28 },
    skipCommit: true,
    skipBridgeSync: true,
    mutateProjectedGridFn: async ({ writeCell }) => {
      const vals = ["Lauren Senger", 612.97, "No", "1-Dec-26", 30, "Received", "7566"];
      for (let k = 0; k < 7; k++) writeCell(1, 75 + k, vals[k]);
      return {};
    },
  });

  const savedInv = supabase.__tables.get("pulse_job_invoices").find((i) => i.id === invId);
  assert.ok(savedInv, "Placeholder invoice should remain persisted");
  assert.equal(savedInv.semantic_formulas?.amount, "=@{job.revenue}", "Row-anchored semantic formula must survive isolated row-2 compilation");
  assert.equal(savedInv.custom_formulas?.["0"], "=AG54", "Original real sheet row coordinate (=AG54) must be restored after isolated compilation");
});

test("Cat36 (6): Frontend & backend source contracts prevent premature markClientCleared, hung fetches, and stale return-to-inbox suppression", () => {
  const outgoingsExt = fs.readFileSync(path.join(ROOT, "components/outgoings/ContractorsRoleExtensions.jsx"), "utf8");
  const portalOutView = readModuleFamilySource(ROOT, "components/portal/PortalOutgoingsView.jsx");
  assert.match(portalOutView, /if \(isPlacingBill\) return;/, "Placement runner must guard against overlapping bill placements");
  assert.match(outgoingsExt, /new AbortController\(\)/, "executeMonthlyContractorBillPlacement must enforce a client timeout");
  assert.match(portalOutView, /onReturnToInbox[\s\S]{0,600}handleReturnContractorBillToInbox/, "Returning expense to inbox must clear assigned IDs");
  assert.match(portalOutView, /removeAssignedAppId/, "handleReturnContractorBillToInbox must call removeAssignedAppId");

  const useOutgoingsSrc = fs.readFileSync(path.join(ROOT, "hooks/useOutgoings.js"), "utf8");
  assert.match(useOutgoingsSrc, /isExpAssignedInSet/, "Cached inbox initialization must filter consistently against assigned IDs");

  const useAppGlobalsSrc = fs.readFileSync(path.join(ROOT, "hooks/useAppGlobals.js"), "utf8");
  assert.match(useAppGlobalsSrc, /action:\s*"remove_assigned_expense"/, "removeAssignedAppId must notify backend remove_assigned_expense");

  const redisSrc = fs.readFileSync(path.join(ROOT, "services/redisClient.js"), "utf8");
  assert.match(redisSrc, /pingInterval:\s*30000/, "Redis client should configure pingInterval");
  assert.match(redisSrc, /export async function withRedisTimeout/, "Redis client must export withRedisTimeout");

  const sbSrc = fs.readFileSync(path.join(ROOT, "services/supabaseClient.js"), "utf8");
  assert.match(sbSrc, /createBoundedSupabaseFetch_/, "Supabase client must bound fetch requests with AbortSignal.timeout");
});
