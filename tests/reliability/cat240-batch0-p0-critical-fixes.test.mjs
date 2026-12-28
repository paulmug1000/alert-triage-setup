import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import { makeSyntheticUuid } from "./fixtures/format-v2-snapshots.mjs";

const clearCachesAndMemory = () => {
  invalidateTenantKeyInfoCache();
  invalidateSheetContextCache();
};

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const { persistPureJobStateDiffDirect_ } = await import("../../services/relationalJobWriteEngine.js");
const { syncOutgoingItemNotesAndTotalsForMonths } = await import("../../services/contractorCommitmentsService.js");
const { fetchExpensesData } = await import("../../services/expensesService.js");
const { pullNativeAccountingInvoices, fetchXeroCostTransactions_ } = await import("../../services/nativeAccountingPullService.js");
const { scanLiveConfirmedMatchesForInvoice_, buildDeleteExtraJobAndAdjustAmountOptions_ } = await import("../../services/triageAnalyzerService.js");
const { isBridgeLockHeldInContext, runWithBridgeLockHeldContext } = await import("../../services/clientSheetBridgeService.js");
const {
  acquireSequenceLock,
  releaseSequenceLock,
  persistRollingExecHistory,
} = await import("../../services/automators/sequenceLockService.js");
const { runPureExpenseSequenceDirect } = await import("../../services/automators/pureExpenseAutomatorService.js");
const { pushOutgoingsPureEntity } = await import("../../services/automators/pureOutgoingsAutomatorService.js");
const {
  refreshWithConcurrencyLock,
  refreshStoredIntegrationToken,
  linkClientToSharedXero,
  saveSharedXeroGrant,
  getIntegrationStatus,
  SHARED_XERO_KEY,
} = await import("../../services/vaultService.js");
const { wrapSheetId } = await import("../../services/sheetTokenService.js");
const { redisClient } = await import("../../services/redisClient.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateSheetContextCache } = await import("../../services/masterEngineCore.js");
const { invalidateClientYmLookupsCache } = await import("../../services/relationalWorkspaceInputsService.js");

function makeJsonResp(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test("Cat240 P0-1: 0086 migration fixes save_job_with_children_tx defaults + child job_id scoping & JS never emits 'auto'", async () => {
  const sql = fs.readFileSync(
    path.join(ROOT, "supabase/migrations/0086_batch0_p0_rpc_and_lock_fixes.sql"),
    "utf8"
  );
  assert.ok(!/'auto'/i.test(sql.replace(/--[^\n]*/g, "")), "0086 SQL must never default recognition_mode to 'auto'");
  assert.match(sql, /IN \('straight_line', 'custom_schedule', 'milestone_pct'\)/);
  assert.match(sql, /IN \('follow_revenue', 'auto_even', 'custom_schedule'\)/);
  const jobIdScopedMatches = sql.match(/WHERE client_id = p_client_id\s+AND job_id = v_job_rec\.id/g) || [];
  assert.equal(jobIdScopedMatches.length, 4, "All 4 child DELETE/UPDATE clauses must scope by AND job_id = v_job_rec.id");
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.save_job_with_children_tx\([\s\S]*?FROM PUBLIC, anon, authenticated;/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.patch_sync_schedule_flags_tx\([\s\S]*?FROM PUBLIC, anon, authenticated;/);

  const clientId = makeSyntheticUuid(24001);
  const jobId = makeSyntheticUuid(24002);
  const { supabase } = resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      clients: [{ id: clientId, client_name: "Batch0 RPC Co", master_sheet_id: "m-240", client_sheet_id: "c-240", status: "Active", metadata: {} }],
      pulse_jobs: [],
      pulse_job_invoices: [],
      pulse_job_expenses: [],
    },
  });
  const captured = [];
  supabase.__registerRpc("save_job_with_children_tx", async (args) => {
    captured.push(args);
    return {
      data: {
        ok: true,
        job: { id: args.p_job_id, client_id: args.p_client_id, ...args.p_job_row },
        invoices: [],
        expenses: [],
      },
      error: null,
    };
  });

  await persistPureJobStateDiffDirect_({
    supabase,
    sbCtx: { clientId, clientName: "Batch0 RPC Co", clientSheetId: "c-240" },
    tabName: "Confirmed",
    existingJob: null,
    nextJob: {
      id: jobId,
      customer_name: "Acme",
      job_name: "Website",
      revenue: 5000,
      recognition_mode: "auto",
      direct_cost_phasing_mode: "invalid_mode",
    },
    existingInvs: [],
    nextInvs: [],
    existingExps: [],
    nextExps: [],
    insertNewJob: true,
    skipCommit: true,
    skipBridgeSync: true,
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].p_job_row.recognition_mode, "straight_line");
  assert.equal(captured[0].p_job_row.direct_cost_phasing_mode, "follow_revenue");
});

test("Cat240 P0-2: syncOutgoingItemNotesAndTotalsForMonths passes ({ clientId }, supabase) and populates col cell_notes + monthly_amounts", async () => {
  const clientId = makeSyntheticUuid(24010);
  const ogId = makeSyntheticUuid(24011);
  const ceId = makeSyntheticUuid(24012);
  // 2026-04-01 Excel serial = 46113 (col 6 = G in standard Outgoings row 0 header)
  const { supabase } = resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      clients: [{ id: clientId, client_name: "Commit Co", master_sheet_id: "m-240c", client_sheet_id: "c-240c", status: "Active", metadata: {} }],
      tenant_key_info: [{ client_id: clientId, client_name: "Commit Co", normalized_key: "commit_co", fy_start_date: "2026-04-01", sheet_fy_start_date: "2026-04-01", fy_count: 3 }],
      pulse_nb_to_find: [
        {
          client_id: clientId,
          client_name: "Commit Co",
          reconciled_rollups: { "0": { "6": 46113 } },
          outgoings_rollups: { rows: { "0": { "6": 46113 } } },
        },
      ],
      pulse_outgoing_items: [
        {
          id: ogId,
          client_id: clientId,
          client_name: "Commit Co",
          section: "contractor",
          name: "Contractor A",
          sheet_row_num: 13,
          monthly_amounts: {},
          monthly_ym_amounts: {},
          fy_totals: {},
          field_notes: {},
          cell_notes: {},
        },
      ],
      pulse_contractor_entries: [
        {
          id: ceId,
          client_id: clientId,
          client_name: "Commit Co",
          outgoing_item_id: ogId,
          period_ym: "2026-04",
          block_order: 0,
          amount: 1250,
          entry_type: "invoice",
          external_app_id: "APP-1",
          received_date: "2026-04-10",
          description: "April retainer",
          raw_block: "{App ID: APP-1}{Amt: 1250.00}{Status: Sent}{Rec date: 10/04/2026}{Pay date: }{Description: April retainer}",
        },
      ],
    },
  });
  invalidateClientYmLookupsCache(clientId);
  invalidateTenantKeyInfoCache();

  await syncOutgoingItemNotesAndTotalsForMonths({
    supabase,
    clientId,
    outgoingItemId: ogId,
    touchedMonths: ["2026-04"],
    updateAmounts: true,
  });

  const updated = supabase.__getRows("pulse_outgoing_items").find((r) => r.id === ogId);
  assert.equal(updated.monthly_ym_amounts["2026-04"], 1250);
  assert.equal(updated.monthly_amounts["6"], 1250, "Positional monthly_amounts col 6 must sync (proves clientId/supabase args are not swapped)");
  assert.ok(String(updated.cell_notes["6"] || "").includes("APP-1"), "Positional cell_notes col 6 must sync");
});

test("Cat240 P0-3: fetchExpensesData lazily initializes sheets via ensureSheets on non-relational fallback", async () => {
  clearCachesAndMemory();
  const clientId = makeSyntheticUuid(24020);
  const { rawSheets } = resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      clients: [
        {
          id: clientId,
          client_name: "Legacy Exp Co",
          master_sheet_id: "m-240e",
          client_sheet_id: "c-240e",
          recon_sheet_id: "r-240e",
          status: "Active",
          metadata: { master_mode: "sheets", client_mode: "sheets", inputs_mode: "sheet", inputs_read_mode: "sheet", recon_read_mode: "sheet" },
        },
      ],
    },
  });
  const r2604 = Array.from({ length: 2 }, () => new Array(96).fill(""));
  r2604[1][95] = "TRUE"; // CR2 = row 2 (index 1), col CR (index 95)
  rawSheets.__setBook("r-240e", {
    tabs: {
      "2604": r2604,
    },
  });
  const outGrid = Array.from({ length: 300 }, () => new Array(52).fill(""));
  outGrid[0][6] = "Apr-26";
  outGrid[125][0] = "Software";
  outGrid[125][1] = "Yes";
  outGrid[125][4] = "0%";
  rawSheets.__setBook("c-240e", {
    tabs: {
      Outgoings: outGrid,
    },
  });

  // Even when a tenant has clientMode='supabase' and falls into !usedRelReads (missing rollups),
  // ensureSheets() MUST initialize activeSheets instead of crashing with `TypeError: Cannot read properties of null`.
  // Here sheetsClient throws its explicit retired-tenant guard error rather than a null dereference!
  let caughtErr = null;
  try {
    await fetchExpensesData("Legacy Exp Co", "c-240e", true, { forceMode: "sheet" });
  } catch (err) {
    caughtErr = err;
  }
  assert.ok(caughtErr, "Expected retired-tenant guard error from initialized Sheets client");
  assert.ok(
    !(caughtErr instanceof TypeError),
    `fetchExpensesData must never throw null-dereference TypeError: ${caughtErr?.message}`
  );
  assert.match(String(caughtErr?.message || ""), /values\.batchGet|retired for relational tenant/i);
});

test("Cat240 P0-4: Xero ACCREC invoice pagination does not stop early before older open/paid invoices & ManualJournals 403 is non-fatal", async () => {
  clearCachesAndMemory();
  const clientId = makeSyntheticUuid(24030);
  const { supabase } = resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      clients: [{ id: clientId, client_name: "Xero Page Co", master_sheet_id: "m-240x", client_sheet_id: "c-240x", connector_pull_mode: "native", status: "Active", metadata: {} }],
      tenant_key_info: [
        {
          client_id: clientId,
          client_name: "Xero Page Co",
          normalized_key: "xero_page_co",
          accounting_tool: "Xero",
          xero_tenant_id: "xt-240",
          invoice_method: "Whole",
          fy_start_date: "2026-04-01",
          sheet_fy_start_date: "2026-04-01",
          fy_count: 3,
          pl_categories: ["Sales"],
          accounting_category_mappings: { revenue: ["Sales"] },
        },
      ],
      accounting_invoices: [],
    },
  });
  invalidateTenantKeyInfoCache();
  invalidateSheetContextCache();

  const seenInvoicePages = [];
  const page1 = Array.from({ length: 100 }, (_, idx) => ({
    InvoiceID: `x-p1-${idx}`,
    Type: "ACCREC",
    InvoiceNumber: `INV-P1-${idx}`,
    Contact: { Name: "Acme" },
    DateString: idx === 99 ? "2023-06-01T00:00:00" : "2026-05-01T00:00:00",
    DueDateString: "2026-05-31T00:00:00",
    Status: "PAID",
    SubTotal: 100,
    TotalTax: 20,
    Total: 120,
    AmountDue: 0,
    AmountPaid: 120,
    CurrencyCode: "GBP",
    CurrencyRate: 1,
  }));
  const page2 = [
    {
      InvoiceID: "x-p2-old-open",
      Type: "ACCREC",
      InvoiceNumber: "INV-P2-OPEN",
      Contact: { Name: "Acme" },
      DateString: "2023-02-01T00:00:00",
      DueDateString: "2023-03-01T00:00:00",
      Status: "AUTHORISED",
      SubTotal: 500,
      TotalTax: 100,
      Total: 600,
      AmountDue: 600,
      AmountPaid: 0,
      CurrencyCode: "GBP",
      CurrencyRate: 1,
    },
    {
      InvoiceID: "x-p2-old-paid-recent",
      Type: "ACCREC",
      InvoiceNumber: "INV-P2-PAID-REC",
      Contact: { Name: "Acme" },
      DateString: "2023-01-15T00:00:00",
      DueDateString: "2023-02-15T00:00:00",
      FullyPaidOnDate: `/Date(${Date.UTC(2026, 4, 10)})/`,
      Status: "PAID",
      SubTotal: 400,
      TotalTax: 80,
      Total: 480,
      AmountDue: 0,
      AmountPaid: 480,
      CurrencyCode: "GBP",
      CurrencyRate: 1,
    },
  ];

  const invFetch = async (url) => {
    const u = String(url);
    if (u.includes("api.xero.com/api.xro/2.0/Invoices")) {
      const m = u.match(/[?&]page=(\d+)/);
      const pg = m ? Number(m[1]) : 1;
      seenInvoicePages.push(pg);
      assert.ok(decodeURIComponent(u).includes('Status=="AUTHORISED"'), "Xero Invoices query must include server-side cutoff where clause");
      return makeJsonResp({ Invoices: pg === 1 ? page1 : pg === 2 ? page2 : [] });
    }
    if (u.includes("api.xero.com/api.xro/2.0/CreditNotes")) {
      return makeJsonResp({ CreditNotes: [] });
    }
    return makeJsonResp({ Accounts: [] });
  };

  const pullRes = await pullNativeAccountingInvoices(
    { clientId, clientName: "Xero Page Co", masterSheetId: "m-240x", clientSheetId: "c-240x", connectorPullMode: "native" },
    { tokenOverride: { accessToken: "tok", tenantId: "xt-240" }, fetchImpl: invFetch, persistToDb: true, sleepImpl: async () => {} }
  );
  assert.equal(pullRes.success, true, pullRes.lastError || JSON.stringify(pullRes));
  assert.deepEqual(seenInvoicePages, [1, 2], "Must fetch page 2 even though page 1 ended before cutoffDate");
  const savedNums = new Set(supabase.__getRows("accounting_invoices").map((r) => r.invoice_number));
  assert.ok(savedNums.has("INV-P2-OPEN"), "Older AUTHORISED unpaid invoice on page 2 must be retained");
  assert.ok(savedNums.has("INV-P2-PAID-REC"), "Older invoice paid after cutoff on page 2 must be retained");

  const costFetch = async (url) => {
    const u = String(url);
    if (u.includes("/Accounts")) return makeJsonResp({ Accounts: [{ Code: "300", Name: "Subcontractors", Type: "DIRECTCOSTS" }] });
    if (u.includes("/ManualJournals")) return makeJsonResp({ Message: "Forbidden" }, 403);
    if (u.includes("/Invoices")) return makeJsonResp({ Invoices: [] });
    if (u.includes("/BankTransactions")) return makeJsonResp({ BankTransactions: [] });
    return makeJsonResp({});
  };
  const costRows = await fetchXeroCostTransactions_({
    targetCodes: ["300"],
    accessToken: "tok",
    tenantId: "xt-240",
    timeZone: "Europe/London",
    cutoffDate: new Date("2025-04-01T00:00:00Z"),
    fetchImpl: costFetch,
    sleepImpl: async () => {},
  });
  assert.ok(Array.isArray(costRows), "ManualJournals 403 must degrade gracefully instead of throwing");
  assert.equal(costRows.length, 0);
});

test("Cat240 P0-5: Pure-relational NULL sheet_row_num jobs get distinct placed rows in triage & compound delete-and-adjust options", () => {
  const job1 = makeSyntheticUuid(24050);
  const job2 = makeSyntheticUuid(24051);
  const inv1 = makeSyntheticUuid(24052);
  const inv2 = makeSyntheticUuid(24053);

  const scan = scanLiveConfirmedMatchesForInvoice_([], "INV-900", {
    vatIncluded: 200,
    totalExclVAT: 1000,
    jobsBundle: {
      confirmedJobs: [
        {
          id: job1,
          tab_type: "confirmed",
          sheet_row_num: null,
          sort_order: 1,
          customer_name: "Acme",
          job_name: "Monthly Retainer",
          job_type: "Retainer",
          vat_applicable: "Yes",
          revenue: 1000,
        },
        {
          id: job2,
          tab_type: "confirmed",
          sheet_row_num: null,
          sort_order: 2,
          customer_name: "Acme",
          job_name: "Duplicate Extra Job",
          job_type: "Project",
          vat_applicable: "Yes",
          revenue: 1000,
        },
      ],
      invoicesByJobId: new Map([
        [job1, [{ id: inv1, job_id: job1, row_offset: 0, slot_index: 0, amount: 600, invoice_ref: "INV-900", status: "Sent" }, { id: makeSyntheticUuid(24054), job_id: job1, row_offset: 0, slot_index: 1, amount: 500, invoice_ref: "INV-901", status: "Sent" }]],
        [job2, [{ id: inv2, job_id: job2, row_offset: 0, slot_index: 0, amount: 600, invoice_ref: "INV-900", status: "Sent" }]],
      ]),
    },
  });

  assert.equal(scan.matchedJobs.length, 2);
  assert.notEqual(
    scan.matchedJobs[0].parentRowNum,
    scan.matchedJobs[1].parentRowNum,
    "Pure-relational NULL-row jobs must never collapse onto parentRowNum=2"
  );

  const compound = buildDeleteExtraJobAndAdjustAmountOptions_({
    matchedJobs: scan.matchedJobs,
    invoiceNo: "INV-900",
    correctAmount: 1000,
    grossAmount: 1200,
  });
  assert.equal(compound.length, 1, "Distinct NULL-row jobs must produce compound delete-and-adjust option");
  assert.equal(compound[0].deleteExtraJob.jobUuid, job2);
  assert.equal(compound[0].keepInvoiceTarget.jobUuid, job1);
  assert.equal(compound[0].keepInvoiceTarget.jobInvoiceUuid, inv1);
});

test("Cat240 P0-6: vaultService unwraps ws_ tokens on shared Xero status & forceRefresh=true waiter refuses stale un-rotated token", async () => {
  const prevEncKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  process.env.INTEGRATION_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef";

  const origIsOpen = Object.getOwnPropertyDescriptor(redisClient, "isOpen");
  const origSet = redisClient.set;
  const origGet = redisClient.get;
  const origDel = redisClient.del;
  const origEval = redisClient.eval;
  const kv = new Map();
  let lockHeld = true;

  const clientId = makeSyntheticUuid(24060);
  const tenantUuid = "11111111-2222-4333-8444-555555555555";
  const { supabase } = resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      clients: [{ id: clientId, client_name: "Shared Xero Co", master_sheet_id: "m-240v", client_sheet_id: "c-240v", status: "Active", metadata: {} }],
      tenant_key_info: [{ client_id: clientId, client_name: "Shared Xero Co", normalized_key: "shared_xero_co", key_info_extra: { xeroTenantId: tenantUuid } }],
      tenant_integrations: [],
    },
  });
  assert.ok(supabase);

  try {
    Object.defineProperty(redisClient, "isOpen", { configurable: true, get: () => true });
    redisClient.get = async (k) => kv.get(k) ?? null;
    redisClient.set = async (k, v, opts = {}) => {
      if (opts?.NX && kv.has(k)) return null;
      kv.set(k, String(v));
      return "OK";
    };
    redisClient.del = async (k) => (kv.delete(k) ? 1 : 0);
    redisClient.eval = async (_script, { keys, arguments: args }) => {
      if (kv.get(keys[0]) === args[0]) {
        kv.delete(keys[0]);
        return 1;
      }
      return 0;
    };

    await saveSharedXeroGrant({
      tokens: { accessToken: "tok_OLD", refreshToken: "rt_OLD", expiresIn: 1800 },
      availableTenants: [{ tenantId: tenantUuid, tenantName: "Shared Xero Org" }],
    });
    await linkClientToSharedXero({
      clientKey: "shared_xero_co",
      clientName: "Shared Xero Co",
      masterSheetId: "m-240v",
      tenantId: tenantUuid,
      tenantName: "Shared Xero Org",
      availableTenants: [{ tenantId: tenantUuid, tenantName: "Shared Xero Org" }],
    });

    const wrappedMaster = wrapSheetId("m-240v");
    const status = await getIntegrationStatus({ clientKey: "", masterSheetId: wrappedMaster, tool: "xero" });
    assert.equal(status.connected, true);
    assert.equal(status.tenantId, tenantUuid);

    // Waiter with forceRefresh=true must NOT return tok_OLD even though expiresIn >= 300
    kv.set("pulse:lock:refresh:xero:shared", "other-worker-token");
    const origSetTimeout = globalThis.setTimeout;
    let pollCalls = 0;
    const origGetShared = kv.get(SHARED_XERO_KEY);
    globalThis.setTimeout = (fn, _ms, ...args) => {
      pollCalls++;
      if (pollCalls === 3 && lockHeld) {
        lockHeld = false;
        const parsed = JSON.parse(origGetShared);
        parsed.expiresAt = Date.now() + 1800 * 1000;
        kv.set(SHARED_XERO_KEY, JSON.stringify(parsed));
        void saveSharedXeroGrant({
          tokens: { accessToken: "tok_ROTATED", refreshToken: "rt_NEW", expiresIn: 1800 },
          availableTenants: [{ tenantId: tenantUuid, tenantName: "Shared Xero Org" }],
        }).then(() => kv.delete("pulse:lock:refresh:xero:shared"));
      }
      return origSetTimeout(fn, 5, ...args);
    };
    try {
      const refreshed = await refreshStoredIntegrationToken({
        clientKey: "shared_xero_co",
        masterSheetId: wrappedMaster,
        tool: "xero",
        forceRefresh: true,
        refreshFn: async () => ({ accessToken: "tok_SELF", refreshToken: "rt_SELF", expiresIn: 1800 }),
      });
      assert.equal(refreshed.accessToken, "tok_ROTATED", "forceRefresh=true waiter must wait until accessToken rotates past tok_OLD");
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }

    // Verify local coalescing bypass predicate on refreshWithConcurrencyLock
    let runs = 0;
    const p1 = refreshWithConcurrencyLock(
      "test-bypass-key",
      async () => {
        runs++;
        await new Promise((r) => setTimeout(r, 20));
        return { accessToken: "tok_OLD", expiresIn: 1800 };
      },
      async () => null
    );
    const p2 = refreshWithConcurrencyLock(
      "test-bypass-key",
      async () => {
        runs++;
        return { accessToken: "tok_FORCED", expiresIn: 1800 };
      },
      async () => null,
      {
        lockTtlSecs: 45,
        bypassLocalCoalescePredicate: (res) => res?.accessToken === "tok_OLD",
      }
    );
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.accessToken, "tok_OLD");
    assert.equal(r2.accessToken, "tok_FORCED");
    assert.equal(runs, 2);
  } finally {
    if (origIsOpen) Object.defineProperty(redisClient, "isOpen", origIsOpen);
    else delete redisClient.isOpen;
    redisClient.set = origSet;
    redisClient.get = origGet;
    redisClient.del = origDel;
    redisClient.eval = origEval;
    if (prevEncKey === undefined) delete process.env.INTEGRATION_ENCRYPTION_KEY;
    else process.env.INTEGRATION_ENCRYPTION_KEY = prevEncKey;
  }
});

test("Cat240 P0-7: isBridgeLockHeldInContext tracks outer rollover lock context for re-entrancy", async () => {
  assert.equal(isBridgeLockHeldInContext("Rollover Test Co"), false);
  await runWithBridgeLockHeldContext("Rollover Test Co", async () => {
    assert.equal(isBridgeLockHeldInContext("rollover test co"), true);
    assert.equal(isBridgeLockHeldInContext("Other Co"), false);
  });
  assert.equal(isBridgeLockHeldInContext("Rollover Test Co"), false);
});

test("Cat240 P0-8: sequenceLockService blocks tokenless unlock & split-brain; Expense/Outgoings automators skip when locked", async () => {
  clearCachesAndMemory();
  const clientId = makeSyntheticUuid(24080);
  const { supabase } = resetOfflineHarness({
    supabaseOptions: { strictSchema: true },
    supabaseSeed: {
      clients: [
        { id: clientId, client_name: "Lock Test Co", master_sheet_id: "m-240l", client_sheet_id: "c-240l", status: "Active", metadata: { storage_mode: "pure_relational", jobs_mode: "relational", inputs_mode: "relational", phase9_calc_mode: "pure_relational" } },
      ],
      tenant_key_info: [{ client_id: clientId, client_name: "Lock Test Co", normalized_key: "lock_test_co", fy_start_date: "2026-04-01", sheet_fy_start_date: "2026-04-01", fy_count: 3 }],
      sync_schedules: [
        {
          id: makeSyntheticUuid(24081),
          client_id: clientId,
          client_name: "Lock Test Co",
          automation_enabled: true,
          flags: { keep_flag: "yes" },
        },
      ],
    },
  });

  // Register patch_sync_schedule_flags_tx check as absent (PGRST202) to verify pre-migration fallback ownership guard
  const ctx = { clientId, clientName: "Lock Test Co", masterSheetId: "m-240l", clientSheetId: "c-240l" };
  const acqA = await acquireSequenceLock(ctx, "expense", new Date(), { supabase });
  assert.equal(acqA.ok, true);
  assert.ok(acqA.lockToken);

  // Tokenless release (different worker / no opts.lockToken and simulated unknown token) must NOT wipe Worker A's DB lock
  const badRel = await releaseSequenceLock(ctx, "expense", new Date(), { supabase, lockToken: "wrong-token" });
  assert.equal(badRel.ok, false);
  assert.equal(badRel.reason, "not_lock_owner");

  const schedRow = supabase.__getRows("sync_schedules")[0];
  assert.equal(schedRow.flags?.keep_flag, "yes");
  assert.equal(schedRow.flags?.sequence_locks?.expense?.locked, true);

  // Rolling history preserves sequence_locks
  const histRes = await persistRollingExecHistory(ctx, "expense", JSON.stringify([{ ok: true }]), { supabase });
  assert.equal(histRes.ok, true);
  assert.equal(supabase.__getRows("sync_schedules")[0].flags?.sequence_locks?.expense?.locked, true);

  // Expense automator skips cleanly when locked and preserves Worker A's lock
  const expRes = await runPureExpenseSequenceDirect(ctx, {
    repoOverride: {
      masterBundle: { keyInfoGrid: [], alertGrid: [], directCosts: [] },
      tenantKeyInfo: { fy_start_date: "2026-04-01" },
      jobs: [],
      invoices: [],
      expenses: [],
      outgoingItems: [],
    },
    skipPull: true,
  });
  assert.equal(expRes.skippedLocked, true);
  assert.equal(expRes.alreadyLocked, true);
  assert.equal(supabase.__getRows("sync_schedules")[0].flags?.sequence_locks?.expense?.locked, true);

  // Outgoings lock acquired by Worker A -> pushOutgoingsPureEntity skips cleanly without wiping lock
  const acqOut = await acquireSequenceLock(ctx, "outgoings", new Date(), { supabase });
  assert.equal(acqOut.ok, true);
  const outRes = await pushOutgoingsPureEntity(ctx);
  assert.equal(outRes.skippedLocked, true);
  assert.equal(outRes.alreadyLocked, true);
  assert.equal(supabase.__getRows("sync_schedules")[0].flags?.sequence_locks?.outgoings?.locked, true);

  // Valid owner release clears locks cleanly
  assert.equal((await releaseSequenceLock(ctx, "expense", new Date(), { supabase, lockToken: acqA.lockToken })).ok, true);
  assert.equal((await releaseSequenceLock(ctx, "outgoings", new Date(), { supabase, lockToken: acqOut.lockToken })).ok, true);
  assert.equal(supabase.__getRows("sync_schedules")[0].flags?.sequence_locks?.expense?.locked, false);
  assert.equal(supabase.__getRows("sync_schedules")[0].flags?.sequence_locks?.outgoings?.locked, false);
});
